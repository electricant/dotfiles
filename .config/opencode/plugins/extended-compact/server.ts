/**
 * Manual compactions that follow one-off instructions, such as "keep only the work on the parser", through the
 * `/compact-with <instructions>` command.
 *
 * The instructions go in as one user message at the end of the summary request, after the conversation and before
 * OpenCode's own summary prompt, so the request keeps the normal request's cached prefix.
 *
 * OpenCode swaps in a background summary written before the request without calling the compaction hook, so the
 * instructions cannot apply then. The command waits for its compaction and reports that case as an error, which the
 * TUI shows as a toast titled "Failed to run command" (and puts the command back in an empty composer). Setting
 * `"compaction": { "background": false }` avoids the case.
 *
 * Not detected: when the conversation is too large to send unchanged (within about 16k tokens of the model's window,
 * or after the provider rejects it), OpenCode sends the history before its kept tail instead, which leaves out the
 * instructions. Native provider compaction (`settings.compaction.type: "native"`) is not supported: the instructions
 * would go to the provider as an ordinary message. Pending instructions live in memory, so a plugin reload drops them
 * and a compaction still queued then runs without them.
 *
 * Auto memory (off by default): after each compaction of a top-level session, a model reads the user's prompts and the
 * summary and saves durable facts about the user to one global Markdown file, consolidating it when it grows past a
 * size limit. Saves show as a toast in the TUI (from tui.ts) and a note in the session. Load the file in every session
 * by listing it in the global config's `instructions`. Options, set on an explicit `plugins` entry for this directory
 * (an invalid value falls back to the default):
 *
 *   auto_memory_on_compaction       true to enable (default false)
 *   auto_memory_model               "provider/model" or "provider/model#variant"; the session's current model when
 *                                   unset or unavailable
 *   auto_memory_max_tokens          size the file is kept under, estimated at 4 characters a token (default 3000,
 *                                   at least 300)
 *   auto_memory_max_adds            memories one compaction may add (default 5; 0 only updates existing ones)
 *   auto_memory_call_timeout_ms     a memory model call taking longer is abandoned (default 120000, 1000 to 3600000)
 *   auto_memory_consolidate_target  share of the size limit a consolidation aims for (default 0.75, above 0 up to 1)
 *   auto_memory_consolidate_floor   a consolidation keeping a smaller share of the memories is rejected (default 0.3,
 *                                   0 to 1)
 *   auto_memory_file                the memory file (default ~/.config/opencode/MEMORY.md)
 *
 * Auto prune (on by default; `auto_prune: false` turns it off): in top-level sessions, tool outputs of about 1k tokens
 * or more get a short ID, and the agent gets two tools. `context_prune` replaces outputs it no longer needs with a
 * one-line note; `context_recall` reads a pruned output back. A context meter (context size, prunable outputs, cost,
 * time) is added at the start of each turn and whenever the context grew by 10k tokens. The stored history is never
 * changed: the plugin rewrites each request in the `context` hook, the same way every time, so providers that resume
 * a conversation (claude-agent) see one change per prune, not one per request. Pruned outputs are kept in the plugin's
 * storage until their session has gone unused for `auto_prune_keep_days` (default 30, at least 1). A prune of an output
 * with more than `auto_prune_max_reread_ratio` times its size after it (default 3; 0: no limit) is refused unless the
 * agent forces it, until the context reaches `auto_prune_unlimited_above` of the window (default 0.7).
 */
