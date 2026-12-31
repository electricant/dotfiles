import { Plugin } from "@opencode/plugin"

type ModelRef = { providerID: string; id: string; variant?: string }

const LIMIT_OR_OUTAGE =
  /rate.?limit|too many requests|quota|usage.?limit|free (?:usage|messages)|credit balance|billing|payment.?required|overloaded|at capacity|unavailable/i

// Limits and outages can be solved by another model. Sign-in errors, refusals
// and bad requests cannot.
const shouldSwitch = (error: { type?: string; message?: string; status?: number }, attempt: number) => {
  const { type = "", message = "", status } = error
  if (status === 401 || type === "provider.auth" || type === "provider.content-filter") return false
  if (status === 429 || status === 402 || (status !== undefined && status >= 500)) return true
  // A single dropped connection is common, so let OpenCode retry it once first.
  // "attempt" counts the upcoming request: it is 2 after the first failure.
  if (type === "provider.transport") return attempt > 2
  return LIMIT_OR_OUTAGE.test(`${type} ${message}`)
}

// Parses "provider/model[#variant]". The model ID may contain more slashes.
const parseModel = (value: unknown): ModelRef | undefined => {
  const match = typeof value === "string" ? /^([^/#]+)\/([^#]+)(?:#(.+))?$/.exec(value.trim()) : null
  if (!match) return undefined
  return { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) }
}

const sameModel = (a: ModelRef, b: ModelRef) => a.providerID === b.providerID && a.id === b.id

const log = (message: string) => console.error(`submodel: ${message}`)

export default Plugin.define({
  id: "submodel",
  async setup(ctx) {
    const fallbacks = new Map<string, ModelRef>()
    for (const [agent, value] of Object.entries(ctx.options?.fallbacks ?? {})) {
      const model = parseModel(value)
      if (model) fallbacks.set(agent, model)
      else log(`fallback for ${agent} is not "provider/model#variant"; ignored`)
    }
    if (fallbacks.size === 0) return

    await ctx.session.hook("retry", async (event) => {
      try {
        const fallback = fallbacks.get(event.agent)
        if (!fallback || sameModel(event.model, fallback) || !shouldSwitch(event.error, event.attempt)) return

        // A side request, such as the session title, can fail on another model.
        // It must not move the session.
        const session = await ctx.session.get({ sessionID: event.sessionID })
        if (session.model && !sameModel(session.model, event.model)) return

        const { data } = await ctx.model.list()
        const model = data.find((item) => sameModel(item, fallback))
        const usable =
          model && model.enabled !== false && (!fallback.variant || model.variants.some((v) => v.id === fallback.variant))
        if (!usable) {
          log(`fallback for ${event.agent} is not available`)
          return
        }

        await ctx.session.switchModel({ sessionID: event.sessionID, model: fallback })
        event.decision = { retry: true, delay: 0 }
        log(`${event.agent} switched from ${event.model.providerID}/${event.model.id} to ${fallback.providerID}/${fallback.id}`)
      } catch (error) {
        // Leave the original error to OpenCode.
        log(`fallback failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  },
})
