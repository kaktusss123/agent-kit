# Repository owners (Claude Code)

Claude Code has no workspace-mode `subagent` runtime (readiness handshake, enforced deadline, terminal envelope). The ownership policy in SKILL.md stays — managed worktrees are mandatory, Main may edit directly inside a free managed worktree when delegation is unnecessary, and RepoOwners are dispatched when delegation pays for itself (multi-repo, context protection, parallel lanes, or isolation). Its Pi mechanics map onto Claude Code primitives as below. Where SKILL.md names a Pi mechanic, use the mapping here.

## Dispatching an owner

A RepoOwner is an Agent-tool subagent of type `repo-owner` (agent-kit's `claude-code/agents/repo-owner.md`) dispatched by Main after `agent-kit task ensure` returned the worktree. The assignment carries:

- the absolute managed worktree path as the owner's only home: every file path absolute under it, every Bash command run as `cd <worktree> && …` (a subagent's Bash cwd is not guaranteed to persist between calls);
- intent, the `SPEC.md` path when it exists, the worker report contract from `references/repo-owners.md`, and the instruction to change only this repository;
- an explicit instruction to read applicable `AGENTS.md` and `CLAUDE.md` files and the relevant project skills and task instructions for that worktree before changes; missing files are normal;
- commits only through `agent-kit task commit` (`skills/git-commit/references/claude-code/checkpoint.md`);
- when the session is unguarded, the manual routing rules from `references/claude-code/task-workspace.md` ("Without the guard") copied into the assignment verbatim — the owner does not load this reference by itself.

A Bash `cd` gives commands access to that directory; it does not restart Claude or reload the worktree's harness settings, hooks, MCP servers, extensions, or permissions. Reading a skill as text does not register it natively. Do not copy executable configuration to simulate loading it. Untracked or gitignored files from the original checkout are not automatically present in the task worktree.

Do not use `isolation: worktree` for owners: it creates a separate Claude-managed worktree on its own branch instead of the task worktree. Model choice: do not pass `model` on owner dispatches (the agent definition fixes it; an explicit user model choice still wins). Role mapping: `owner` is the `repo-owner` agent, `explore` is `Explore`, `helper` is `general-purpose` with no `model`, and `review` (the independent reviewer) is a fresh `general-purpose` subagent with `model: opus`.

Parallel owners for independent managed worktrees may run as parallel Agent calls, including deliberate named arena, swarm, or parallel implementation lanes of one repository with separate branches and outputs. Establish the repository's canonical worktree before creating lanes and assign integration ownership first; dispatch dependent owners in dependency order. At most one active writer (Main or a live owner) may work in a physical worktree (including path aliases): Claude Code has no Pi cross-process lease, so the controller must enforce this and track active agents. Never write directly into a worktree held by a live owner, and never dispatch an owner onto a worktree Main is actively editing.

## During a run and questions

There is no `needs_input` suspension: a subagent cannot ask the user. An owner that hits a decision it cannot resolve stops and returns a `blocked` report naming the question. Main resolves it from its own context or asks the user, then continues the SAME owner with `SendMessage` (its context is intact) — never a fresh dispatch for a pending question. There is no enforced deadline; size the assignment, and stop a runaway owner with `TaskStop`.

## Settled-state verification (replaces `git_facts`)

After an owner returns, Main reads the objective facts itself — never asks the model which commit it produced:

```
agent-kit task status '{"path": "<worktree>"}'
```

The matching `taskWorkspaces[].repos[]` entry (`facts: "full"`, because `path` names that worktree's repository) carries `branch`, `headSha`, `upstream`, and `dirty` (staged/unstaged). A `done` report is accepted only when HEAD moved to a new commit on the task branch and the tree is clean (untracked non-ignored files count as dirt); otherwise treat it as `blocked` (`done_rejected`) and repair per `skill://git-task` (a small localized Main repair in the now-free managed worktree, or a fresh `repo-owner` that first inspects current state for substantial or owner-scoped repairs).

## Failed task notification

When a task notification arrives incomplete or never arrives, do not guess what the owner finished:

1. Read the facts yourself: `agent-kit task status '{"path": "<worktree>"}'` plus `git status --short` in the worktree.
2. If a long gate (full suite, build, deploy) is still ahead, require a checkpoint commit of the current coherent work before starting it, so the next failure leaves a recoverable candidate.
3. Resume the same owner with `SendMessage` naming the HEAD it produced, the dirty paths you observed, and the step that failed; do not dispatch a fresh owner for an unfinished run.

## Report, review, repair

The worker report contract, done-means-committed-and-verified ordering (for both Main and RepoOwners), review, and repair rules are those of `references/repo-owners.md` and SKILL.md. An independent reviewer is a fresh Agent-tool subagent rooted (by explicit path) at the worktree, read-only, never the implementing owner; when Main implemented directly, author bias lowers the bar for requesting one on non-trivial changes. Small, localized repairs may be applied directly by Main in the free managed worktree (followed by a new `agent-kit task commit` and post-commit verification); substantial or owner-scoped repairs dispatch a fresh `repo-owner` that first inspects current state. Reviewers never edit code.
