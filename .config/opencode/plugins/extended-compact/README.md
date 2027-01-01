# extended-compact

An OpenCode V2 plugin that adds two things to compaction:

- **`/compact-with <instructions>`**: a manual compaction that follows one-off instructions, such as
  `/compact-with keep only the work on the parser; drop the CI investigation`.
- **Auto memory** (optional): after each compaction, durable facts about you are saved to one global Markdown file
  that every session loads.

Files:

| File | Part |
|---|---|
| `server.ts` | Server part: the command, the compaction hook and auto memory. |
| `tui.ts` | TUI part: toasts for memory saves and failed updates, received as plugin RPC events from `server.ts`. |

OpenCode only watches these two files for reloads, so keep the code in them.

## Setup

The directory is auto-discovered under `~/.config/opencode/plugins/`. Without options, `/compact-with` works and auto
memory is off.

To pass options, add an explicit entry for the same directory to the global `opencode.jsonc`. It replaces the
discovered one. Then load the memory file through `instructions`:

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/extended-compact",
      "options": {
        "auto_memory_on_compaction": true,
        "auto_memory_model": "claude-agent/haiku",
        "auto_memory_max_tokens": 3000
      }
    }
  ],
  "instructions": ["~/.config/opencode/MEMORY.md"]
}
```

Config changes apply live. **Create the memory file before listing it** (the header is enough). OpenCode resolves
`instructions` paths when the config loads and only watches files that existed then, so a file the plugin creates on its
first save is ignored until the next restart or config change. Once listed, edits to it reach running sessions as an
instruction update.

Recommended: `"compaction": { "background": false }`. Otherwise OpenCode can swap in a summary written in the
background before you asked, and your instructions are skipped (see Limits).

### Options

All options are for auto memory. An invalid value (wrong type or out of range) falls back to the default.

| Option | Default | Meaning |
|---|---|---|
| `auto_memory_on_compaction` | `false` | Save durable facts after each compaction of a top-level session. |
| `auto_memory_model` | the session's current model | `provider/model` or `provider/model#variant`. Falls back to the session's current model when unset or unavailable, then to the model that wrote the summary. The call bypasses the session's request hooks, so a provider that depends on them may fail; that shows as a failure toast. |
| `auto_memory_max_tokens` | `3000` | Size the memory file is kept under, estimated at 4 characters per token. At least 300. |
| `auto_memory_max_adds` | `5` | Memories one compaction may add. An integer, 0 or more; 0 only updates or removes existing memories. |
| `auto_memory_call_timeout_ms` | `120000` (2 min) | A memory model call that takes longer is abandoned. From 1000 to 3600000. Raise it for slow models, such as reasoning variants or local models. |
| `auto_memory_consolidate_target` | `0.75` | Share of `auto_memory_max_tokens` a consolidation aims for, so the next few saves fit without consolidating again. Above 0, up to 1. |
| `auto_memory_consolidate_floor` | `0.3` | A consolidation that keeps a smaller share of the memories is rejected and the file is left as it was. From 0 to 1; 0 turns the check off (at least one memory must remain), and 1 accepts only results that keep every memory, shortened. |
| `auto_memory_file` | `~/.config/opencode/MEMORY.md` | The memory file. It must match the `instructions` entry. |

## `/compact-with`

The instructions are added as one message at the end of the summary request, after the conversation and before
OpenCode's own summary prompt. The request still starts with the same cached prefix as a normal request, so the
summary reads the hot prompt cache.

OpenCode's summary must still use its template. Ask about content ("keep only X", "keep the full error from Y", "drop
Z"), not about format ("write one paragraph"). A summary without the template's headings makes the compaction fail.

- It runs at the next safe point, ahead of queued prompts, and waits for the compaction to finish (up to 60 minutes).
- When something goes wrong, it reports it as an error toast. The TUI titles every command error "Failed to run
  command", even when the compaction itself completed, and puts the command back in an empty prompt box.
- It refuses empty instructions, and a second request while one is pending in the same session.

## Auto memory

1. **Evidence:** while it's on, the plugin keeps the prompts you write in each top-level session (up to 50, 40k
   characters; of a prompt over 4k characters, the first and last 2k) as the only accepted source of memories. It holds
   them in memory only. Prompts sent by another session or by the goal plugin aren't kept, and neither are
   `home_memory`'s maintenance sessions.
2. **Steering:** for top-level sessions, every summary request also asks the model to record durable facts about you
   under Important Context, unless your `/compact-with` instructions say otherwise.
3. **Extraction:** after a compaction is applied, if you wrote anything since the last update, `auto_memory_model` reads
   your prompts, the summary (as context only) and the current memory file. It returns memories to add, replace or
   remove. The prompt is strict: only facts you stated that would still help in a different project weeks later. It
   excludes task or project details, temporary constraints, the assistant's own conclusions, tool output and secrets.
   Each call times out after `auto_memory_call_timeout_ms`.
