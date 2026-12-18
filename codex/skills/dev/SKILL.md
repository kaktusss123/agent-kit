---
name: dev
description: "Codex implementation entrypoint ($dev): reuse managed worktrees, edit directly or dispatch owner agents per physical worktree as needed, then review and integrate committed verified candidates. Use when implementing an agreed task or specification; not for specification, use $spec."
---

# Implementation mode

Use the named/agreed task; ask if there is none. Read
`$HOME/.agents/skills/git-task/SKILL.md` and its `$HOME/.agents/skills/git-task/references/codex/workflow.md`
binding first. Resolve `skill://<name>` through
`$HOME/.agents/skills/<name>/SKILL.md`; no Pi mechanics are required.

- Check `agent-kit task status` first: if the target repository is already a
  linked worktree (`isLinkedWorktree: true`) on a non-protected branch (not
  `main`/`master`/`develop` and not detached `HEAD`), reuse it directly on its
  branch without asking for a ticket or creating a second worktree. Otherwise
  reuse or establish canonical managed worktrees through `agent-kit task
  status` / `ensure`. Load the task's `SPEC.md` when present. Never use the
  primary checkout for task writes.
- Enforce at most one active writer (Main or a live owner) per physical managed
  worktree. Main may edit directly inside a free canonical managed worktree
  (absolute paths, `git -C <worktree>`, `agent-kit task commit`, post-commit
  verification) for single-repo local/medium work, localized repairs, and lane
  integration. Dispatch native owner agents through `spawn_agent` when
  delegation pays off (multi-repo, context protection, parallel lanes for
  arena/swarm/independent slices, or isolation). Assign integration ownership
  and respect dependencies. Missing delegation blocks work that requires
  delegation (multi-repo, parallel lanes, independent review), not single-repo
  direct edits inside a managed worktree.
- Give each dispatched owner its absolute worktree, scope, contract/base,
  required skills/checks and checkpoint plus AFTER-COMMIT verification. No Pi
  lease or deadline is supplied.
- Continue the same active thread with `send_input` and `wait_agent`; a timeout
  is not settlement. Inspect state before replacing an owner. Close finished
  threads with `close_agent`; use `resume_agent` only for a closed thread.
- Read settled Git facts yourself through `agent-kit task status`, `git -C
  <worktree> rev-parse HEAD`, and `git -C <worktree> status --short`. Accept done
  only from a clean committed candidate with post-commit verification evidence
  (for both Main and dispatched owners).
- Make an explicit own-review versus independent fresh-context reviewer decision
  per `skill://git-task` / `skill://code-review`; substantial changes normally
  need independent read-only review, and author bias lowers the bar when Main
  edited directly. Repair localized fixes directly in the free managed worktree
  (new commit + post-commit verification) or dispatch a fresh owner inspecting
  current state for substantial repairs; reviewers never edit the candidate.
- Checkpoints use `agent-kit task commit` and
  `$HOME/.agents/skills/git-commit/references/codex/checkpoint.md`. No push, installation or
  deployment follows implicitly from a completed implementation.
