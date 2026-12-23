import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui/context"
import type { AgentInfo, ModelInfo } from "@opencode/client"
import { createSignal } from "solid-js"

const INHERIT = "inherit"

const describe = (agent: AgentInfo) => {
  if (!agent.model) return "inherits the main session's model"
  const { providerID, id, variant } = agent.model
  return `${providerID}/${id}${variant ? `#${variant}` : ""}`
}

// Without a location, the server answers for the user's home directory, so
// subagents defined only in the current project are left out. That is intended:
// writing them to the global config would create them in every other project.
const loadSubagents = async (context: Context) => {
  const { data } = await context.client.agent.list()
  return data.filter((agent) => agent.mode !== "primary" && !agent.hidden)
}

// Returns "provider/model[#variant]", INHERIT, or undefined when cancelled.
const pickModel = async (context: Context, agent: AgentInfo) => {
  const location = context.location ?? context.data.location.default()
  await context.data.location.model.sync(location)
  const models = [...(context.data.location.model.list(location) ?? [])].sort(
    (a, b) => a.providerID.localeCompare(b.providerID) || a.name.localeCompare(b.name),
  )

  const model = await context.ui.dialog.select<ModelInfo | typeof INHERIT>({
    title: `Model for ${agent.id} (now: ${describe(agent)})`,
    placeholder: "Filter models",
    options: [
      { title: "Inherit the main session's model", value: INHERIT },
      ...models.map((m) => ({ title: m.name, value: m, description: m.id, category: m.providerID })),
    ],
  })
  if (model === undefined || model === INHERIT) return model

  const ref = `${model.providerID}/${model.id}`
  if (model.variants.length === 0) return ref

  const variant = await context.ui.dialog.select<string>({
    title: `Effort for ${model.name}`,
    options: [
      { title: "Default", value: "" },
      ...model.variants.map((v) => ({ title: v.id, value: v.id })),
    ],
  })
  if (variant === undefined) return undefined
  return variant ? `${ref}#${variant}` : ref
}

// The server answers the update shortly before it has rebuilt the agent list,
// so poll for up to two seconds until the subagent reports the chosen model.
const waitForModel = async (context: Context, agentID: string, choice: string) => {
  for (let attempt = 0; ; attempt++) {
    const agent = (await loadSubagents(context)).find((item) => item.id === agentID)
    const applied = (agent?.model ? describe(agent) : INHERIT) === choice
    if (applied || attempt === 20) return { agent, applied }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const changeModel = async (context: Context, agentID: string) => {
  try {
    const agent = (await loadSubagents(context)).find((item) => item.id === agentID)
    if (!agent) throw new Error(`Subagent ${agentID} no longer exists`)

    const choice = await pickModel(context, agent)
    if (choice === undefined) return

    await context.client.experimental.config.update({
      agents: { [agentID]: { model: choice === INHERIT ? null : choice } },
    })

    // A model line in the agent's Markdown file overrides the config file, so
    // read the agent back instead of assuming that the change took effect.
    const { agent: updated, applied } = await waitForModel(context, agentID, choice)
    if (!applied) {
      await context.ui.dialog.alert({
        title: "Model not changed",
        message: `${agentID} still uses: ${updated ? describe(updated) : "unknown"}. Its Markdown file probably has its own model line, which overrides the config file. Remove that line.`,
      })
      return
    }
    context.ui.toast.show({ message: `${agentID}: ${updated ? describe(updated) : choice}`, variant: "success" })
  } catch (error) {
    context.ui.toast.show({ message: `submodel: ${error instanceof Error ? error.message : String(error)}`, variant: "error" })
  }
}

const listSubagents = async (context: Context) => {
  try {
    const agents = await loadSubagents(context)
    const agentID = await context.ui.dialog.select<string>({
      title: "Subagent models",
      placeholder: "Filter subagents",
      options: agents.map((agent) => ({ title: agent.id, value: agent.id, description: describe(agent) })),
    })
    if (agentID) await changeModel(context, agentID)
  } catch (error) {
    context.ui.toast.show({ message: `submodel: ${error instanceof Error ? error.message : String(error)}`, variant: "error" })
  }
}

export default Plugin.define({
  id: "submodel",
  setup(context) {
    const [agents, setAgents] = createSignal<AgentInfo[]>([])
    let latest = 0
    const refresh = () => {
      const request = ++latest
      void loadSubagents(context)
        // Ignore an answer that arrives after a newer request was sent.
        .then((list) => request === latest && setAgents(list))
        .catch(() => {})
    }
    const stop = context.data.on("agent.updated", refresh)
    // Just after a cold start, the server answers with an empty or partial list,
    // so ask again a few times instead of relying on the update event alone.
    const timers = [0, 1000, 3000, 8000].map((delay) => setTimeout(refresh, delay))

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "submodel.list",
          title: "Set subagent models",
          group: "Agent",
          palette: true,
          slash: { name: "submodel" },
          run: () => listSubagents(context),
        },
        ...agents().map((agent) => ({
          id: `submodel.set.${agent.id}`,
          title: `Set model for ${agent.id}`,
          description: `Now: ${describe(agent)}`,
          group: "Agent",
          slash: { name: `submodel:${agent.id}` },
          run: () => changeModel(context, agent.id),
        })),
      ],
    }))

    return () => {
      stop()
      timers.forEach(clearTimeout)
    }
  },
})