4. **Quote check:** every change must quote a phrase of at least 8 characters from one of your prompts, and the quote
   must share a distinctive word with the change (the model is told to reuse one, in the quote's language). The plugin
   verifies both, ignoring case, accents and punctuation, in any script. Text that reached the summary only from tool
   output or a web page fails, and so does a change that borrows an unrelated phrase of yours by accident. A reply
   crafted to pass can still get through, so read the toasts.
   - A change that fails is listed in the toast under "Discarded" (up to 5), so you can add it by hand if it's right.
     The session note only gives their number: their text may come from an injection, so the model never reads it.
   - A paraphrase that shares no word with your phrase is discarded too, such as "Prefers concise answers" for "keep
     it short".
5. **Filters** in code, whatever the model says: emails, key- or token-like strings and duplicates are dropped, and
   lines over 240 characters are cut. At most `auto_memory_max_adds` memories are added per compaction.
6. **Writing:** each memory is appended after the last one as `- YYYY-MM-DD: <fact>`. A replaced memory gets today's
   date. Every bullet line in the file counts as a memory, so keep them in one flat list and put any hand-written prose
   or headings above it.
7. **Consolidation:** past `auto_memory_max_tokens`, the model merges and prunes the list to about
   `auto_memory_consolidate_target` of the limit, keeping the newest date of merged entries. Before writing, the previous
   file is saved as `MEMORY.md.bak`. A result that keeps fewer than `auto_memory_consolidate_floor` of the memories is
   rejected and the file is left as it was. If the result is still too big, the oldest memories are dropped, and the
   note says how many.
8. **Prompts are used once:** after a save or a "nothing to save" answer, including one where every change was
   discarded, the next update starts from newer prompts. If the update fails or is skipped, the prompts stay for the
   next compaction.
9. **Visibility:**
   - `tui.ts` shows each save as a toast the moment it happens, listing the changes (`+` added, `~` replaced, `-`
     removed). When you're viewing another session, the toast has an Open action. It subscribes again after a server
     restart.
   - The same note is added to the session at its next model step. It never starts a step of its own, so an idle
     session gets it with your next message.

**Safety:**
- Updates take turns through a lock directory, `MEMORY.md.lock`, shared by every project's instance of the plugin:
  - The holder refreshes it every 20 seconds, for at most two call timeouts plus a minute.
  - A lock that hasn't been refreshed for 2 minutes is stale: its process crashed, stalled or got stuck. One waiter at
    a time removes it, through `MEMORY.md.lock.takeover`.
  - A holder that lost its lock that way doesn't write; the update fails with a note.
  - Waiters give up after 10 minutes, or longer when `auto_memory_call_timeout_ms` is above 3 minutes.
  - When an update fails or gives up, the prompts stay for the next compaction.
- If you edit the file while an update is running, your edit wins and that update is skipped, with a note.
- Writes go through a temporary file and a rename, and keep the file's permissions; `MEMORY.md.bak` gets them too. A
  symlinked memory file is written where the link points.
- Subagent sessions are skipped: they're task-scoped, and their "user" is the parent agent.
- Native provider compactions are skipped: there's no summary text to read.

**Cost:**
- Every request of every session carries the file, mostly from cache. Keep `auto_memory_max_tokens` modest.
- An edit reaches running sessions as an instruction update, without rewriting their cached prefix.
- Extraction costs one small call per compaction, and only when you wrote something since the last one, plus one more
  when the file needs consolidating. It isn't counted in any session's usage totals.

**Review:** memories are written without asking first. Read the toasts and edit or delete lines in the file. To turn
the feature off, set `auto_memory_on_compaction` to `false`.

## Limits

- **Background summaries:** with `compaction.background` on (OpenCode's default), a summary written in the background
  before your request is swapped in without your instructions. The command detects this and warns, and the fix is
  `"background": false`.
- **Very large conversations:** within about 16k tokens of the model's window, or after the provider rejects the
  request, OpenCode sends a shortened summary request that leaves out the instructions. This isn't detected.
- **Native provider compaction** (`settings.compaction.type: "native"`) isn't supported for instructions.
- **Plugin reloads:** pending instructions and the collected prompts live in memory. A reload drops them: a compaction
  still queued then runs without its instructions, and prompts written before the reload can't back a memory.
- **Not only your words:** text you paste, command templates such as `/review`, and MCP prompts reach the plugin as
  your prompt, so a memory can quote them.
- **Sessions that never compact** never produce memories.
- **Chinese, Japanese and Korean:** quotes need 8 letters, and the word check relies on spaces between words, so most
  memories in these languages are discarded (and listed in the toast). The same goes for a memory written in another
  language than your prompt.
- **Missing APIs:** on an OpenCode without the plugin RPC channel, the `prompt` hook or the step hook, auto memory loses
  its toasts, its evidence or its session notes; `/compact-with` keeps working.
