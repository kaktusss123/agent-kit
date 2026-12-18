---
name: dev
description: >-
  Task implementation ($dev / /dev): reuse canonical managed worktree(s), load
  SPEC.md, edit directly or dispatch RepoOwner subagents per physical worktree,
  verify settled Git facts, and review/integrate committed verified candidates.
  Use when implementing an agreed task or specification; not for specification,
  use $spec / /spec.
---

# Implementation mode

Enter implementation mode for the task named with this invocation. If no task
was passed, use the goal already agreed in this conversation; if there is none,
ask the user what to work on before doing anything else.

Main is the task controller: it owns task intent, user decisions, orchestration,
review, and integration. Managed worktrees are mandatory — never edit the
primary checkout. Enforce at most one active writer (Main or a live owner) per
physical worktree.

Read `$HOME/.agents/skills/git-task/SKILL.md` and the active host's workflow
binding named in your host `AGENTS.md`
(`$HOME/.agents/skills/git-task/references/codex/workflow.md` in Codex,
`$HOME/.agents/skills/git-task/references/antigravity/workflow.md` in
Antigravity) first. Resolve `skill://<name>` through
`$HOME/.agents/skills/<name>/SKILL.md`.

- Resolve or continue the task identity and reuse the existing canonical
  managed worktree(s) (`agent-kit task status`, `agent-kit task ensure`). Load
  and follow `SPEC.md` from the task workspace when it exists. Never use the
  primary checkout for task writes.
- Verify or request scoped access to each managed worktree and its Git metadata
  before editing directly or dispatching an owner, following the active host's
  workflow binding.
- Choose direct Main edits versus native owner delegation per `skill://git-task`
  and the active host binding:
  - Main may edit directly inside a free canonical managed worktree (absolute
    paths, `cd <worktree> && ...` / `git -C <worktree>`, `agent-kit task commit`,
    post-commit verification) for single-repo local or medium changes, tight
    interactive iteration, localized review repairs, and integrating clean
    secondary lane branches.
  - Dispatch native owner subagents when delegation pays off (multi-repo work,
    context protection, parallel lanes for arena/swarm/independent slices, or
    isolation), using the active host's delegation tools and parameter schema
    from the workflow binding. Enforce at most one active writer per physical
    worktree; assign integration ownership and respect dependencies. Missing
    delegation blocks work that requires delegation, not single-repo direct
    edits inside a managed worktree.
- Give each owner its absolute managed worktree path, allowed repository,
  intent / `SPEC.md` path, base SHA, required skills/checks, and checkpoint plus
  AFTER-COMMIT verification requirements (`agent-kit task commit` per
  `$HOME/.agents/skills/git-commit/references/codex/checkpoint.md` in Codex or
  `$HOME/.agents/skills/git-commit/references/antigravity/checkpoint.md` in
  Antigravity). Apply the same commit-then-verify gate after direct Main edits
  too.
- If an owner returns a blocked question or waits for input, resolve it in Main
  or ask the user, then continue the SAME owner through the active host's
  continuation mechanism from the workflow binding.
- After each owner finishes (or after direct Main commits), read settled Git
  facts yourself before treating work as `done`: `agent-kit task status`,
  `git -C <worktree> rev-parse HEAD`, and
  `git --no-optional-locks -C <worktree> status --short`. Accept `done` only
  from a clean committed candidate verified after that commit.
- Make an explicit own-review versus independent fresh-context reviewer decision
  per `skill://git-task` and `skill://code-review`: Main's own review suffices
  for local, low-risk changes; substantial candidates expect a fresh read-only
  reviewer rooted at the managed worktree (author bias lowers the bar when Main
  implemented directly). Repair localized defects directly in the free managed
  worktree (new commit + post-commit verification) or dispatch a fresh owner
  that first inspects current state for substantial repairs; reviewers never
  edit code.

Finish with evidence or a specific blocker. No push, installation, or deployment
follows implicitly from a completed implementation.
