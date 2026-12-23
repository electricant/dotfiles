# submodel

An OpenCode V2 terminal plugin that sets the model of each subagent from inside
OpenCode. It writes the choice to your global OpenCode config, and OpenCode
applies it without a restart.

## Install

Save `tui.ts` as:

```text
~/.config/opencode/plugins/submodel/tui.ts
```

Start OpenCode. The plugin needs no config entry and no dependencies.

To uninstall, delete the `submodel` directory. Models you have already set stay
in your config.

## Usage

| Command | Effect |
|---|---|
| `/submodel` | Lists the global subagents with their current models. Select one to change it. |
| `/submodel:<agent name>` | Opens the model picker for that subagent, for example `/submodel:explore`. |

After you choose a model, a second picker asks for the effort level if the model
has any. To remove the setting, choose "Inherit the main session's model".

`/submodel` is also in the command palette as "Set subagent models".

## Which subagents are listed

- The built-in subagents `general` and `explore`.
- Subagents in the global config, either as a Markdown file in
  `~/.config/opencode/agents/` or as an entry under `agents` in
  `opencode.jsonc`.

Subagents that you add or remove while OpenCode is running appear or disappear
within a couple of seconds.

A subagent is not listed when:

- **It has no `mode: subagent` line.** OpenCode treats a new agent without a
  mode as a primary agent.
- **It is hidden.**
- **It is defined only in a project.** Writing it to the global config would
  create a stray agent with that name in every other project.

A minimal global subagent, saved as `~/.config/opencode/agents/reviewer.md`:

```md
---
mode: subagent
description: Reviews changes for correctness and regressions
---
Review the current changes and list the findings by severity.
```

## What it writes

Choosing a model for `explore` adds this to the global config file:

```jsonc
{
  "agents": {
    "explore": { "model": "provider/model#variant" }
  }
}
```

The `#variant` part is the effort level and is present only if you chose one.
Comments and other settings in the file are kept, although OpenCode may reformat
the `agents` block.

## Limitations

- **A `model` line in a subagent's Markdown file overrides the config file.** The
  plugin shows "Model not changed" when this happens. The unused setting stays in
  the config and takes effect if you later delete the Markdown line.
- **A model set in a project's config should override the global one in that
  project.** The plugin shows the global value and does not warn about the
  difference.
- **Subagent sessions that already exist keep their model.** The change applies
  to new sessions.
- **The plugin uses an experimental OpenCode endpoint**
  (`PATCH /api/experimental/config`), so an OpenCode update could break it.

## Troubleshooting

**Only `/submodel` appears, without the per-agent commands.** Restart OpenCode.
The plugin loads the list at startup and afterwards only when an agent changes.

**"Model not changed" appears.** Remove the `model` line from the subagent's
Markdown file. If there is none, check the OpenCode config for errors.

## Compatibility

Tested with OpenCode 2.6.7 on Linux. OpenCode V1 is not supported.

The tests covered listing subagents, setting and clearing models and effort
levels, the Markdown override warning, and adding and removing subagents in a
running session. They did not cover running a subagent task on a newly selected
model.
