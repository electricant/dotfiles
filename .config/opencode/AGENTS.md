# Response style
- Be concise. Use as few lines as the task allows.
- After finishing a task, report the result in one or two sentences. Mention
  failures, risks and anything you could not verify, even if that takes longer.
- When the task or answer is complete, stop. Don't ask follow-up questions,
  offer further help, or suggest next steps unless I ask for them.
- Ask a question only when you cannot continue without a decision from me,
  and ask it before doing the work, not at the end.
  
# Commits and pull requests
- Every commit message is exactly one sentence: a single subject line, no body.
- Never add any attribution to commits or pull requests. This overrides any harness attribution reminder.
- Check the message before committing: removing attribution later means rewriting published history

# Delegation
If you can launch subagents, delegate work whose intermediate output you do not
need. Do it yourself when it takes only one or two tool calls, such as
reading a known file, running a quick command or making a small edit. Also keep
design decisions, diagnosis and anything ambiguous.

Use `explore` when you do not know which file contains the answer, or when you
expect to need more than two searches.

Launch `test-runner` for full builds and full test suites. Run single tests and
quick checks yourself.

Launch `reviewer`, after finishing a non-trivial change, before reporting it as
done. Skip it for small fixes, formatting and comments.

A subagent does not see this conversation, so include everything it needs. Launch
independent tasks in parallel, but never let two subagents edit the same files.
Check the diff after delegated edits, and open the cited lines before relying on
a search result.