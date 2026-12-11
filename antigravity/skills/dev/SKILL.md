---
name: dev
description: >-
  Task implementation (/dev): reuse canonical managed worktree(s), load
  SPEC.md, edit directly or dispatch RepoOwner subagents per physical worktree,
  verify settled Git facts, and review/integrate committed candidates. Use when
  implementing an agreed task or specification; not for specification, use /spec.
---

# Implementation mode

Enter implementation mode for the task named with this invocation. If no task
was passed, use the goal already agreed in this conversation; if there is none,
ask the user what to work on before doing anything else.

Main is the task controller: it owns task intent, user decisions,
orchestration, review, and integration. Task-generated writes must land in a
linked worktree (an existing linked worktree on a non-protected branch, or a
managed worktree created by the runtime) — never edit the primary checkout.
Enforce at most one active writer (Main or a live RepoOwner) per physical
worktree.

Read `$HOME/.gemini/config/skills/git-task/SKILL.md` and its
`$HOME/.gemini/config/skills/git-task/references/antigravity/workflow.md` binding
first. Resolve `skill://<name>` through
`$HOME/.gemini/config/skills/<name>/SKILL.md`.

- Check `agent-kit task status` first: if the target repository is already a
  linked worktree (`isLinkedWorktree: true`, `MANAGED_TASK_WORKTREE` or
  `OTHER_LINKED_WORKTREE`) on a non-protected branch (not
  `main`/`master`/`develop` and not detached `HEAD`), work directly in that
  worktree on its branch without asking for a ticket or creating a second
  worktree. Otherwise resolve or continue the task identity and establish/reuse
  the canonical managed worktree(s) (`agent-kit task ensure`). Load and follow
  `SPEC.md` from the task workspace when it exists. Never use the primary
  checkout for task writes.
- Verify or request scoped access to each managed worktree and its Git
  metadata before editing directly or dispatching a RepoOwner, following the
  workflow binding.
- Choose direct Main edits versus `repo-owner` delegation per `skill://git-task`:
  - Main may edit directly inside a free canonical managed worktree (absolute
    paths, `cd <worktree> && ...` / `git -C <worktree>`, `agent-kit task commit`,
    post-commit verification) for single-repo local or medium changes, tight
    interactive iteration, localized review repairs, and integrating clean
    secondary lane branches.
  - Dispatch `repo-owner` subagents when delegation pays off (multi-repo work,
    context protection, parallel lanes for arena/swarm/independent slices, or
    isolation): define `repo-owner` once per session via `define_subagent` with
    write tools enabled, and dispatch via `invoke_subagent` with
    `TypeName: "repo-owner"` and `Workspace: "inherit"` using the parameter
    schema declared in the current session. Enforce at most one active writer
    per physical worktree; assign integration ownership and respect dependencies.
- Give each owner its absolute managed worktree path, allowed repository,
  intent / `SPEC.md` path, base SHA, required skills/checks, and checkpoint
  plus AFTER-COMMIT verification requirements (`agent-kit task commit` per
  `$HOME/.gemini/config/skills/git-commit/references/antigravity/checkpoint.md`).
  Apply the same commit-then-verify gate after direct Main edits too.
- If an owner returns a `blocked` question, resolve it in Main or ask the user,
  then continue the SAME owner via `send_message` using its conversation ID
  as `Recipient` and the answer as `Message`.
- After each owner returns (or after direct Main commits), read settled Git
  facts yourself before treating work as `done`: `agent-kit task status`,
  `git -C <worktree> rev-parse HEAD`, and
  `git --no-optional-locks -C <worktree> status --short`. Accept `done` only
  from a clean committed candidate verified after that commit.
- Make an explicit own-review versus independent fresh-context reviewer
  decision per `skill://git-task` and `skill://code-review`: Main's own review
  suffices for local, low-risk changes; substantial candidates expect a fresh
  read-only `research` reviewer subagent rooted at the managed worktree (author
  bias lowers the bar when Main implemented directly). Repair localized defects
  directly in the free managed worktree (new commit + post-commit verification)
  or dispatch a fresh `repo-owner` that first inspects current state for
  substantial repairs; reviewers never edit code.

Finish with evidence or a specific blocker. No push, installation, or
deployment follows implicitly from a completed implementation.