import { Plugin } from "@opencode/plugin"
import { chmod, mkdir, readFile, realpath, rename, rm, rmdir, stat, utimes, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import path from "node:path"

const COMMAND = "compact-with"
/** How long the command waits for its compaction to settle before dropping the instructions. */
const WAIT_LIMIT_MS = 60 * 60_000
/** Failure messages can be pretty-printed causes; notes show the first line, cut to this length. */
const FAILURE_TEXT_LIMIT = 300

// ---------------------------------------------------------------------------------------------------------------------
// Auto memory: settings, the memory file, and the model prompts. Pure functions; the wiring is in `setup`.

type ModelRef = { readonly providerID: string; readonly id: string; readonly variant?: string }

type MemorySettings = {
  readonly enabled: boolean
  /** Unset: the session's current model. */
  readonly model?: ModelRef
  readonly maxTokens: number
  /** Memories one compaction may add, a guard against a model that saves everything. */
  readonly maxAdds: number
  /** A memory model call that takes longer is abandoned, so one hung request cannot block later saves. */
  readonly callTimeoutMs: number
  /** Consolidation aims this far below the limit, so the next few saves fit without consolidating again. */
  readonly consolidateTarget: number
  /** A consolidation that keeps fewer than this share of the memories is rejected as a likely mistake. */
  readonly consolidateFloor: number
  readonly file: string
}

const MEMORY_DEFAULT_MAX_TOKENS = 3_000
const MEMORY_MIN_MAX_TOKENS = 300
const MEMORY_DEFAULT_MAX_ADDS = 5
const MEMORY_DEFAULT_CALL_TIMEOUT_MS = 120_000
const MEMORY_MIN_CALL_TIMEOUT_MS = 1_000
/** Timers beyond about 24 days overflow to 1 ms; an hour is already far past any reasonable call. */
const MEMORY_MAX_CALL_TIMEOUT_MS = 60 * 60_000
const MEMORY_DEFAULT_CONSOLIDATE_TARGET = 0.75
const MEMORY_DEFAULT_CONSOLIDATE_FLOOR = 0.3
const MEMORY_TEXT_LIMIT = 240
/** A quote backing a memory must be at least this long once normalized, so it cannot match by accident. */
const MEMORY_QUOTE_MIN = 8
/** The user's prompts kept per session as evidence for the next extraction: at most this many, and this many characters. */
const EVIDENCE_PROMPTS = 50
const EVIDENCE_CHARS = 40_000
const EVIDENCE_PROMPT_CHARS = 4_000
/**
 * The memory file's lock directory, shared by every location's instance of this plugin. Its holder refreshes it every
 * `LOCK_HEARTBEAT_MS`, so only a lock left by a crashed process goes stale. Waiters give up after `LOCK_WAIT_MS`, or
 * longer when two model calls (one update) could take longer than that.
 */
const LOCK_STALE_MS = 2 * 60_000
const LOCK_HEARTBEAT_MS = 20_000
const LOCK_WAIT_MS = 10 * 60_000
/** A takeover holds its guard for milliseconds, so a guard older than this was left by a crash. */
const GUARD_STALE_MS = 10_000

/** `provider/model` or `provider/model#variant`. Model IDs may contain slashes; the provider is up to the first. */
export function parseModel(value: unknown): ModelRef | undefined {
  if (typeof value !== "string") return undefined
  const match = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(value.trim())
  if (!match) return undefined
  return match[3] ? { providerID: match[1], id: match[2], variant: match[3] } : { providerID: match[1], id: match[2] }
}

const expandHome = (file: string) =>
  file === "~" ? homedir() : file.startsWith("~/") ? path.join(homedir(), file.slice(2)) : file

/** `value` when it is a finite number within `min` and `max` (and an integer if asked), else `fallback`. */
const numberOption = (
  value: unknown,
  fallback: number,
  {
    min,
    max = Infinity,
    integer = false,
    above = false,
  }: { min: number; max?: number; integer?: boolean; above?: boolean },
) =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  (above ? value > min : value >= min) &&
  value <= max &&
  (!integer || Number.isInteger(value))
    ? value
    : fallback

export function readMemorySettings(options: Readonly<Record<string, unknown>>): MemorySettings {
  const file = options.auto_memory_file
  return {
    enabled: options.auto_memory_on_compaction === true,
    model: parseModel(options.auto_memory_model),
    maxTokens: Math.floor(
      numberOption(options.auto_memory_max_tokens, MEMORY_DEFAULT_MAX_TOKENS, { min: MEMORY_MIN_MAX_TOKENS }),
    ),
    maxAdds: numberOption(options.auto_memory_max_adds, MEMORY_DEFAULT_MAX_ADDS, { min: 0, integer: true }),
    callTimeoutMs: Math.floor(
      numberOption(options.auto_memory_call_timeout_ms, MEMORY_DEFAULT_CALL_TIMEOUT_MS, {
        min: MEMORY_MIN_CALL_TIMEOUT_MS,
        max: MEMORY_MAX_CALL_TIMEOUT_MS,
      }),
    ),
    consolidateTarget: numberOption(options.auto_memory_consolidate_target, MEMORY_DEFAULT_CONSOLIDATE_TARGET, {
      min: 0,
      max: 1,
      above: true,
    }),
    consolidateFloor: numberOption(options.auto_memory_consolidate_floor, MEMORY_DEFAULT_CONSOLIDATE_FLOOR, {
      min: 0,
      max: 1,
    }),
    file: path.resolve(
      typeof file === "string" && file.trim()
        ? expandHome(file.trim())
        : path.join(homedir(), ".config", "opencode", "MEMORY.md"),
    ),
  }
}

const MEMORY_HEADER = ["# Memories", "", "Durable facts about the user. Edit or delete lines freely.", ""]

/** A bullet line of the memory file. Other lines (headings, prose) are kept as they are. */
const ENTRY = /^\s*[-*]\s+(?:(\d{4}-\d{2}-\d{2}):\s+)?(.*\S)\s*$/

type Entry = { readonly date?: string; readonly text: string }

/** The memory file as lines, with the bullet lines parsed. */
export function parseMemory(content: string) {
  const lines = content.length === 0 ? [...MEMORY_HEADER] : content.replace(/\n$/, "").split("\n")
  const entries: { line: number; entry: Entry }[] = []
  lines.forEach((line, index) => {
    const match = ENTRY.exec(line)
    if (match) entries.push({ line: index, entry: { date: match[1], text: match[2] } })
  })
  return { lines, entries }
}

const renderEntry = (entry: Entry) => (entry.date ? `- ${entry.date}: ${entry.text}` : `- ${entry.text}`)

export const estimateTokens = (text: string) => Math.ceil(text.length / 4)

const numbered = (entries: readonly Entry[]) =>
  entries.length === 0
    ? "(empty)"
    : entries.map((entry, index) => `${index + 1}. [${entry.date ?? "undated"}] ${entry.text}`).join("\n")

/** Asks for the summary's durable facts about the user, so the extraction has them to work from. */
const MEMORY_HINT = [
  "Unless the user's instructions above say otherwise: in Important Context, also record durable facts the user stated about themselves that would still apply in a different project: their preferences for how the assistant works and communicates, their environment and tools, and general corrections they gave.",
  "Keep them in the user's own terms. Leave out constraints that only apply to this task.",
].join(" ")

export function extractionPrompt(
  entries: readonly Entry[],
  summary: string,
  messages: readonly string[],
  maxAdds = MEMORY_DEFAULT_MAX_ADDS,
) {
  return `You maintain a short file of durable memories about a user. It is loaded into every future coding session with them, across all projects, so every line costs attention in every session.

Below are the current memories, the messages the user wrote since the last update, and the summary of the session that was just compacted. Decide whether the user's messages contain anything worth adding or changing. Usually they do not.

Save only facts the user stated in their messages that will still be true and useful weeks from now in a different project:
- stable preferences for how the assistant should work or communicate
- facts about the user's environment and tools that apply everywhere (operating system, shell, editors, package managers, conventions they always use)
- corrections the user gave about the assistant's behavior that apply generally

Never save:
- anything specific to this task, project, repository, file, branch, directory, or bug
- temporary constraints, such as "work only in X" or "don't commit yet"
- what the assistant did, decided, or concluded on its own
- anything that appears only in the summary, tool output, files, or web pages: the summary is context for reading the user's messages, not a source
- secrets, credentials, tokens, email addresses, or other personal data
- anything already covered by an existing memory

When the user's messages contradict or refine an existing memory, replace it instead of adding a new one. Remove a memory only when the user's messages show it is wrong. ${maxAdds === 0 ? "Do not add new memories; only replace or remove existing ones." : `Add at most ${maxAdds} new ${maxAdds === 1 ? "memory" : "memories"}, the most useful ones.`}

Every change needs a quote: a short phrase copied exactly, character for character, from one of the user's messages that supports it. Write the memory in the language of its quote and reuse at least one distinctive word from it, such as the tool, language, or term it names. Changes without a matching quote, or whose text shares no word with it, are discarded.

Write each memory as one short, self-contained sentence about the user, such as "Prefers concise answers without offers of further help."

Respond with JSON only, no prose and no code fence:
{"add": [{"text": "...", "quote": "..."}], "replace": [{"index": 1, "text": "...", "quote": "..."}], "remove": [{"index": 2, "quote": "..."}]}
Use empty arrays when nothing qualifies. Indexes refer to the numbered memories.

<memories>
${numbered(entries)}
</memories>

<user-messages>
${messages.map((message, index) => `<message ${index + 1}>\n${message}\n</message ${index + 1}>`).join("\n")}
</user-messages>

<summary>
${summary}
</summary>`
}

export function consolidationPrompt(entries: readonly Entry[], target: number) {
  const current = estimateTokens(entries.map(renderEntry).join("\n"))
  return `Below is a list of durable memories about a user, loaded into every coding session with them. It is about ${current} tokens; rewrite it to fit in about ${target} tokens.

Merge duplicates and closely related memories. Drop memories that are stale, contradicted by newer ones, or least useful; when two conflict, keep the newer. Keep each memory one short, self-contained sentence. Give each memory the date of the newest entry merged into it.

Respond with JSON only, no prose and no code fence:
{"memories": [{"date": "YYYY-MM-DD", "text": "..."}]}

<memories>
${numbered(entries)}
</memories>`
}

/**
 * The JSON object in a model reply, tolerating a code fence or stray prose around it. Undefined when there is no
 * object at all, as when the model answers in prose that there is nothing to save.
 */
function parseJson(reply: string): Record<string, unknown> | undefined {
  const start = reply.indexOf("{")
  const end = reply.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  const value: unknown = JSON.parse(reply.slice(start, end + 1))
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("the memory model's reply was not a JSON object")
  return value as Record<string, unknown>
}

/** Patterns that must never be saved, whatever the model says. */
const FORBIDDEN = [
  /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/, // email addresses; not "pnpm@9.1.0"
  /\b(?:api[_ -]?key|access[_ -]?token|password|passwd|secret)\b\s*[:=]/i,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
  /\b(?:ghp|gho|ghs|github_pat|glpat|xox[abp])[-_][A-Za-z0-9_-]{10,}/,
  /\bAKIA[0-9A-Z]{12,}\b/,
  /\b(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{32,}\b/, // token-like runs of letters and digits
]

/**
 * One memory as the file stores it: one line, trimmed, cut to length; undefined when unusable, or forbidden when
 * `screen` is set. Consolidation does not screen: it rewrites memories already in the file, and screening there
 * would silently drop ones the user wrote by hand.
 */
function cleanText(value: unknown, screen = true): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.replace(/\s+/g, " ").trim()
  if (!text || (screen && FORBIDDEN.some((pattern) => pattern.test(text)))) return undefined
  return text.length > MEMORY_TEXT_LIMIT ? `${text.slice(0, MEMORY_TEXT_LIMIT - 1)}…` : text
}

/** Lowercase letters and digits of any script, accents removed, everything else collapsed to single spaces. */
const normalize = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()

/** Words too common to tie a quote to a memory. */
const STOPWORDS = new Set(
  "the and for with that this you your use uses used are not from have has all any when always never prefer prefers user they their them its into about should would like just only also more less very than then what which who how why where will can does did was were been being our mine please want wants".split(
    " ",
  ),
)

/** A text's distinctive words, cut to five characters so that "commits" and "commit" match. */
const contentWords = (text: string) =>
  new Set(
    normalize(text)
      .split(" ")
      .filter((word) => [...word].length >= 3 && !STOPWORDS.has(word))
      .map((word) => [...word].slice(0, 5).join("")),
  )

/**
 * Whether a quote is about the change it backs: they share a distinctive word. This stops a change from borrowing an
 * unrelated phrase of the user's by accident. A reply crafted to pass it still can, which is why the note and the
 * toast show every change.
 */
const related = (quote: string, texts: readonly string[]) => {
  const target = new Set(texts.flatMap((text) => [...contentWords(text)]))
  return [...contentWords(quote)].some((word) => target.has(word))
}

/** Whether `quote` appears in the user's messages, ignoring case, spacing and punctuation. */
const quoted = (quote: unknown, evidence: string) => {
  if (typeof quote !== "string") return false
  const needle = normalize(quote)
  return needle.length >= MEMORY_QUOTE_MIN && evidence.includes(needle)
}

export type MemoryChanges = {
  readonly added: string[]
  readonly replaced: { readonly from: string; readonly to: string }[]
  readonly removed: string[]
}

/** Changes discarded by the quote check, as note lines: `+ added`, `~ old → new`, `- removed`. */
type Discarded = { readonly discarded: string[] }

/**
 * Applies the extraction reply to the parsed file, in place. A change is kept only when its quote appears in the
 * user's `messages` and relates to the change: the summary and tool output can carry text nobody typed. The others are
 * listed in `discarded`. Invalid indexes, duplicates, and forbidden texts are skipped silently; at most `maxAdds`
 * memories are added.
 */
export function applyExtraction(
  memory: ReturnType<typeof parseMemory>,
  reply: string,
  today: string,
  messages: readonly string[],
  maxAdds = MEMORY_DEFAULT_MAX_ADDS,
): MemoryChanges & Discarded {
  const ops = parseJson(reply) ?? {}
  const evidence = ` ${messages.map(normalize).join(" | ")} `
  const discarded: string[] = []
  /** The change's quote is in the user's messages and about one of `texts`; otherwise it is listed as `shown`. */
  const backed = (value: object, texts: readonly string[], shown: string) => {
    const quote = (value as { quote?: unknown }).quote
    if (quoted(quote, evidence) && related(quote as string, texts)) return true
    discarded.push(shown)
    return false
  }
  const count = memory.entries.length
  const index = (value: unknown) =>
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= count ? value - 1 : undefined
  const changes: MemoryChanges = { added: [], replaced: [], removed: [] }
  const removed = new Set<number>()
  const replaced = new Map<number, string>()

  for (const value of Array.isArray(ops.remove) ? ops.remove : []) {
    if (typeof value !== "object" || value === null) continue
    const at = index((value as { index?: unknown }).index)
    if (at === undefined || removed.has(at)) continue
    const old = memory.entries[at].entry.text
    if (backed(value, [old], `- ${old}`)) removed.add(at)
  }
  for (const value of Array.isArray(ops.replace) ? ops.replace : []) {
    if (typeof value !== "object" || value === null) continue
    const at = index((value as { index?: unknown }).index)
    const text = cleanText((value as { text?: unknown }).text)
    if (at === undefined || !text || removed.has(at) || replaced.has(at)) continue
    if (normalize(text) === normalize(memory.entries[at].entry.text)) continue
    const old = memory.entries[at].entry.text
    if (backed(value, [text, old], `~ ${old} → ${text}`)) replaced.set(at, text)
  }
  const known = new Set(memory.entries.map(({ entry }) => normalize(entry.text)))
  for (const text of replaced.values()) known.add(normalize(text))
  const adds: string[] = []
  for (const value of Array.isArray(ops.add) ? ops.add : []) {
    if (typeof value !== "object" || value === null) continue
    const text = cleanText((value as { text?: unknown }).text)
    if (!text || known.has(normalize(text)) || adds.length >= maxAdds || !backed(value, [text], `+ ${text}`)) continue
    known.add(normalize(text))
    adds.push(text)
  }

  for (const [at, text] of replaced) {
    const { line, entry } = memory.entries[at]
    memory.lines[line] = renderEntry({ date: today, text })
    changes.replaced.push({ from: entry.text, to: text })
  }
  // Removed lines go last, from the bottom, so the line numbers above stay valid.
  const last = memory.entries.at(-1)?.line
  const insertAt = last === undefined ? memory.lines.length : last + 1
  memory.lines.splice(insertAt, 0, ...adds.map((text) => renderEntry({ date: today, text })))
  changes.added.push(...adds)
  for (const at of [...removed].sort((a, b) => b - a)) {
    memory.lines.splice(memory.entries[at].line, 1)
    changes.removed.push(memory.entries[at].entry.text)
  }
  return { ...changes, discarded }
}

/**
 * Replaces the file's memories with the consolidation reply, at the position of the first memory. Fails when the reply
 * keeps fewer than the `floor` share of the `before` memories. Drops the oldest memories if the result is
 * still over `maxTokens` with the rest of the file.
 */
export function applyConsolidation(
  lines: readonly string[],
  reply: string,
  maxTokens: number,
  before: number,
  floorShare = MEMORY_DEFAULT_CONSOLIDATE_FLOOR,
) {
  const ops = parseJson(reply) ?? {}
  const memories: Entry[] = []
  for (const value of Array.isArray(ops.memories) ? ops.memories : []) {
    if (typeof value !== "object" || value === null) continue
    const text = cleanText((value as { text?: unknown }).text, false)
    const date = (value as { date?: unknown }).date
    if (text)
      memories.push({ date: typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined, text })
  }
  const floor = Math.max(1, Math.ceil(before * floorShare))
  if (memories.length < floor)
    throw new Error(
      `the consolidation kept ${memories.length} of ${before} memories (fewer than ${floor}); the file was left as it was`,
    )
  const first = lines.findIndex((line) => ENTRY.test(line))
  const rest = lines.filter((line) => !ENTRY.test(line))
  const at = first < 0 ? rest.length : lines.slice(0, first).filter((line) => !ENTRY.test(line)).length
  const render = (kept: readonly Entry[]) => [...rest.slice(0, at), ...kept.map(renderEntry), ...rest.slice(at)]
  // Oldest first; undated memories count as oldest.
  const byAge = memories
    .map((entry, position) => ({ entry, position }))
    .sort((a, b) => (a.entry.date ?? "").localeCompare(b.entry.date ?? ""))
  let kept = memories
  let dropped = 0
  while (kept.length > 1 && estimateTokens(render(kept).join("\n")) > maxTokens) {
    const oldest = byAge[dropped++]
    kept = kept.filter((entry) => entry !== oldest.entry)
  }
  return { lines: render(kept), count: kept.length, dropped }
}

const DISCARDED_HEADING = "Discarded, no matching quote from your messages (add by hand if right):"
const DISCARDED_SHOWN = 5
const DISCARDED_TEXT_LIMIT = 160

/**
 * The toast's list of discarded changes. It is for the user only: a discarded change may come from an injection in the
 * summary, so its text never goes into the session, where the model would read it.
 */
const discardedToast = (discarded: readonly string[]) =>
  discarded.length === 0
    ? []
    : [
        DISCARDED_HEADING,
        ...discarded
          .slice(0, DISCARDED_SHOWN)
          .map((line) => (line.length > DISCARDED_TEXT_LIMIT ? `${line.slice(0, DISCARDED_TEXT_LIMIT - 1)}…` : line)),
        ...(discarded.length > DISCARDED_SHOWN ? [`… and ${discarded.length - DISCARDED_SHOWN} more`] : []),
      ]

/** The session note's mention of discarded changes: a count, never their text. */
const discardedCount = (count: number) =>
  `${count} proposed ${count === 1 ? "change was" : "changes were"} discarded for lack of a matching quote from the user.`

const noteText = (
  file: string,
  changes: MemoryChanges & Discarded,
  consolidated?: { from: number; to: number; dropped: number },
) =>
  [
    `[Memory] Saved to ${file} after compaction. No reply needed.`,
    ...changes.added.map((text) => `+ ${text}`),
    ...changes.replaced.map(({ from, to }) => `~ ${from} → ${to}`),
    ...changes.removed.map((text) => `- ${text}`),
    ...(consolidated
      ? [
          `Consolidated the file from ${consolidated.from} to ${consolidated.to} memories to stay under the size limit${consolidated.dropped ? `, dropping the ${consolidated.dropped} oldest` : ""}.`,
        ]
      : []),
    ...(changes.discarded.length ? [discardedCount(changes.discarded.length)] : []),
  ].join("\n")

/**
 * Awaits a registration that only auto memory needs. A host without that API, which may throw synchronously, loses
 * the feature instead of failing the plugin's setup and taking `/compact-with` with it.
 */
const optional = <A>(register: () => Promise<A>) =>
  Promise.resolve()
    .then(register)
    .catch(() => undefined)

const isoDate = (time = Date.now()) => {
  const date = new Date(time)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Serializes this instance's memory updates. Each location loads its own copy of this module, so instances in other
 * locations take turns through the file lock instead (`withFileLock`).
 */
let memoryQueue: Promise<unknown> = Promise.resolve()
const withMemoryLock = <A>(run: () => Promise<A>) => {
  const next = memoryQueue.then(run, run)
  memoryQueue = next.catch(() => undefined)
  return next
}
/** Compaction events already handled, in case an event is delivered twice. */
const memorized = new Set<string>()

/**
 * Toasts for tui.ts, sent as plugin RPC events: unlike a synthetic message they create no inbox item, so they never
 * cost a model step or wake a session. tui.ts declares the same definition; keep the two in sync.
 */
const NOTES_RPC = {
  id: "extended-compact",
  methods: {},
  events: {
    note: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          title: { type: "string" },
          message: { type: "string" },
          variant: { type: "string", enum: ["info", "success", "warning", "error"] },
        },
        required: ["sessionID", "title", "message", "variant"],
        additionalProperties: false,
      },
    },
  },
} as const

