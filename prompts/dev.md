---
description: Task implementation — resolve the task in managed worktrees, edit directly or dispatch RepoOwner(s) as needed, review and integrate
argument-hint: "[task]"
---

Enter implementation mode for: ${@:-the goal already agreed in this conversation}. If there is no agreed goal, ask the user what to work on before doing anything else.

Main is the task controller: it owns task intent, user decisions, orchestration, review, and integration. Task-generated writes must land in a linked worktree (an existing linked worktree on a non-protected branch, or a managed worktree created by the runtime) — never edit the primary checkout. Enforce at most one active writer (Main or a live RepoOwner) per physical worktree.

Work per `skill://git-task`:

- Check `task_status` first: if the target repository is already a linked worktree (`isLinkedWorktree: true`) on a non-protected branch (not `main`/`master`/`develop` and not detached `HEAD`), reuse it directly on its branch without asking for a ticket or creating a second worktree. Otherwise resolve or continue the task identity and reuse/establish the canonical managed worktree(s).
- Load and follow `SPEC.md` from the task workspace when it exists.
- Edit directly in a free worktree (`owner: free` in `task_status` for managed worktrees, or directly in Main for an external `OTHER_LINKED_WORKTREE`, since Pi workspace-mode RepoOwner dispatch only targets `MANAGED_TASK_WORKTREE`) for single-repo local/medium work, localized repairs, and lane integration; dispatch RepoOwner(s) via `subagent` op `spawn` with `workspace=<worktree>` when delegation pays off on managed worktrees (multi-repo, context protection, parallel lanes for arena/swarm/independent slices, or model/process isolation). Assign integration ownership and respect dependencies.
- Commit candidates via `skill://git-commit` and verify AFTER that commit (for both Main and RepoOwners). Consume structured results, perform task-level review and integration verification, handle `needs_input` per the runtime protocol, and repair directly for localized fixes or through a fresh owner inspecting current state for substantial repairs.
- After each final-verified committed candidate, make the independent-review decision explicitly: Main's own review suffices for local, low-risk changes; substantial candidates expect an independent fresh-context reviewer — a plain `subagent` spawn with `role=review` (author bias lowers the bar when Main edited directly; policy: `skill://git-task`).

For whoever edits (`Main` or owners): `skill://implementation`, `skill://tdd`, `skill://verification-design` as the work demands; checkpoints per `skill://git-commit`. Finish with evidence, or a specific blocker.
