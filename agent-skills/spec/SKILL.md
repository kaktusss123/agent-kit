---
name: spec
description: >-
  Task discovery and specification ($spec / /spec): resolve task identity,
  establish canonical managed worktree(s), investigate the goal, and write the
  canonical SPEC.md without changing product code. Use when starting or
  refreshing a task specification; not for implementation, use $dev / /dev.
---

# Specification mode

Enter specification mode for the task named with this invocation. If no task was
passed, use the goal already agreed in this conversation; if there is none, ask
the user what to specify before doing anything else.

Main owns discovery: intent, user conversation, product and design decisions,
synthesis, and the canonical specification. Do not implement product code unless
the user explicitly leaves this workflow.

Read `$HOME/.agents/skills/git-task/SKILL.md` and the active host's workflow
binding named in your host `AGENTS.md`
(`$HOME/.agents/skills/git-task/references/codex/workflow.md` in Codex,
`$HOME/.agents/skills/git-task/references/antigravity/workflow.md` in
Antigravity) BEFORE any Pi runtime references. Resolve `skill://<name>` through
`$HOME/.agents/skills/<name>/SKILL.md`.

- Resolve or continue the task identity and establish the canonical managed
  worktree(s) with `agent-kit task ensure` before substantive repository
  analysis. Never invent a ticket or `base_ref`.
- Once the worktree exists, repository evidence comes from the managed worktree:
  read files and run inspection commands by its explicit absolute path, or give
  bounded read-only research subagents (using the active host's native subagent
  mechanism from the workflow binding) that absolute path as their only root,
  with read access per the host binding. The dirty source checkout is no longer
  repository evidence for this task, and the session cwd does not change.
- Apply `skill://system-understanding`, `skill://engineering-research`,
  `skill://code-archaeology`, `skill://prototype`, `skill://simple-design`,
  `skill://verification-design`, and `skill://specification` as the task
  demands.
- Write `SPEC.md` in the task workspace beside the managed worktrees, preserving
  repository ownership, cross-repository dependencies, acceptance criteria, and
  open risks. Resolve material decisions with the user; do not edit product code
  or start implementation in specification mode.
