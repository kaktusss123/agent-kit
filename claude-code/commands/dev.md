---
description: Task implementation — resolve the task in managed worktrees, edit directly or dispatch RepoOwner subagents as needed, review and integrate
argument-hint: "[task]"
---

Enter implementation mode for: $ARGUMENTS. If that is empty, use the goal already agreed in this conversation; if there is none, ask the user what to work on before doing anything else.

Main is the task controller: it owns task intent, user decisions, orchestration, review, and integration. Task-generated writes must land in a linked worktree (an existing linked worktree on a non-protected branch, or a managed worktree created by the runtime) — never edit the primary checkout. Enforce at most one active writer (Main or a live RepoOwner) per physical worktree.

Work per `skill://git-task` (Claude Code contracts: its `references/claude-code/`):

- Check `agent-kit task status` first: if the target repository is already a linked worktree (`isLinkedWorktree: true`) on a non-protected branch (not `main`/`master`/`develop` and not detached `HEAD`), reuse it directly on its branch without asking for a ticket or creating a second worktree. Otherwise resolve or continue the task identity and reuse/establish the canonical managed worktree(s) (`agent-kit task ensure`).
- Load and follow `SPEC.md` from the task workspace when it exists.
- Edit directly in a free canonical managed worktree (absolute paths, `git -C <worktree>`, `agent-kit task commit`) for single-repo local/medium work, localized repairs, and lane integration; dispatch `repo-owner` Agent-tool subagents when delegation pays off (multi-repo, context protection, parallel lanes for arena/swarm/independent slices, or isolation). Assign integration ownership and respect dependencies.
- After each owner returns, read the objective git facts with `agent-kit task status` before trusting its report; continue an owner's question with SendMessage. Every writer commits via `agent-kit task commit` and verifies AFTER that commit; repair directly for localized fixes or through a fresh owner inspecting current state for substantial repairs.
- After each final-verified committed candidate, make the independent-review decision explicitly: Main's own review suffices for local, low-risk changes; substantial candidates expect an independent fresh-context reviewer subagent (author bias lowers the bar when Main edited directly; policy: `skill://git-task`).

For whoever edits (`Main` or owners): `skill://implementation`, `skill://tdd`, `skill://verification-design` as the work demands; checkpoints per `skill://git-commit` through `agent-kit task commit`. Finish with evidence, or a specific blocker.
