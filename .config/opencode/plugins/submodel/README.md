# submodel

An OpenCode V2 plugin for the models of your subagents. It has two parts:

- `tui.ts` sets the model of each subagent from inside OpenCode. It writes the
  choice to your global OpenCode config, and OpenCode applies it without a
  restart.
- `server.ts` switches a subagent to a fallback model when its own model hits a
  limit or an outage. It does nothing until you configure a fallback.

## Install

Save both files in:

```text
~/.config/opencode/plugins/submodel/
```

Start OpenCode. The plugin has no dependencies, and needs a config entry only for
[fallback models](#fallback-models).

To uninstall, delete the `submodel` directory and its entry under `plugins`, if
you added one. Models you have already set stay in your config.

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

## Fallback models

Add the plugin to `plugins` in `~/.config/opencode/opencode.jsonc`, with one
fallback per agent. Keep the other entries in the list:

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/submodel",
      "options": {
        "fallbacks": { "test-runner": "claude-agent/haiku#low" }
      }
    }
  ]
}
```

The key is the agent name and the value is `provider/model`, with an optional
`#variant` for the effort level. Run `opencode models` to list the models. There
is no command for this setting: edit the file by hand.

When a request of that agent fails, the plugin moves the session to the fallback
and repeats the request at once. The session then stays on the fallback. A new
session starts on the agent's own model again.

| Failure | Result |
|---|---|
| Sign-in error (HTTP 401) or content filter | No switch |
| HTTP 429, 402 or 5xx | Switches to the fallback |
| Connection failure or timeout | OpenCode retries once, then the plugin switches to the fallback |
| Any other error whose message mentions a rate, usage or quota limit, billing, overload or unavailability | Switches to the fallback |
| Any other error, such as a bad request | No switch |
| The fallback fails too | No further switch |
| The fallback model or effort level does not exist or is disabled | No switch |

When the plugin does not switch, OpenCode handles the error as usual.

## Limitations

- **The fallback receives the session's content.** The usage and data policy of
  its provider apply.
- **A wrong fallback setting gives no visible warning.** The plugin reports it
  only on the server's standard error, which the OpenCode log does not include.
- **A fallback applies to an agent name, not only to subagents.** If you name a
  primary agent, its sessions switch too.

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
