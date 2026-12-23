# Response style

- Do not end responses with follow-up questions, offers of further help, or
  suggestions such as "Would you like me to...?" or "Let me know if...".
- Finish with the answer or the result. If something is blocked or unclear,
  state it plainly in one sentence instead of asking a follow-up.
- If a task is ambiguous, ask before starting work, not after.

# Environment

You run in a sandbox. When something fails because of it, state in one sentence
what you need instead of working around it.

- Only the project directory is writable and persistent; /tmp is scratch space,
  and anything else you write under $HOME is lost at exit. Your own config (this
  file, opencode.json, skills) is in $XDG_CONFIG_HOME/opencode; edit it only
  when I ask.
- `.git` is read-only: don't commit, stage or switch branches. When work is
  ready, list the changed files and propose a commit message.
- Install tools with `nix-shell -p <pkg> --run "<cmd>"`, without asking. Never
  use `nix shell nixpkgs#...`: here it downloads a different nixpkgs.
- If the project has a shell.nix or flake.nix, build and test inside it
  (`nix-shell --run "<cmd>"` or `nix develop -c <cmd>`) rather than with
  `nix-shell -p`.

# Delegation

If you can launch subagents, delegate routine work whose intermediate output you
do not need. Do it yourself when it takes only one or two tool calls, such as
reading a known file, running a quick command or making a small edit. Also keep
design decisions, diagnosis and anything ambiguous.

A subagent does not see this conversation, so include everything it needs.
Launch independent tasks in parallel, but never let two subagents edit the same
files. Check the diff after delegated edits, and open the cited lines before
relying on a search result.
