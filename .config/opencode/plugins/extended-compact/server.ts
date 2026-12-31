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
 */
import { Plugin } from "@opencode/plugin"
import { chmod, mkdir, readFile, realpath, rename, rm, rmdir, stat, utimes, writeFile } from "node:fs/promises"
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

export default Plugin.define({
  id: "extended-compact",
  async setup(ctx) {
    const memory = readMemorySettings(ctx.options ?? {})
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

    // --- Auto memory ---

    /**
     * Whether a session's memories count: top-level sessions only. Subagent sessions are task-scoped and their "user" is
     * the parent agent; home_memory's maintenance sessions are prompted with other sessions' transcripts.
     */
    const topLevel = new Map<string, boolean>()
    const isTopLevel = async (sessionID: string) => {
      const known = topLevel.get(sessionID)
      if (known !== undefined) return known
      const session = await ctx.session.get({ sessionID }).catch(() => undefined)
      if (!session) return false
      const eligible = session.parentID === undefined && session.metadata?.homeMemoryMaintenance !== true
      topLevel.set(sessionID, eligible)
      return eligible
    }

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

    // Records queued memory notes in the session before its next model step, without a step of their own.
    if (memory.enabled)
      await optional(() =>
        ctx.session.hook("experimental.step", (event) => {
          const queued = stepNotes.get(event.sessionID)
          if (!queued) return
          stepNotes.delete(event.sessionID)
          event.messages.push(...queued)
        }),
      )

    // Every summary request of a session with pending instructions gets them, background ones included: a background
    // summary started after the request may be the one the compaction swaps in. With auto memory on, top-level
    // sessions' summaries are also asked to keep durable facts about the user.
    await ctx.session.hook("compaction", async (event) => {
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

    // Saves memories after every applied compaction, also one that runs after the turn ended.
    if (memory.enabled)
      void (async () => {
        while (!lifetime.signal.aborted) {
          try {
            const events = ctx.event.subscribe({ types: ["session.compaction.ended"], signal: lifetime.signal })
            const iterator = events[Symbol.asyncIterator]()
            try {
              while (true) {
                const next = await iterator.next()
                if (next.done) break
                const event = next.value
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

    return () => {
      lifetime.abort("unload")
      for (const controller of waits) controller.abort("unload")
      waits.clear()
      pending.clear()
      topLevel.clear()
      evidence.clear()
      stepNotes.clear()
      void notes?.dispose()
    }
  },
})