type ToastVariant = "info" | "success" | "warning" | "error"

/**
 * Writes through a temporary file and a rename, so a reader never sees half a file. A symlinked file is written where
 * the link points, so the link survives. The file gets the permissions of `modeOf` when that exists: by default its own.
 */
async function writeAtomic(file: string, content: string, modeOf = file) {
  const target = await realpath(file).catch(() => file)
  await mkdir(path.dirname(target), { recursive: true })
  const mode = await stat(modeOf).then(
    (info) => info.mode & 0o777,
    () => undefined,
  )
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temporary, content, "utf8")
  if (mode !== undefined) await chmod(temporary, mode)
  await rename(temporary, target)
}

const ageOf = (file: string) =>
  stat(file).then(
    (info) => Date.now() - info.mtimeMs,
    () => undefined,
  )

/** Removes a directory only when it is empty, so another holder's lock, which has its token inside, survives. */
const removeEmpty = (dir: string) => rmdir(dir).catch(() => undefined)

/**
 * Removes a stale lock. Takeovers take turns through `<lock>.takeover`, and check the lock's age again once inside, so
 * a lock another waiter created meanwhile is left alone. The stale lock is renamed aside before it is removed, which
 * frees the path at once. True when the caller should try to acquire at once.
 */
async function takeOver(lock: string, token: string) {
  const age = await ageOf(lock)
  if (age === undefined) return true
  if (age <= LOCK_STALE_MS) return false
  const guard = `${lock}.takeover`
  try {
    await mkdir(guard)
  } catch {
    // Another waiter is taking over. A guard this old was left by a crash in the middle of a takeover.
    if (((await ageOf(guard)) ?? 0) > GUARD_STALE_MS) await removeEmpty(guard)
    return false
  }
  try {
    const again = await ageOf(lock)
    if (again === undefined) return true
    if (again <= LOCK_STALE_MS) return false
    const aside = `${lock}.stale-${token}`
    await rename(lock, aside)
    await rm(aside, { recursive: true, force: true })
    return true
  } catch {
    return false
  } finally {
    await removeEmpty(guard)
  }
}

/**
 * Holds `<file>.lock` (a directory, created atomically, holding a file named after this holder) while `run` works, so
 * instances of this plugin in other locations, which load their own copy of this module, take turns.
 *
 * The holder refreshes the lock's time while it works, for up to `hold` milliseconds, so a holder stuck on a call
 * without a timeout lets the lock go stale. `run` gets `held`, which says whether the lock is still this holder's: a
 * holder that stalled past the stale limit may have lost it, and must not write then. On release the lock is removed
 * only if it is still this holder's.
 */
async function withFileLock<A>(
  file: string,
  { wait, hold }: { readonly wait: number; readonly hold: number },
  run: (held: () => Promise<boolean>) => Promise<A>,
): Promise<A> {
  const lock = `${file}.lock`
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const mine = path.join(lock, token)
  await mkdir(path.dirname(file), { recursive: true })
  const deadline = Date.now() + wait
  while (true) {
    try {
      await mkdir(lock)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (await takeOver(lock, token)) continue
      if (Date.now() > deadline) throw new Error(`${lock} is held by another session`)
      await new Promise((resolve) => setTimeout(resolve, 250))
      continue
    }
    try {
      await writeFile(mine, "")
      break
    } catch (error) {
      // ENOENT: a takeover moved the new lock aside before the token was in it, so try again.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      await removeEmpty(lock)
      throw error
    }
  }
  const held = () =>
    stat(mine).then(
      () => true,
      () => false,
    )
  const started = Date.now()
  const heartbeat = setInterval(() => {
    if (Date.now() - started > hold) return clearInterval(heartbeat)
    void held()
      .then((still) => {
        if (!still) return clearInterval(heartbeat)
        const now = new Date()
        return utimes(lock, now, now)
      })
      .catch(() => undefined)
  }, LOCK_HEARTBEAT_MS)
  try {
    return await run(held)
  } finally {
    clearInterval(heartbeat)
    if (await held()) await rm(lock, { recursive: true, force: true })
  }
}

const readOrEmpty = (file: string) =>
  readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return ""
    throw error
  })

type Pending = {
  readonly instructions: string
  /** When the compaction hook added the instructions to a summary request, in epoch milliseconds. */
  readonly hooked: number[]
}

