/**
 * Shows the server part's auto memory notes as toasts the moment they happen: memories saved after a compaction, and
 * updates that failed. The server sends them as plugin RPC events, which create nothing in the session.
 */
import { Plugin } from "@opencode/plugin/tui"

/** The id and event name must match NOTES_RPC in server.ts; the schema is documentation for this side. */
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

const TOAST_TEXT_LIMIT = 400
const VARIANTS = ["info", "success", "warning", "error"] as const

/** Wait before subscribing again after the event stream ended or failed. */
const RESUBSCRIBE_MS = 2_000

export default Plugin.define({
  id: "extended-compact",
  setup(context) {
    const controller = new AbortController()

    // The stream ends when the server restarts or the connection drops, so subscribe again in a loop. `context.client`
    // is read anew each time: the host replaces it after reconnecting.
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          const events = context.client.rpc(NOTES_RPC).events.subscribe("note", { signal: controller.signal })
          for await (const event of events) {
            // JSON Schema events are untyped; the server validated them against the schema above.
            const data = event.data as { sessionID: string; title: string; message: string; variant: string }
            const variant = VARIANTS.find((item) => item === data.variant) ?? "info"
            context.ui.toast.show({
              title: data.title,
              message:
                data.message.length > TOAST_TEXT_LIMIT
                  ? `${data.message.slice(0, TOAST_TEXT_LIMIT - 1)}…`
                  : data.message,
              variant,
              sessionID: data.sessionID,
            })
          }
        } catch {
          // Reconnecting or unloading; the loop decides.
        }
        if (!controller.signal.aborted) await new Promise((resolve) => setTimeout(resolve, RESUBSCRIBE_MS))
      }
    })()

    return () => controller.abort()
  },
})
