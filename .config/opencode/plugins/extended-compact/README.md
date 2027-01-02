# extended-compact

An OpenCode V2 plugin for context management at three scales:

- **Auto prune** (on by default): within a session, the agent replaces tool outputs it no longer needs with a
  one-line note, guided by a context meter. Inspired by [Freehand](https://microsoft.github.io/FreeHand/), where the
  model manages its own context.
- **`/compact-with <instructions>`**: a manual compaction that follows one-off instructions, such as
  `/compact-with keep only the work on the parser; drop the CI investigation`.
- **Auto memory** (optional): after each compaction, durable facts about you are saved to one global Markdown file
  that every session loads.

Files:

| File | Part |
|---|---|
| `server.ts` | Server part: auto prune, the command, the compaction hook and auto memory. |
| `tui.ts` | TUI part: toasts for memory saves and failed updates, received as plugin RPC events from `server.ts`. |

OpenCode only watches these two files for reloads, so keep the code in them.

## Setup

The directory is auto-discovered under `~/.config/opencode/plugins/`. Without options, auto prune and `/compact-with`
work, and auto memory is off.

To pass options, add an explicit entry for the same directory to the global `opencode.jsonc`. It replaces the
discovered one. Then load the memory file through `instructions`:

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/extended-compact",
      "options": {
        "auto_prune": true,
        "auto_prune_max_reread_ratio": 3,
        "auto_prune_unlimited_above": 0.7,
        "auto_prune_keep_days": 30,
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

An invalid value (wrong type or out of range) falls back to the default.

| Option | Default | Meaning |
|---|---|---|
| `auto_prune` | `true` | Give the agent of top-level sessions the prune and recall tools and the context meter. `false` turns all three off. |
| `auto_prune_max_reread_ratio` | `3` | A prune of an output with more than this many times its size after it is refused, unless the agent forces it. 0 or more, fractions allowed; 0 turns the limit off. See [Choosing the limits](#choosing-the-limits). |
| `auto_prune_unlimited_above` | `0.7` | From this share of the context window on, the limit above is lifted. 0 to 1. Set it a little below where your compaction starts; see [Choosing the limits](#choosing-the-limits). |
| `auto_prune_keep_days` | `30` | Days a session can go unused before its pruned outputs are deleted from the plugin's storage, the next time the plugin loads (OpenCode start or a config change). At least 1. If you come back to a session after that, its pruned outputs show in full again. |
| `auto_memory_on_compaction` | `false` | Save durable facts after each compaction of a top-level session. |
| `auto_memory_model` | the session's current model | `provider/model` or `provider/model#variant`. Falls back to the session's current model when unset or unavailable, then to the model that wrote the summary. The call bypasses the session's request hooks, so a provider that depends on them may fail; that shows as a failure toast. |
| `auto_memory_max_tokens` | `3000` | Size the memory file is kept under, estimated at 4 characters per token. At least 300. |
| `auto_memory_max_adds` | `5` | Memories one compaction may add. An integer, 0 or more; 0 only updates or removes existing memories. |
| `auto_memory_call_timeout_ms` | `120000` (2 min) | A memory model call that takes longer is abandoned. From 1000 to 3600000. Raise it for slow models, such as reasoning variants or local models. |
| `auto_memory_consolidate_target` | `0.75` | Share of `auto_memory_max_tokens` a consolidation aims for, so the next few saves fit without consolidating again. Above 0, up to 1. |
| `auto_memory_consolidate_floor` | `0.3` | A consolidation that keeps a smaller share of the memories is rejected and the file is left as it was. From 0 to 1; 0 turns the check off (at least one memory must remain), and 1 accepts only results that keep every memory, shortened. |
| `auto_memory_file` | `~/.config/opencode/MEMORY.md` | The memory file. It must match the `instructions` entry. |

## Auto prune

OpenCode compacts at a fixed threshold, whatever the context holds. Auto prune lets the agent drop what it no longer
needs as it goes, so compaction comes later or not at all.

**What the agent gets** (top-level sessions only; subagents, often smaller models, don't):
- **Output IDs:** every text tool output of about 1k tokens or more starts with a tag such as
  `[output o3fa9c1 · ~3.2k tokens]`. JSON results, errors, image-only results and outputs still running get none.
- **`context_prune`:** replaces outputs with a one-line note, such as
  `[output o3fa9c1 pruned · was ~3.2k tokens of read output · full text: context_recall o3fa9c1] <the agent's note>`.
  The agent writes the note: what it still needs from the output.
- **`context_recall`:** reads a pruned output back: lines containing a text (plain text, any case, `|` between
  alternatives; never a regular expression, which could hang the server), or a line range, up to 20k characters.
  Outputs over 500k characters are kept cut, with a marker.
- **The context meter:** a line such as `[Context meter, automatic, not from the user] context 84k of 200k tokens
  (42%) · 3 outputs cheap to prune, ~12k tokens · session cost $1.20`. It's considered before the first step of each
  turn and whenever the context grew by 10k tokens, and added only when something is cheap to prune or the context is
  at least half the window (100k tokens when the window is unknown). It repeats only when something it reports changed:
  the number of outputs cheap to prune, the tenth of the window the context is in (50k-token steps when the window is
  unknown), or whether the limit is lifted. It's stored in the session but hidden in the TUI.

**Cost, and the guard:** a prune changes one earlier message, so the next request re-reads everything after the
pruned output once without the prompt cache. After that, every request saves a cached read of the output.
- The plugin estimates what follows each output from the text the model reads (metadata such as reasoning signatures
  doesn't count; an image counts 1.5k tokens). The *re-read ratio* of an output is the tokens after it divided by its
  tokens: how many tokens the next request re-reads uncached for each token removed.
- `context_prune` refuses outputs whose ratio is above `auto_prune_max_reread_ratio` (3 by default), and lists each
  with its size and what follows it. The meter counts only the outputs within the limit as *cheap to prune*.
- The agent can pass `force: true`, the normal way to prune an older output it's sure it won't need.
- From `auto_prune_unlimited_above` of the window on (70% by default), near a compaction, the limit is lifted: pruning
  keeps details a summary would lose, and pushes the compaction back.
- With `claude-agent`, a prune forks the Claude Code session at the last unchanged message and sends the rest once as
  text. A prune inside a stretch that was already sent that way sends the whole stretch again, which can be more than
  the estimate.

**How it works:**
- The stored history is never changed; the TUI still shows every output in full. The plugin rewrites each request to
  the model in the `context` hook, and does it the same way every time, so a request changes only where something was
  pruned.
- Summary requests (`/compact`, `/compact-with`, automatic compaction) and side requests see the pruned view too, so
  pruned outputs don't come back in the summary.
- Pruned outputs and their full text are kept in the plugin's storage, so they survive reloads and restarts. Records of
  sessions unused for `auto_prune_keep_days` are deleted whenever the plugin loads; a session in use refreshes its
  record well before that. If storage can't be read (after two retries), that request goes out without the rewrite
  and nothing is overwritten. With a provider that resumes conversations, that costs two uncached re-reads: one for
  that request, one when the next request is rewritten again.
- When the plugin first sees a session, outputs it already has stay untagged, and only later outputs get IDs. Tagging
  old outputs would change messages the provider already has and make it read the whole history again uncached. Old
  outputs become prunable once the last of them has left the history, usually after a compaction that doesn't keep it.

**Turning it off:** `"auto_prune": false`. The tool list changes, so providers that cache it (`claude-agent` restarts
its Claude Code process) read the rest of each session uncached once, and pruned outputs show in full again.

### Choosing the limits

**What a ratio costs, in requests.** A prune costs one uncached re-read of what follows the output and saves a cached
read of the output on every later request. It pays off after about *F* × ratio later requests, where *F* comes from
your provider's prices:

*F* = (cache-write price − cached-read price) ÷ cached-read price

Where writing to the cache costs nothing extra, use the normal input price as the cache-write price. A *request* is one
model call: each step of a turn, so a turn with 10 tool calls is about 10 requests.

| Prices, as multiples of the input price | *F* | Ratio 3 pays off after |
|---|---|---|
| Anthropic: cache write 1.25, cached read 0.1 | (1.25 − 0.1) ÷ 0.1 = 11.5 | about 35 requests |
| OpenAI-style: no write surcharge, cached read 0.1 | (1 − 0.1) ÷ 0.1 = 9 | about 27 requests |
| Cached read 0.25, no write surcharge | (1 − 0.25) ÷ 0.25 = 3 | about 9 requests |
| No prompt cache, or no discount for cached reads | 0 | at once: set the ratio to 0 |

A subscription such as `claude-agent`'s has no per-token price, but the same arithmetic applies to what an uncached
re-read costs you instead: time and usage limits. Use Anthropic's *F*.

**Step 1, the break-even.** A prune saves only if the session goes on for longer than it takes to pay off. So pick the
ratio from how many requests your sessions usually continue after the agent is done with an output: ratio ≈ requests
÷ *F*. With Anthropic's prices:

| Your sessions | Requests after an output | `auto_prune_max_reread_ratio` |
|---|---|---|
| Short: a few turns | under about 20 | 1 to 1.5 |
| Typical: a task of a few dozen turns | about 35 | 3 (default) |
| Long: refactors or investigations | hundreds | 10 to 15 |

Set it too high and prunes late in a session cost more than they save; too low and prunes that would pay off are
refused, and the context grows until the next compaction.

**Step 2, adjust for what else you care about.**
- **Focus over cost:** stale output takes up the model's attention, and Freehand's results suggest a cleaner context
  helps frontier models do better work. If that matters more to you than the bill, raise the ratio, or set `0` for no
  limit.
- **Usage limits:** if you hit your plan's limits, keep the default or lower it; if you never do, you can raise it.
- **Speed:** the request right after a prune is slower, since it re-reads the rest uncached. Lower the ratio if you
  want every step fast.
- **Providers that replay:** with `claude-agent`, a prune can send more than the estimate again (see above). Stay at or
  below the default there unless you value focus over cost.

**Step 3, `auto_prune_unlimited_above`.** OpenCode starts an automatic compaction when the free part of the window falls
to `compaction.buffer`: with `"buffer": "25%"` at 75% of the window. A compaction costs a summary request over the whole
context and loses detail, so near it any prune is worth it. Set this option 5 to 10 points below where your compaction
starts: `0.7` for a 25% buffer, `0.8` for 15%. `1` never lifts the limit; a low value lifts it early, like a higher
ratio.

**Step 4, check and adjust.** A refusal lists each output with its size and what follows it, such as
`o3fa9c1 (~5k tokens, ~20k after it)`: a ratio of 4. If the agent keeps getting refusals for outputs you'd want gone,
and your sessions run long, raise the ratio. If it prunes a lot and your cost or usage goes up, lower it. The agent can
always override one prune with `force: true`.

Changing either value is free, and never leaves stale numbers in the conversation: neither the prune tool's
description nor its refusals mention them, so providers that cache the tool list (`claude-agent`) keep their cache. The
agent sees the sizes in each refusal, and the meter counts by the new values from its next line on.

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
- **Forked sessions** start without the parent's prune record, so pruned outputs show in full again there.
- **Moved sessions:** if the plugin's storage is per location, a session moved to another directory loses its prune
  record the same way.
- **Chinese, Japanese and Korean:** quotes need 8 letters, and the word check relies on spaces between words, so most
  memories in these languages are discarded (and listed in the toast). The same goes for a memory written in another
  language than your prompt.
- **Missing APIs:** on an OpenCode without the plugin RPC channel, the `prompt` hook or the step hook, auto memory loses
  its toasts, its evidence or its session notes; `/compact-with` keeps working.