/** The compaction events of one session, in the order the server published them. */
type Seen =
  | { readonly type: "started"; readonly inputID?: string; readonly created: number }
  | { readonly type: "ended"; readonly reason: "auto" | "manual"; readonly created: number }
  | {
      readonly type: "failed"
      readonly inputID?: string
      readonly error: { readonly type: string; readonly message: string }
      readonly created: number
    }
  | { readonly type: "cancelled"; readonly inboxID: string }

type Settled =
  /** `since`: summary requests before this belonged to an earlier compaction. */
  | { readonly type: "ended"; readonly since: number }
  | { readonly type: "failed"; readonly message: string }
  | { readonly type: "cancelled" }
  | { readonly type: "stopped"; readonly reason: "timeout" | "unload" }
  | { readonly type: "lost"; readonly message: string }

const COMPACTION_EVENTS = [
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.inbox.cancelled",
] as const

const failureText = (message: string) => {
  const line = message.split("\n")[0]?.trim() || "unknown error"
  return line.length > FAILURE_TEXT_LIMIT ? `${line.slice(0, FAILURE_TEXT_LIMIT)}…` : line
}

/**
 * How the compaction queued as `inboxID` settled, or undefined while it is still pending. Its start event names it;
 * a session runs one compaction at a time, so the next manual end after that start is its own. Ends and failures
 * before that start close earlier compactions, such as a `/compact` already running when the request came in.
 */
function settle(log: readonly Seen[], inboxID: string, since: number): Settled | undefined {
  let started = false
  for (const seen of log) {
    if (seen.type === "cancelled") {
      if (seen.inboxID === inboxID) return { type: "cancelled" }
      continue
    }
    if (seen.type === "failed" && seen.inputID === inboxID)
      return seen.error.type === "aborted" ? { type: "cancelled" } : { type: "failed", message: seen.error.message }
    if (!started) {
      if (seen.type === "started" && seen.inputID === inboxID) started = true
      else if (seen.type !== "started") since = Math.max(since, seen.created)
      continue
    }
    if (seen.type === "ended" && seen.reason === "manual") return { type: "ended", since }
  }
  return undefined
}

/** One of the compaction events this plugin subscribes to, as a log entry. */
function toSeen(
  event:
    | { readonly type: "session.inbox.cancelled"; readonly data: { readonly inboxID: string } }
    | {
        readonly type: "session.compaction.started"
        readonly created: number
        readonly data: { readonly inputID?: string }
      }
    | {
        readonly type: "session.compaction.ended"
        readonly created: number
        readonly data: { readonly reason: "auto" | "manual" }
      }
    | {
        readonly type: "session.compaction.failed"
        readonly created: number
        readonly data: {
          readonly inputID?: string
          readonly error: { readonly type: string; readonly message: string }
        }
      },
): Seen {
  if (event.type === "session.inbox.cancelled") return { type: "cancelled", inboxID: event.data.inboxID }
  if (event.type === "session.compaction.started")
    return { type: "started", inputID: event.data.inputID, created: event.created }
  if (event.type === "session.compaction.ended")
    return { type: "ended", reason: event.data.reason, created: event.created }
  return { type: "failed", inputID: event.data.inputID, error: event.data.error, created: event.created }
}

const frame = (instructions: string) =>
  [
    "The user gave these instructions for this summary. Follow them when deciding what to keep, emphasize, or leave out.",
    "Where they conflict with the general summary rules that follow, the user's instructions take precedence, but still use the required template and its section headings.",
    "",
    "<user-instructions>",
    instructions,
    "</user-instructions>",
  ].join("\n")

const BACKGROUND_HINT = `Set "compaction": { "background": false } in opencode.json(c) so instructions always apply.`

const SKIPPED = `Compaction completed, but your instructions were skipped: OpenCode reused a background summary written before /${COMMAND}. ${BACKGROUND_HINT}`

// ---------------------------------------------------------------------------------------------------------------------
// Auto prune: the agent replaces tool outputs it no longer needs with a short note. Pure functions; the wiring is in
// `setup`.

const PRUNE_TOOL = "context_prune"
const RECALL_TOOL = "context_recall"
/** Outputs at least this big (estimated tokens) get an ID and can be pruned; smaller ones save too little. */
const PRUNE_MIN_TOKENS = 1_000
/** The meter is added at the start of each turn, and again when the context grew this much since the last one. */
const METER_GROWTH_TOKENS = 10_000
/**
 * A prune of an output with more than this many times its size after it is refused unless forced: the next request
 * re-reads all of that without the prompt cache. With Anthropic's prices, 3 pays off within about 35 requests.
 */
const PRUNE_DEFAULT_MAX_RATIO = 3
/**
 * From this share of the context window on, the limit is lifted: a compaction is near, and pruning keeps details a
 * summary would lose.
 */
const PRUNE_DEFAULT_UNLIMITED_ABOVE = 0.7
/** The meter is shown only when something is cheap to prune, or the context is at least this share of the window. */
const METER_MIN_SHARE = 0.5
/** The same threshold in tokens, when the model's window is unknown. */
const METER_MIN_TOKENS = 100_000
/** A meter repeats when the context enters another band: a tenth of the window, or this many tokens when it's unknown. */
const METER_BAND_TOKENS = 50_000
/**
 * Ends every note this plugin adds before a step. Some providers join the note and the user's next message into one text
 * (claude-agent replays them that way), so without a break the two run together.
 */
const NOTE_BREAK = "\n\n"
/** An image counts as this many tokens in the estimate of what follows an output, whatever its bytes. */
const MEDIA_TOKENS = 1_500
/** The most text one recall returns. */
const RECALL_MAX_CHARS = 20_000
/** A pruned output is kept for recall up to this length. */
const PRUNE_TEXT_MAX_CHARS = 500_000
const PRUNE_NOTE_LIMIT = 300
const DAY_MS = 24 * 60 * 60_000
/** Prune records of sessions unused for this many days are deleted at startup. */
const PRUNE_DEFAULT_KEEP_DAYS = 30
/** A prune record in use is rewritten this often, at most, so the cleanup keeps it. */
const PRUNE_REFRESH_MS = DAY_MS

export function readPruneSettings(options: Readonly<Record<string, unknown>>) {
  const keepDays = numberOption(options.auto_prune_keep_days, PRUNE_DEFAULT_KEEP_DAYS, { min: 1 })
  return {
    enabled: options.auto_prune !== false,
    /** Prunes that would take more requests than this to pay off are refused unless forced; 0: no limit. */
    /** The most tokens after an output, as a multiple of its size, for a prune without force; 0: no limit. */
    maxRatio: numberOption(options.auto_prune_max_reread_ratio, PRUNE_DEFAULT_MAX_RATIO, { min: 0 }),
    /** From this share of the context window on, the limit is lifted. */
    unlimitedAbove: numberOption(options.auto_prune_unlimited_above, PRUNE_DEFAULT_UNLIMITED_ABOVE, { min: 0, max: 1 }),
    /** Records of sessions unused this long are deleted. */
    keepMs: keepDays * DAY_MS,
    /** A record in use is refreshed when older than this: well within `keepMs`, so a session in use never loses it. */
    refreshMs: Math.min(PRUNE_REFRESH_MS, (keepDays * DAY_MS) / 4),
  }
}

/** A pruned output, keyed by its tool call ID. Everything the stub shows comes from here, so it never changes. */
export type PruneEntry = {
  readonly handle: string
  readonly tool: string
  readonly tokens: number
  readonly note: string
  readonly at: number
}

/** A prunable output in the latest request. */
export type Visible = {
  readonly id: string
  readonly tool: string
  readonly text: string
  readonly tokens: number
  /** Estimated tokens after the output in the request: what a prune makes the next request re-read uncached. */
  readonly tail: number
}

/**
 * Whether pruning the output is within the limit: at most `maxRatio` times its size comes after it, which the next
 * request would re-read without the prompt cache. Always, when `maxRatio` is 0.
 */
export const cheapToPrune = (output: Visible, maxRatio = PRUNE_DEFAULT_MAX_RATIO) =>
  maxRatio === 0 || output.tail <= maxRatio * output.tokens

type ResultPart = {
  readonly type: "tool-result"
  readonly id: string
  readonly name: string
  readonly result: { readonly type: string; readonly value: unknown }
  readonly running?: boolean
  readonly providerExecuted?: boolean
}

/** A short, stable ID for a tool call, shown on its output; `pruneMessages` uses a longer one when two collide. */
export const handleOf = (callID: string, length = 6) =>
  `o${createHash("sha256").update(callID).digest("hex").slice(0, length)}`

export const formatTokens = (tokens: number) =>
  tokens >= 1_000 ? `${(tokens / 1_000).toFixed(1).replace(/\.0$/, "")}k` : String(Math.round(tokens))

const isResult = (part: unknown): part is ResultPart =>
  typeof part === "object" &&
  part !== null &&
  (part as { type?: unknown }).type === "tool-result" &&
  typeof (part as { id?: unknown }).id === "string" &&
  typeof (part as { result?: unknown }).result === "object" &&
  (part as { result?: unknown }).result !== null

/** The text of a finished text or content result; undefined for JSON, errors, and results still running. */
function resultText(part: ResultPart): string | undefined {
  if (part.running || part.providerExecuted) return undefined
  const { type, value } = part.result
  if (type === "text") return typeof value === "string" ? value : undefined
  if (type !== "content" || !Array.isArray(value)) return undefined
  const texts = value.flatMap((item: unknown) =>
    typeof item === "object" &&
    item !== null &&
    (item as { type?: unknown }).type === "text" &&
    typeof (item as { text?: unknown }).text === "string"
      ? [(item as { text: string }).text]
      : [],
  )
  return texts.length ? texts.join("\n") : undefined
}

const tagLine = (handle: string, tokens: number) => `[output ${handle} · ~${formatTokens(tokens)} tokens]`

export const stubText = (entry: PruneEntry) =>
  `[output ${entry.handle} pruned · was ~${formatTokens(entry.tokens)} tokens of ${entry.tool} output · full text: ${RECALL_TOOL} ${entry.handle}]${entry.note ? ` ${entry.note}` : ""}`

/** The ID of the last tool result in the messages: where a session stood when the plugin first saw it. */
export function lastResultID(messages: readonly unknown[]): string | null {
  let last: string | null = null
  for (const message of messages) {
    const content = (message as { content?: unknown }).content
    if (Array.isArray(content)) for (const part of content) if (isResult(part)) last = part.id
  }
  return last
}

/**
 * The request messages with pruned outputs replaced by their stubs and prunable outputs tagged with their ID, plus the
 * prunable outputs by ID. The result depends only on the messages, `pruned` and `baseline`, so every request shows an
 * output the same way, and a provider that compares requests (claude-agent) sees a change only when something is
 * pruned.
 *
 * Outputs up to the `baseline` tool result, the session's last when the plugin first saw it, are left untagged:
 * tagging them would change messages the provider already has, and make it read the whole history again uncached.
 * Once the baseline result is gone from the history, as after a compaction that doesn't keep it, every output counts.
 *
 * An output whose short ID is already taken, by a pruned output or an earlier one in the messages, gets a longer ID.
 */
export function pruneMessages(
  messages: readonly unknown[],
  pruned: Readonly<Record<string, PruneEntry>>,
  baseline: string | null = null,
) {
  const visible = new Map<string, Visible>()
  /** Which call each ID belongs to. */
  const used = new Map<string, string>()
  for (const [id, entry] of Object.entries(pruned)) used.set(entry.handle, id)
  const positions = new Map<string, { readonly message: number; readonly part: number }>()
  let tagging = baseline === null || lastResultID(messages) === null
  if (!tagging) {
    const present = messages.some((message) => {
      const content = (message as { content?: unknown }).content
      return Array.isArray(content) && content.some((part: unknown) => isResult(part) && part.id === baseline)
    })
    tagging = !present
  }
  const out = messages.map((message, messageIndex) => {
    const content = (message as { content?: unknown }).content
    if (!Array.isArray(content)) return message
    let changed = false
    const parts = content.map((part: unknown, partIndex: number) => {
      if (!isResult(part)) return part
      if (!tagging) {
        if (part.id === baseline) tagging = true
        return part
      }
      const entry = pruned[part.id]
      if (entry) {
        changed = true
        return { ...part, result: { type: "text", value: stubText(entry) } }
      }
      const text = resultText(part)
      if (text === undefined) return part
      const tokens = estimateTokens(text)
      if (tokens < PRUNE_MIN_TOKENS) return part
      let handle = handleOf(part.id)
      const owner = used.get(handle)
      if (owner !== undefined && owner !== part.id) handle = handleOf(part.id, 12)
      used.set(handle, part.id)
      visible.set(handle, { id: part.id, tool: part.name, text, tokens, tail: 0 })
      positions.set(handle, { message: messageIndex, part: partIndex })
      changed = true
      const tag = tagLine(handle, tokens)
      return part.result.type === "text"
        ? { ...part, result: { type: "text", value: `${tag}\n${text}` } }
        : {
            ...part,
            result: { type: "content", value: [{ type: "text", text: tag }, ...(part.result.value as unknown[])] },
          }
    })
    return changed ? { ...(message as object), content: parts } : message
  })
  if (visible.size) {
    // What follows each output, estimated from the rewritten messages.
    const sizes = out.map((message) => {
      const content = (message as { content?: unknown }).content
      return Array.isArray(content) ? content.map(partTokens) : [partTokens(content)]
    })
    const after: number[] = new Array(out.length + 1).fill(0)
    for (let index = out.length - 1; index >= 0; index--)
      after[index] = after[index + 1] + sizes[index].reduce((sum, size) => sum + size, 0)
    for (const [handle, output] of visible) {
      const at = positions.get(handle)!
      const rest = sizes[at.message].slice(at.part + 1).reduce((sum, size) => sum + size, 0)
      visible.set(handle, { ...output, tail: rest + after[at.message + 1] })
    }
  }
  return { messages: out, visible }
}

/**
 * A message part's estimated tokens, from what the model reads: text, tool inputs, and tool results. Provider metadata,
 * such as reasoning signatures, doesn't count, and images and files count a fixed amount. An estimate only: it never
 * throws.
 */
function partTokens(part: unknown): number {
  try {
    if (typeof part === "string") return estimateTokens(part)
    if (typeof part !== "object" || part === null) return 0
    const { type, text, input, result } = part as { type?: unknown; text?: unknown; input?: unknown; result?: unknown }
    if (type === "media" || type === "file" || type === "image") return MEDIA_TOKENS
    if (typeof text === "string") return estimateTokens(text)
    if (type === "tool-call") return estimateTokens(JSON.stringify(input) ?? "")
    if (type === "tool-result" && typeof result === "object" && result !== null) {
      const value = (result as { value?: unknown }).value
      if (typeof value === "string") return estimateTokens(value)
      if (Array.isArray(value)) return value.reduce((sum: number, item: unknown) => sum + partTokens(item), 0)
      return estimateTokens(JSON.stringify(value) ?? "")
    }
    return 0
  } catch {
    return 0
  }
}

/**
 * Lines of a pruned output: those containing `pattern` (plain text, any case; `|` separates alternatives), or a range,
 * numbered and cut at `RECALL_MAX_CHARS`.
 */
export function recallText(text: string, options: { pattern?: string; offset?: number; limit?: number }) {
  const lines = text.split("\n")
  let selected: string[]
  if (options.pattern) {
    // Plain text, never a regular expression: a pattern from the model could take the server hours to match.
    const pattern = options.pattern
    const needles = pattern
      .split("|")
      .map((needle) => needle.trim().toLowerCase())
      .filter(Boolean)
    const test = (line: string) => {
      const lower = line.toLowerCase()
      return needles.some((needle) => lower.includes(needle))
    }
    selected = lines.flatMap((line, index) => (test(line) ? [`${index + 1}: ${line}`] : []))
    if (selected.length === 0)
      return `No line matches ${JSON.stringify(pattern)} in the output's ${lines.length} lines.`
  } else {
    const start = Math.max(1, Math.floor(options.offset ?? 1))
    const end = options.limit !== undefined ? start + Math.max(1, Math.floor(options.limit)) - 1 : lines.length
    selected = lines.slice(start - 1, end).map((line, index) => `${start + index}: ${line}`)
    if (selected.length === 0) return `The output has ${lines.length} lines.`
  }
  const joined = selected.join("\n")
  return joined.length > RECALL_MAX_CHARS
    ? `${joined.slice(0, RECALL_MAX_CHARS)}\n[… cut at ${RECALL_MAX_CHARS} characters; narrow it with pattern, offset or limit]`
    : joined
}

export function meterText(meter: {
  readonly context: number
  readonly window?: number
  /** Outputs cheap to prune; unset when the plugin hasn't seen a request of the session yet, as right after a reload. */
  readonly prunable?: number
  readonly prunableTokens?: number
  /** The context is so full that any output counts as prunable. */
  readonly full?: boolean
  readonly cost?: number
  readonly turnMs?: number
}) {
  const parts = [
    meter.window
      ? `context ${formatTokens(meter.context)} of ${formatTokens(meter.window)} tokens (${Math.round((meter.context / meter.window) * 100)}%)`
      : `context ${formatTokens(meter.context)} tokens`,
  ]
  if (meter.prunable !== undefined)
    parts.push(
      meter.prunable
        ? `${meter.prunable} ${meter.prunable === 1 ? "output" : "outputs"} ${meter.full ? "prunable" : "cheap to prune"}, ~${formatTokens(meter.prunableTokens ?? 0)} tokens`
        : meter.full
          ? "no prunable outputs"
          : "nothing cheap to prune",
    )
  if (meter.cost) parts.push(`session cost $${meter.cost.toFixed(2)}`)
  if (meter.turnMs !== undefined && meter.turnMs >= 60_000)
    parts.push(`this turn ${Math.round(meter.turnMs / 60_000)} min`)
  return `[Context meter, automatic, not from the user] ${parts.join(" · ")}`
}

/**
 * The prune tool's description. It never depends on the settings: a provider that caches the tool list (claude-agent)
 * would read every open session again uncached whenever it changed. The configured limit shows in refusals instead.
 */
const PRUNE_DESCRIPTION = [
  "Replace tool outputs you no longer need with a one-line note, so every later request carries less context.",
  `Outputs of about ${formatTokens(PRUNE_MIN_TOKENS)} tokens or more start with a tag such as [output o3fa9c1 · ~3.2k tokens]; pass those IDs.`,
  "Cost: a prune makes the next request re-read everything after the pruned output once, without the prompt cache, and saves a cached read of the output on every later request. With Anthropic's prices it pays off after about 12 × (tokens after it ÷ its tokens) later requests, so prune an output right after taking what you need from it, while little comes after it.",
  "Outputs with more after them than the user's limit allows, a multiple of their size, are refused, with the numbers, unless you pass force: true; force is right for an output you are sure will cost attention for many more requests. Near the compaction threshold the limit is lifted.",
  "Prune several outputs in one call. In each note, keep what you still need: paths, line numbers, key values, conclusions.",
  `The full text stays available through ${RECALL_TOOL}. A context meter shows the context size and the outputs cheap to prune.`,
].join(" ")

const RECALL_DESCRIPTION = [
  `Read back a tool output you pruned with ${PRUNE_TOOL}, by its ID.`,
  "Pass pattern for the lines containing it (plain text, any case; separate alternatives with |), or offset and limit (line numbers) for a range; with neither, it returns the output from the start.",
  `Lines are numbered and the result is cut at ${RECALL_MAX_CHARS.toLocaleString("en-US")} characters. The text enters your context again, so ask for the part you need.`,
].join(" ")

export default Plugin.define({
  id: "extended-compact",
  async setup(ctx) {
    const memory = readMemorySettings(ctx.options ?? {})
    const prune = readPruneSettings(ctx.options ?? {})
    const pending = new Map<string, Pending>()
    const waits = new Set<AbortController>()
    const lifetime = new AbortController()
    /** The user's prompts per session since its last memory update: the only accepted source of memories. */
    const evidence = new Map<string, { readonly text: string }[]>()
    /** Memory notes waiting for the session's next step, which records them without a model step of their own. */
    const stepNotes = new Map<string, { text: string; description: string }[]>()
    const notes = memory.enabled ? await optional(() => ctx.rpc.register(NOTES_RPC, {})) : undefined
    /** The longest one memory update refreshes the file lock: two model calls, plus a minute for the rest. */
    const lockHold = 2 * memory.callTimeoutMs + 60_000
    /** Waiters give up after this: past the longest hold plus the time the lock then takes to go stale. */
    const lockWait = Math.max(LOCK_WAIT_MS, lockHold + LOCK_STALE_MS + 60_000)

    const toast = (sessionID: string, title: string, message: string, variant: ToastVariant) =>
      notes?.events.emit("note", { sessionID, title, message, variant }).catch(() => undefined)

    /**
     * Whether auto memory and auto prune apply to a session: top-level sessions only. Subagent sessions are task-scoped
     * and their "user" is the parent agent; home_memory's maintenance sessions are prompted with other sessions'
     * transcripts.
     */
    const topLevel = new Map<string, boolean>()
    const isTopLevel = async (sessionID: string) => {
      const known = topLevel.get(sessionID)
      if (known !== undefined) return known
      const lookup = () => ctx.session.get({ sessionID }).catch(() => undefined)
      const session = (await lookup()) ?? (await lookup())
      if (!session) return false
      const eligible = session.parentID === undefined && session.metadata?.homeMemoryMaintenance !== true
      topLevel.set(sessionID, eligible)
      return eligible
    }

    // --- Auto memory ---

    /** The configured memory model when it is available, else the session's current model, else the summary's. */
    const memoryModel = async (
      sessionID: string,
      summaryModel: ModelRef | undefined,
    ): Promise<ModelRef | undefined> => {
      const wanted = memory.model
      if (wanted) {
        const models = await ctx.model.list().catch(() => undefined)
        const found = models?.data.find((model) => model.providerID === wanted.providerID && model.id === wanted.id)
        if (
          found &&
          found.enabled !== false &&
          (!wanted.variant || found.variants.some((variant) => variant.id === wanted.variant))
        )
          return wanted
      }
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      return session?.model ?? summaryModel
    }

    /**
     * Shows a memory note as a toast now, and records it in the session at its next step. `toastOnly` lines go to the
     * toast alone.
     */
    const memoryNote = (
      sessionID: string,
      text: string,
      description: string,
      variant: ToastVariant,
      toastOnly: readonly string[] = [],
    ) => {
      const queued = stepNotes.get(sessionID) ?? []
      queued.push({ text, description })
      stepNotes.set(sessionID, queued.slice(-10))
      // The first line is addressed to the agent; the toast shows the rest when there is any.
      const lines = text.split("\n")
      void toast(
        sessionID,
        description,
        [...(lines.length > 1 ? lines.slice(1) : lines), ...toastOnly].join("\n"),
        variant,
      )
    }

    const recordEvidence = (sessionID: string, text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return
      const list = evidence.get(sessionID) ?? []
      // A long prompt is usually a paste with the user's own words around it: keep both ends.
      const half = EVIDENCE_PROMPT_CHARS / 2
      list.push({
        text:
          trimmed.length > EVIDENCE_PROMPT_CHARS ? `${trimmed.slice(0, half)}\n[…]\n${trimmed.slice(-half)}` : trimmed,
      })
      let total = list.reduce((sum, item) => sum + item.text.length, 0)
      while (list.length > EVIDENCE_PROMPTS || (list.length > 1 && total > EVIDENCE_CHARS))
        total -= list.shift()!.text.length
      // Most recently prompted sessions last, so the oldest can go when too many are kept.
      evidence.delete(sessionID)
      evidence.set(sessionID, list)
      if (evidence.size > 200) evidence.delete(evidence.keys().next().value as string)
    }

    /** Saves the durable facts in a compaction summary to the memory file, and consolidates the file when it is too big. */
    const memorize = (sessionID: string, summary: string, summaryModel: ModelRef | undefined) =>
      withMemoryLock(() =>
        withFileLock(memory.file, { wait: lockWait, hold: lockHold }, async (held) => {
          const consumed = [...(evidence.get(sessionID) ?? [])]
          // Nothing the user wrote since the last update, so nothing can be saved.
          if (consumed.length === 0) return
          const messages = consumed.map((item) => item.text)
          const file = memory.file
          const before = await readOrEmpty(file)
          const parsed = parseMemory(before)
          const model = await memoryModel(sessionID, summaryModel)
          const generate = (prompt: string) =>
            ctx.experimental.generate.text(model ? { prompt, model } : { prompt }, {
              signal: AbortSignal.timeout(memory.callTimeoutMs),
            })
          const extraction = await generate(
            extractionPrompt(
              parsed.entries.map(({ entry }) => entry),
              summary,
              messages,
              memory.maxAdds,
            ),
          )
          // Once these prompts led to a result (saved, or nothing to save), the next update starts from newer ones. On a
          // failure or an aborted write they stay, so a later compaction can still save what they say.
          const consume = () => {
            const left = (evidence.get(sessionID) ?? []).filter((item) => !consumed.includes(item))
            if (left.length) evidence.set(sessionID, left)
            else evidence.delete(sessionID)
          }
          const changes = applyExtraction(parsed, extraction.text, isoDate(), messages, memory.maxAdds)
          if (changes.added.length + changes.replaced.length + changes.removed.length === 0) {
            // Only discarded changes: shown so the user can add the right ones by hand. The prompts still count as
            // read, so the same proposals don't come back at every compaction.
            consume()
            if (changes.discarded.length)
              memoryNote(
                sessionID,
                `[Memory] Nothing was saved after compaction. No reply needed.\n${discardedCount(changes.discarded.length)}`,
                "Memory changes discarded",
                "warning",
                discardedToast(changes.discarded),
              )
            return
          }

          let lines = parsed.lines
          let consolidated: { from: number; to: number; dropped: number } | undefined
          if (estimateTokens(lines.join("\n")) > memory.maxTokens) {
            const current = parseMemory(lines.join("\n"))
            const reply = await generate(
              consolidationPrompt(
                current.entries.map(({ entry }) => entry),
                Math.floor(memory.maxTokens * memory.consolidateTarget),
              ),
            )
            const result = applyConsolidation(
              lines,
              reply.text,
              memory.maxTokens,
              current.entries.length,
              memory.consolidateFloor,
            )
            consolidated = { from: current.entries.length, to: result.count, dropped: result.dropped }
            lines = result.lines
          }

          // The user may have edited the file while the model was thinking; their edit wins.
          if ((await readOrEmpty(file)) !== before)
            return memoryNote(
              sessionID,
              `[Memory] ${file} changed while it was being updated after compaction, so nothing was saved this time. No reply needed.`,
              "Memory not saved",
              "warning",
            )
          if (!(await held()))
            throw new Error("another session took over the memory file's lock, so nothing was saved this time")
          if (consolidated) await writeAtomic(`${file}.bak`, before, file)
          await writeAtomic(file, `${lines.join("\n")}\n`)
          consume()
          memoryNote(
            sessionID,
            noteText(file, changes, consolidated),
            "Saved to memory",
            "info",
            discardedToast(changes.discarded),
          )
        }),
      ).catch((error: unknown) =>
        memoryNote(
          sessionID,
          `[Memory] Updating ${memory.file} after compaction failed: ${failureText(error instanceof Error ? error.message : String(error))}. No reply needed.`,
          "Memory update failed",
          "error",
        ),
      )

    // --- Auto prune ---

    /**
     * Each session's prune record, loaded from storage on first use: its pruned outputs by tool call ID, and its
     * baseline (see `pruneMessages`). `baseline` is undefined for a session not seen yet, and for records written before
     * baselines existed, whose outputs were all tagged; `stored` says which.
     */
    type PruneState = {
      readonly entries: Record<string, PruneEntry>
      baseline?: string | null
      stored: boolean
      /** When the record was last written, so a session in use refreshes it before the cleanup could take it. */
      updated: number
    }
    const pruned = new Map<string, Promise<PruneState>>()
    /** Each session's prunable outputs in its latest request, by ID: what `context_prune` can prune. */
    const visible = new Map<string, Map<string, Visible>>()
    /** Each session's context size after its latest step, from `session.step.ended`. */
    const usage = new Map<string, number>()
    /** The context size each session's last meter showed. */
    const metered = new Map<string, number>()
    /** What each session's last meter reported, as a key: a meter repeats only when this changes. */
    const meterShown = new Map<string, string>()
    const turnStart = new Map<string, number>()
    /** Storage writes per session, in order. */
    const saving = new Map<string, Promise<unknown>>()
    let models:
      | { readonly at: number; readonly list: Promise<Awaited<ReturnType<typeof ctx.model.list>> | undefined> }
      | undefined

    const pruneKey = (sessionID: string) => `prune/${sessionID}`
    const textKey = (sessionID: string, handle: string) => `prune-text/${sessionID}/${handle}`

    const savePruned = (sessionID: string, state: PruneState) => {
      state.updated = Date.now()
      const record = {
        updated: state.updated,
        entries: state.entries,
        ...(state.baseline !== undefined ? { baseline: state.baseline } : {}),
      }
      const next = (saving.get(sessionID) ?? Promise.resolve()).then(() =>
        ctx.storage.set(pruneKey(sessionID), record as never),
      )
      saving.set(
        sessionID,
        next.catch(() => undefined),
      )
      return next
    }

    const loadPruned = (sessionID: string) => {
      const known = pruned.get(sessionID)
      if (known) return known
      const read = () => ctx.storage.get(pruneKey(sessionID))
      const later = (ms: number) => () => new Promise((resolve) => setTimeout(resolve, ms)).then(read)
      const loading = read()
        .catch(later(200))
        .catch(later(1_000))
        .then((value): PruneState => {
          if (typeof value !== "object" || value === null) return { entries: {}, stored: false, updated: 0 }
          const record = value as { entries?: unknown; baseline?: unknown; updated?: unknown }
          const entries =
            typeof record.entries === "object" && record.entries !== null
              ? (record.entries as Record<string, PruneEntry>)
              : {}
          const baseline =
            typeof record.baseline === "string" || record.baseline === null
              ? (record.baseline as string | null)
              : undefined
          return { entries, baseline, stored: true, updated: typeof record.updated === "number" ? record.updated : 0 }
        })
      // A failed read is not remembered, so the next request tries again. Taking it for "no record" would overwrite the
      // real one.
      loading.catch(() => {
        if (pruned.get(sessionID) === loading) pruned.delete(sessionID)
      })
      pruned.set(sessionID, loading)
      return loading
    }

    /** Rewrites a top-level session's request: stubs for pruned outputs, IDs on prunable ones. */
    const applyPrune = async (sessionID: string, event: { messages: unknown[] }, remember: boolean) => {
      let state: PruneState
      try {
        state = await loadPruned(sessionID)
      } catch {
        // Storage can't be read: this request goes out as it is.
        return
      }
      if (!state.stored) {
        // First sight of this session: outputs it already has stay as they are.
        state.stored = true
        state.baseline = lastResultID(event.messages)
        void savePruned(sessionID, state).catch(() => undefined)
      } else if (Date.now() - state.updated > prune.refreshMs) void savePruned(sessionID, state).catch(() => undefined)
      const result = pruneMessages(event.messages, state.entries, state.baseline ?? null)
      event.messages = result.messages
      if (!remember) return
      visible.delete(sessionID)
      visible.set(sessionID, result.visible)
      // Each map holds its outputs' full text, so only the most recently active sessions keep theirs.
      if (visible.size > 20) visible.delete(visible.keys().next().value as string)
    }

    /** The session's model window, as OpenCode measures it for compaction, and the session's cost so far. */
    const sessionModel = async (sessionID: string) => {
      if (!models || Date.now() - models.at > 5 * 60_000)
        models = { at: Date.now(), list: ctx.model.list().catch(() => undefined) }
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      const model = session?.model
      const found =
        model && (await models.list)?.data.find((item) => item.providerID === model.providerID && item.id === model.id)
      const limit = found?.limit
      const window = limit
        ? limit.input && limit.context
          ? Math.min(limit.input, limit.context)
          : limit.input || limit.context
        : 0
      return { window: window > 0 ? window : undefined, cost: session?.cost }
    }
    /** Whether the context is so full that the limit is lifted. */
    const nearlyFull = (context: number | undefined, window: number | undefined) =>
      context !== undefined && window !== undefined && context >= window * prune.unlimitedAbove
    /** Whether an output counts as prunable now: within the limit, or the context is nearly full. */
    const prunableNow = (output: Visible, full: boolean) => full || cheapToPrune(output, prune.maxRatio)

    /** The meter for a session's next step, when one is due: at the start of a turn, or after the context grew. */
    const meter = async (sessionID: string, first: boolean) => {
      if (first) turnStart.set(sessionID, Date.now())
      const context = usage.get(sessionID)
      if (context === undefined) return undefined
      const last = metered.get(sessionID)
      if (!first) {
        // Mid-turn right after a reload, there is nothing to compare with: wait for the growth rule.
        if (last === undefined || context < last + METER_GROWTH_TOKENS) {
          if (last === undefined || context < last) metered.set(sessionID, context)
          return undefined
        }
      }
      metered.set(sessionID, context)
      // The step comes before its request is built, so these are the previous request's outputs, less any pruned since.
      const shown = visible.get(sessionID)
      const entries = await loadPruned(sessionID).then(
        (state) => state.entries,
        () => undefined,
      )
      const { window, cost } = await sessionModel(sessionID)
      const full = nearlyFull(context, window)
      const outputs =
        shown && entries
          ? [...shown.values()].filter((output) => !entries[output.id] && prunableNow(output, full))
          : undefined
      // With nothing cheap to prune in a small context, a meter would only add noise to the history.
      const large = window !== undefined ? context >= window * METER_MIN_SHARE : context >= METER_MIN_TOKENS
      if (!outputs?.length && !large) return undefined
      // Repeat only when something reported changed: the band of the context, the outputs cheap to prune, or whether the
      // limit is lifted. The same line every turn would only add to the history.
      const band = window !== undefined ? Math.floor((context / window) * 10) : Math.floor(context / METER_BAND_TOKENS)
      const key = `${band}|${outputs?.length ?? "?"}|${full}`
      if (meterShown.get(sessionID) === key) return undefined
      meterShown.set(sessionID, key)
      const start = turnStart.get(sessionID)
      return meterText({
        context,
        window,
        prunable: outputs?.length,
        prunableTokens: outputs?.reduce((sum, output) => sum + output.tokens, 0),
        full: full || prune.maxRatio === 0,
        cost,
        turnMs: start === undefined ? undefined : Date.now() - start,
      })
    }

    /** Whether the request rewriting is in place; without it, the tools would have nothing to act on. */
    let pruning = false
    /** Child sessions' requests never list the tools, so their tool list stays the same in every request. */
    const hideTools = (event: { tools: Record<string, unknown> }) => {
      delete event.tools[PRUNE_TOOL]
      delete event.tools[RECALL_TOOL]
    }
    if (prune.enabled) {
      // Every agent request of a top-level session is rewritten the same way; child sessions don't get the tools.
      pruning =
        (await optional(async () => {
          await ctx.session.hook("context", async (event) => {
            if (!(await isTopLevel(event.sessionID))) return hideTools(event)
            await applyPrune(event.sessionID, event as { messages: unknown[] }, true)
          })
          return true
        })) === true
      // Side requests read the same history, so they see it the same way.
      if (pruning)
        await optional(() =>
          ctx.session.hook("generate", async (event) => {
            if (await isTopLevel(event.sessionID))
              await applyPrune(event.sessionID, event as { messages: unknown[] }, false)
            else hideTools(event)
          }),
        )
      // Records of sessions unused for `auto_prune_keep_days` go, so storage doesn't grow forever. This runs whenever the
      // plugin loads, also on a config change; a session in use refreshes its record long before.
      void (async () => {
        const cutoff = Date.now() - prune.keepMs
        let after: string | undefined
        do {
          const page = await ctx.storage.scan({ prefix: "prune/", after, limit: 100 })
          for (const { key, value } of page.entries) {
            const updated = (value as { updated?: unknown } | null)?.updated
            if (typeof updated === "number" && updated >= cutoff) continue
            const sessionID = key.slice("prune/".length)
            // In use in this process: its record is refreshed on its next request.
            if (pruned.has(sessionID)) continue
            let textAfter: string | undefined
            do {
              const texts = await ctx.storage.scan({ prefix: `prune-text/${sessionID}/`, after: textAfter, limit: 100 })
              for (const entry of texts.entries) await ctx.storage.remove(entry.key)
              textAfter = texts.next
            } while (textAfter)
            await ctx.storage.remove(key)
          }
          after = page.next
        } while (after && !lifetime.signal.aborted)
      })().catch(() => undefined)
    }

    // Before each model step: queued memory notes, and the context meter when one is due. Both are recorded without a
    // step of their own.
    if (memory.enabled || prune.enabled)
      await optional(() =>
        ctx.session.hook("experimental.step", async (event) => {
          const queued = stepNotes.get(event.sessionID)
          if (queued) {
            stepNotes.delete(event.sessionID)
            event.messages.push(...queued.map((note) => ({ ...note, text: `${note.text}${NOTE_BREAK}` })))
          }
          if (!pruning || !(await isTopLevel(event.sessionID))) return
          const text = await meter(event.sessionID, event.first)
          if (text) event.messages.push({ text: `${text}${NOTE_BREAK}`, metadata: { "extended-compact": "meter" } })
        }),
      )

    // Every summary request of a session with pending instructions gets them, background ones included: a background
    // summary started after the request may be the one the compaction swaps in. With auto memory on, top-level
    // sessions' summaries are also asked to keep durable facts about the user. With auto prune on, pruned outputs stay
    // pruned in the summary request.
    await ctx.session.hook("compaction", async (event) => {
      // The summary reads the history as the agent sees it, without what it pruned.
      if (pruning) {
        if (await isTopLevel(event.sessionID))
          await applyPrune(event.sessionID, event as { messages: unknown[] }, false)
        else hideTools(event)
      }
      const entry = pending.get(event.sessionID)
      if (entry) {
        entry.hooked.push(Date.now())
        event.messages.push({ role: "user", content: [{ type: "text", text: frame(entry.instructions) }] })
      }
      if (memory.enabled && (await isTopLevel(event.sessionID)))
        event.messages.push({ role: "user", content: [{ type: "text", text: MEMORY_HINT }] })
    })

    // Collects what the user wrote, the evidence memories must quote. Prompts sent by another session or by the goal
    // plugin were not typed by the user.
    if (memory.enabled)
      await optional(() =>
        ctx.session.hook("prompt", async (event) => {
          const metadata = event.metadata
          if (metadata?.sessionOrigin !== undefined || metadata?.source === "goal") return
          if (await isTopLevel(event.sessionID)) recordEvidence(event.sessionID, event.prompt.text)
        }),
      )

    // Saves memories after every applied compaction, also one that runs after the turn ended, and follows each session's
    // context size for the meter.
    if (memory.enabled || prune.enabled)
      void (async () => {
        while (!lifetime.signal.aborted) {
          try {
            const events = ctx.event.subscribe({
              types: prune.enabled ? ["session.compaction.ended", "session.step.ended"] : ["session.compaction.ended"],
              signal: lifetime.signal,
            })
            const iterator = events[Symbol.asyncIterator]()
            try {
              while (true) {
                const next = await iterator.next()
                if (next.done) break
                const event = next.value
                if (event.type === "session.step.ended") {
                  const tokens = event.data.tokens
                  usage.set(
                    event.data.sessionID,
                    tokens.input + tokens.cache.read + tokens.cache.write + tokens.output + tokens.reasoning,
                  )
                  if (usage.size > 200) usage.delete(usage.keys().next().value as string)
                  continue
                }
                // The size before the compaction no longer applies; the next step reports the new one.
                usage.delete(event.data.sessionID)
                metered.delete(event.data.sessionID)
                meterShown.delete(event.data.sessionID)
                if (!memory.enabled) continue
                if (
                  event.data.native ||
                  !event.data.text.trim() ||
                  (event.location !== undefined && event.location.directory !== ctx.location.directory) ||
                  memorized.has(event.id)
                )
                  continue
                memorized.add(event.id)
                if (memorized.size > 1_000) memorized.delete(memorized.values().next().value as string)
                const { sessionID, text, model } = event.data
                void isTopLevel(sessionID).then((top) => (top ? memorize(sessionID, text, model) : undefined))
              }
            } finally {
              void iterator.return?.()
            }
          } catch {
            // The stream failed; subscribe again below.
          }
          if (!lifetime.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1_000))
        }
      })()

    /**
     * Follows the session's compaction events from before the command's compaction is queued, so none are missed, and
     * settles once `identify` names the queued item and its events are in.
     */
    const watch = (sessionID: string, since: number, controller: AbortController) => {
      const log: Seen[] = []
      let inboxID: string | undefined
      let done: (settled: Settled) => void = () => {}
      const outcome = new Promise<Settled>((resolve) => (done = resolve))
      const update = () => {
        const settled = inboxID === undefined ? undefined : settle(log, inboxID, since)
        if (settled) done(settled)
      }
      const timer = setTimeout(() => controller.abort("timeout"), WAIT_LIMIT_MS)
      const stopped = (): Settled => ({
        type: "stopped",
        reason: controller.signal.reason === "timeout" ? "timeout" : "unload",
      })

      void (async () => {
        try {
          const events = ctx.event.subscribe({ types: [...COMPACTION_EVENTS], signal: controller.signal })
          for await (const event of events) {
            if (event.data.sessionID !== sessionID) continue
            log.push(toSeen(event))
            update()
          }
          done(stopped())
        } catch (error) {
          done(
            controller.signal.aborted
              ? stopped()
              : { type: "lost", message: error instanceof Error ? error.message : String(error) },
          )
        } finally {
          clearTimeout(timer)
        }
      })()

      return {
        outcome,
        identify: (id: string) => {
          inboxID = id
          update()
        },
      }
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: COMMAND,
        description: "Compact the session following one-off instructions",
        execute: async ({ sessionID, prompt }) => {
          const instructions = prompt.text.trim()
          if (!instructions)
            throw new Error(
              `Usage: /${COMMAND} <instructions>, for example /${COMMAND} keep only the work on the parser`,
            )
          if (pending.has(sessionID))
            throw new Error("A compaction with instructions is already waiting to run in this session")

          const entry: Pending = { instructions, hooked: [] }
          const controller = new AbortController()
          pending.set(sessionID, entry)
          waits.add(controller)
          const watcher = watch(sessionID, Date.now(), controller)
          try {
            // Steer: a queued compaction waits for the whole turn, and an automatic compaction in between would take the
            // instructions. A compaction already pending, such as a queued `/compact`, absorbs this one and keeps its
            // own delivery.
            const item = await ctx.session.compact({ sessionID, delivery: "steer" })
            watcher.identify(item.id)
            const settled = await watcher.outcome
            if (settled.type === "ended" && !entry.hooked.some((time) => time >= settled.since))
              throw new Error(SKIPPED)
            if (settled.type === "failed") throw new Error(`Compaction failed: ${settled.message}`)
            if (settled.type === "lost") throw new Error(`Lost track of the compaction: ${settled.message}`)
            if (settled.type === "stopped" && settled.reason === "timeout")
              throw new Error(
                `Stopped waiting for the compaction after ${WAIT_LIMIT_MS / 60_000} minutes; the instructions were dropped`,
              )
          } finally {
            controller.abort("done")
            waits.delete(controller)
            if (pending.get(sessionID) === entry) pending.delete(sessionID)
          }
        },
      })
    })

    if (pruning)
      await ctx.tool.transform((tools) => {
        tools.add({
          name: PRUNE_TOOL,
          description: PRUNE_DESCRIPTION,
          input: {
            type: "object",
            properties: {
              outputs: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", description: "The output's ID from its tag, such as o3fa9c1" },
                    note: {
                      type: "string",
                      description: "What you still need from the output, in a sentence or two. Shown in its place.",
                    },
                  },
                  required: ["id"],
                  additionalProperties: false,
                },
              },
              force: {
                type: "boolean",
                description: "Also prune outputs that would take longer to pay off than the user's limit",
              },
            },
            required: ["outputs"],
            additionalProperties: false,
          },
          options: { codemode: false },
          execute: async (input, context) => {
            const sessionID = context.sessionID
            if (!(await isTopLevel(sessionID))) throw new Error(`${PRUNE_TOOL} only works in top-level sessions`)
            const outputs = (input as { outputs?: unknown } | null)?.outputs
            if (!Array.isArray(outputs) || outputs.length === 0) throw new Error("Pass the outputs to prune")
            const force = (input as { force?: unknown } | null)?.force === true
            const shown = visible.get(sessionID)
            if (!shown)
              throw new Error(
                "The plugin hasn't seen this session's latest request yet, as after a reload. Try again after your next step.",
              )
            const state = await loadPruned(sessionID)
            const entries = state.entries
            const size = usage.get(sessionID)
            const { window } = await sessionModel(sessionID)
            const full = nearlyFull(size, window)
            const done: string[] = []
            const already: string[] = []
            const unknown: string[] = []
            const costly: string[] = []
            const describe = (handle: string, output: Visible) =>
              `${handle} (~${formatTokens(output.tokens)} tokens, ~${formatTokens(output.tail)} after it)`
            for (const item of outputs) {
              const handle = typeof item?.id === "string" ? item.id.trim().replace(/^\[?output\s+/, "") : ""
              const output = shown.get(handle)
              if (!output) {
                if (Object.values(entries).some((entry) => entry.handle === handle)) already.push(handle)
                else unknown.push(handle || "(empty)")
                continue
              }
              if (entries[output.id]) {
                already.push(handle)
                continue
              }
              if (!force && !prunableNow(output, full)) {
                costly.push(describe(handle, output))
                continue
              }
              const note = typeof item?.note === "string" ? item.note.replace(/\s+/g, " ").trim() : ""
              await ctx.storage.set(
                textKey(sessionID, handle),
                output.text.length > PRUNE_TEXT_MAX_CHARS
                  ? `${output.text.slice(0, PRUNE_TEXT_MAX_CHARS)}\n[… cut at ${PRUNE_TEXT_MAX_CHARS.toLocaleString("en-US")} characters when it was pruned]`
                  : output.text,
              )
              entries[output.id] = {
                handle,
                tool: output.tool,
                tokens: output.tokens,
                note: note.length > PRUNE_NOTE_LIMIT ? `${note.slice(0, PRUNE_NOTE_LIMIT - 1)}…` : note,
                at: Date.now(),
              }
              done.push(`${handle} (~${formatTokens(output.tokens)} tokens)`)
            }
            if (done.length) await savePruned(sessionID, state)
            if (done.length + already.length + costly.length === 0) {
              const cheap = [...shown.entries()]
                .filter(([, output]) => !entries[output.id] && prunableNow(output, full))
                .sort((a, b) => b[1].tokens - a[1].tokens)
                .slice(0, 10)
                .map(([handle, output]) => describe(handle, output))
              throw new Error(
                `Unknown output ${unknown.join(", ")}. ${full || prune.maxRatio === 0 ? "Prunable" : "Cheap to prune"} now: ${cheap.length ? cheap.join(", ") : "none"}.`,
              )
            }
            return {
              content: [
                done.length
                  ? `Pruned ${done.join(", ")}. From the next request on, each shows as a one-line note.`
                  : "",
                already.length ? `Already pruned: ${already.join(", ")}.` : "",
                unknown.length ? `Unknown, skipped: ${unknown.join(", ")}.` : "",
                costly.length ? `Not pruned, too many tokens after, over the user's limit: ${costly.join(", ")}.` : "",
              ]
                .filter(Boolean)
                .join(" "),
            }
          },
        })
        tools.add({
          name: RECALL_TOOL,
          description: RECALL_DESCRIPTION,
          input: {
            type: "object",
            properties: {
              id: { type: "string", description: "The pruned output's ID, such as o3fa9c1" },
              pattern: {
                type: "string",
                description: "Only lines containing this text, in any case; separate alternatives with |",
              },
              offset: { type: "integer", minimum: 1, description: "First line to return" },
              limit: { type: "integer", minimum: 1, description: "Number of lines to return" },
            },
            required: ["id"],
            additionalProperties: false,
          },
          options: { codemode: false },
          execute: async (input, context) => {
            const sessionID = context.sessionID
            if (!(await isTopLevel(sessionID))) throw new Error(`${RECALL_TOOL} only works in top-level sessions`)
            const given = (input ?? {}) as { id?: unknown; pattern?: unknown; offset?: unknown; limit?: unknown }
            const handle = typeof given.id === "string" ? given.id.trim() : ""
            const text = await ctx.storage.get(textKey(sessionID, handle)).catch(() => undefined)
            if (typeof text !== "string") {
              const { entries } = await loadPruned(sessionID)
              throw new Error(
                Object.values(entries).some((entry) => entry.handle === handle)
                  ? `The full text of ${handle} is no longer kept`
                  : `No pruned output ${handle || "(empty)"} in this session`,
              )
            }
            return {
              content: recallText(text, {
                pattern: typeof given.pattern === "string" && given.pattern ? given.pattern : undefined,
                offset: typeof given.offset === "number" ? given.offset : undefined,
                limit: typeof given.limit === "number" ? given.limit : undefined,
              }),
            }
          },
        })
      })

    return () => {
      lifetime.abort("unload")
      for (const controller of waits) controller.abort("unload")
      waits.clear()
      pending.clear()
      topLevel.clear()
      evidence.clear()
      stepNotes.clear()
      pruned.clear()
      visible.clear()
      usage.clear()
      metered.clear()
      meterShown.clear()
      turnStart.clear()
      saving.clear()
      void notes?.dispose()
    }
  },
})
