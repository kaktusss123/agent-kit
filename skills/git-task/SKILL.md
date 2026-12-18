---
name: git-task
description: "Judgment layer for Git task workspaces: decide task mode vs read-only chat, resolve ticket/branch identity, route single-repo vs multi-repo implementation through managed task worktrees and repository owners. Use when: before task-oriented specification or code mutation in a Git repository; deciding whether a subagent owns a question; choosing whether a candidate needs an independent reviewer; recovering from a failed task notification. Not for: the mechanics of the checkpoint commit itself; use skill://git-commit."
---

# Git task workspaces

Decide whether the conversation is a task; establish its Git identity; route implementation across managed task worktrees and repository owners. Deterministic safety lives in the task-workspace runtime (the Pi extension; in Claude Code the `agent-kit task` CLI and the agent-kit plugin hooks over the same core); this skill is judgment only.

## Host binding first

In Codex, read `references/codex/workflow.md` BEFORE any runtime reference below.
That binding replaces Pi tool/delegation mechanics throughout this skill: use the
host-neutral `agent-kit task` CLI, native agent threads and manually read settled
Git facts. Do not assume Pi workspace leases, report tools, roles or deadlines.
For checkpoints read `$HOME/.agents/skills/git-commit/references/codex/checkpoint.md`.

In Antigravity, read `references/antigravity/workflow.md` BEFORE any runtime reference
below. That binding maps the workflow onto the host-neutral `agent-kit task` CLI,
Antigravity native subagents (`define_subagent` / `invoke_subagent` / `send_message`),
and manually read settled Git facts. For checkpoints read
`$HOME/.gemini/config/skills/git-commit/references/antigravity/checkpoint.md`.

Shared identity, ownership, review and no-primary-write policy still applies.
Where a host binding differs, it wins. The mandatory Pi references below apply
to Pi; Claude Code additionally loads its own bindings.

## Mandatory references

This skill states policy only. The runtime contracts it relies on are normative, not "see also":

- Before resolving or creating a task workspace, read `references/task-workspace.md`.
- Before dispatching or interacting with repository owners, read `references/repo-owners.md`.
- In Claude Code, additionally read the host binding of each: `references/claude-code/task-workspace.md` and `references/claude-code/repo-owners.md`. They map the Pi tool and subagent mechanics named in this skill onto Claude Code; where they differ, the host binding wins.

If a required deterministic capability is missing on this install (tool absent, dispatch refused), fail closed: report the task as unsupported. Do not improvise a degraded fallback.

## Task mode or read-only chat

- Ordinary read-only conversation (analysis, questions, code reading) creates no task, no worktree, no fetch, and requires no ticket. A dirty source checkout is analyzed exactly as it is.
- Switch to task mode when the conversation moves to task-oriented specification (`/spec`) or mutation (`/dev` or an explicit change request).

## Identity resolution

First check whether the target repository checkout is already a linked worktree (`task_status` / `agent-kit task status` reports `isLinkedWorktree: true`, i.e. `MANAGED_TASK_WORKTREE` or `OTHER_LINKED_WORKTREE`, such as a worktree created by the session host or user):

- If `isLinkedWorktree: true` on a non-protected branch (`branch` is non-empty and not `main`/`master`/`develop`): use that linked worktree and its branch directly — do not ask for a ticket, do not ask for `base_ref`, and do not create a second worktree with `ensure_task_repo`. Single-writer discipline and `skill://git-commit` checkpoints still apply.
- Otherwise (`PRIMARY_CHECKOUT` with `isLinkedWorktree: false`, a linked worktree on a protected branch `main`/`master`/`develop` or detached `HEAD`, or when adding another repository that is not already a reusable linked worktree) — resolve task identity below and materialize a managed worktree.

Never invent a ticket. Resolve in order:

1. User named a branch → use it exactly; reuse its existing task workspace if one exists.
2. User named a ticket, no branch → find task workspaces whose identity contains the exact ticket key (`KEY-1234`); repo branches are not workspace identity:
   - exactly one → reuse it;
   - several → ask the user which one;
   - none → derive `<type>/<TICKET>_<slug_with_underscores>`; choose `feat`/`fix`/`chore` and a semantic slug from the task intent.
3. Neither → first inspect repository tracker policy. An explicit autonomous assignment through `skill://full-send` grants ticketless work for that task when the repository does not require a real tracker ticket; proceed with `<type>/<slug_with_underscores>` without another permission question. Otherwise ask whether a ticket exists and, if not, whether ticketless work is authorized. Do not claim a ticket is mandatory merely from naming conventions, or raise `missing_ticket` before resolving authority. Explicit ticketless permission never waives mandatory tracker policy. Never invent a ticket.

## Base selection

`base_ref` is allowed only when the user explicitly named the base, a SPEC/task decision fixed it, an earlier continuation of this same task fixed it unambiguously, or a same-task parallel secondary lane branches from the repository's established canonical task branch (or its canonical `headSha`). Seeing a branch or SHA in `git log`, `git status`, or `origin/<branch>` is Git evidence, not provenance. Never infer a release, hotfix, maintenance, or other product base from context; omit the base and let the deterministic runtime select it. If the runtime reports base ambiguity, ask the user instead of guessing.

## Establish the worktree

If the target checkout is already a linked worktree (`isLinkedWorktree: true`, `MANAGED_TASK_WORKTREE` or `OTHER_LINKED_WORKTREE`) on a non-protected branch (not `main`/`master`/`develop` and not detached `HEAD`), reuse that linked worktree directly as the task's write target without creating a second worktree. Otherwise establish a canonical managed worktree for each repository that the task will write, through the task-workspace runtime; never treat the primary (source) checkout as the task's write target. Inspect the runtime's self-describing facts about the input repository and never mutate that input checkout. Handle ambiguity by asking, never by forcing.

The primary checkout is never used for task-generated mutation: while a task workspace exists for a repository, the deterministic mutation guard blocks tracked-file writes and mutating git commands aimed outside the managed worktree (typical routing mistakes — not a security boundary), and primary-checkout commits are rejected. This is protection, not an obstacle to route around.

## Canonical workspace and secondary lanes

If this task already has a canonical worktree for a repository, continue there by default. Do not create a secondary lane merely to test separately, deploy, isolate a commit, try another sequence, bypass a blocked Git operation, or obtain a clean branch.

Establish the repository's canonical worktree before creating any secondary lane. Create a secondary lane for a real additional branch explicitly required by the user or task decision: backport/forward-port, release/hotfix, deliberate `skill://arena` candidates, `skill://swarm` writing slices, or independent parallel implementation slices of one task.

Before fanning out same-repo writing lanes, apply a throughput checkpoint:
1. run blocking prerequisites and contract-fixing steps first;
2. partition by genuine independence (disjoint files, layers, or behaviors — fan out on independence, not on size);
3. keep shared mutable state serialized;
4. choose the smallest safe decomposition.

Give each lane an explicit name, separate branch, and output, and assign integration ownership and destination before dispatch. For same-task parallel slices, passing `base_ref = <canonical task branch>` (or the canonical `headSha`) without `remote` is explicitly authorized and keeps lane creation local without an unnecessary `git fetch`. Each physical worktree has at most one active writer (Main or a live RepoOwner), including path aliases; distinct managed worktrees of the same repository may have independent concurrent owners. Main (or a designated integration RepoOwner when integration is large) integrates completed clean lane branches back into the canonical worktree, runs full integration verification, commits through checkpoint, and removes clean lanes with `remove_task_lane`. The canonical worktree remains the default target; name the absolute path explicitly in owner handoffs. Never use lanes to bypass a guard, lease, or branch-in-use refusal.

## Git side effects and recovery

Commit, push, deployment, and acceptance are different states. An explicit `skill://full-send` assignment can grant the scoped publication/merge chain (full stop excludes merge); a normal implementation request cannot. Before an external side effect, check only the prerequisites or SPEC gates explicitly linked to that side effect. An open deployment gate blocks a push that triggers deployment, but does not block an ordinary push for a draft MR; report the specific blocker instead of calling the side effect ready.

A guard block is a routing failure, not permission to repeat the same mutation through `sed`, `cp`, `eval`, Python, or another agent. Manual tracked-file adaptation is allowed only as an explicit implementation decision (for example a conflict or backport), with the reason stated and the resulting diff re-verified.

## /spec

Main owns discovery and specification: the user conversation, product and design decisions, synthesis of evidence, and the canonical specification. Establish identity and the initial repository worktree before substantive analysis. Once the canonical worktree exists, repository evidence comes from the managed worktree — read files and run inspection commands by its explicit path, or root bounded research subagents there. The session's own cwd never changes; the source checkout is no longer repository evidence for this task. Materialize additional repositories lazily as scope demands.

Durable artifacts (`SPEC.md`, `ADR-*.md`, `specs/<repo>.md`) live in the task workspace next to the worktrees; `SPEC.md` is the canonical entrypoint. For multi-repo tasks, `SPEC.md` fixes the cross-repo contract, writable repositories, ownership, dependencies/parallelism, and integration acceptance criteria.

Research subagents are bounded helpers (spawned with `role=explore`; in Claude Code the `Explore` agent): one explicit question, one boundary, read-only findings synthesized in Main. They never own decisions or the problem. A subagent owns a question that needs more than one command or more context than Main holds; single-command lookups stay in Main.

## /dev

Main is the task controller: it owns task intent, user decisions, orchestration, review, and integration. Task-generated writes must land in a linked worktree (an existing linked worktree when the repository is already checked out as one, or a canonical managed worktree created by the runtime) — never mutate the primary checkout. Delegation to a RepoOwner is by need, not mandatory on every change; enforce at most one active writer (Main or a live RepoOwner) per physical worktree, including path aliases. Distinct managed worktrees of the same repository (canonical plus named secondary lanes for `skill://arena`, `skill://swarm`, or independent parallel implementation slices) may have independent concurrent owners.

When implementation begins, reuse the existing canonical worktrees and load the task's `SPEC.md` when present. Choose direct Main edits versus RepoOwner delegation based on the work:

- **Direct edits by Main**: Main may edit directly inside a free managed worktree (using absolute paths, `cd <worktree> && ...` / `git -C <worktree>`, and `checkpoint_commit` / `agent-kit task commit`) for single-repository local or medium changes, tight interactive iteration, localized review repairs, and integrating clean secondary lane branches into the canonical worktree. Before writing directly in Pi, confirm `owner: free` in `task_status`. While Main is directly editing a worktree, do not dispatch a RepoOwner onto that same worktree; if a live RepoOwner holds a worktree, Main never writes there.
- **Dispatch a RepoOwner** when delegation pays for itself:
  1. multi-repository work (parallel or contract-sequenced);
  2. context protection (guarding Main's context window on large implementations, noisy builds/debugging, or long autonomous runs such as `skill://full-send`);
  3. parallel writing slices inside one repository (`skill://swarm`, `skill://arena`, or independent feature slices) via named secondary lanes;
  4. explicit model or runtime-process isolation (such as an `owner` role model binding, or Pi's `cwd=<worktree>` + deadline + lease isolation).

Before dispatching a RepoOwner, fit each owner's scope to its deadline and leave time for a candidate commit plus post-commit verification. If the assignment cannot fit, reduce or sequence the scope instead of relying on the hard cutoff. Pass the chosen `deadlineSec`; the runtime adds the finalization budget to the child prompt, so Main must not duplicate it in the canonical task.

Dispatch owners as parallel calls when their worktrees and assignments are independent, in dependency order otherwise, treating a contract-fixing checkpoint (implementation + local verification yielded) as the barrier before dependents mutate against it. A workspace spawn/wait returning `running` at its independent wait cap is not a yield or failed owner: ownership and the absolute deadline remain unchanged. Continue with the same agentId via workspace `wait`, inspect its last `report_progress`, or safely `steer` the active owner for an explanation; never restart it with `follow_up`. Owners work strictly inside their own worktrees and return contract conflicts to Main instead of resolving them silently. Omit `model` and `role` on owner dispatches unless the user explicitly named a model: the runtime then applies the `owner` role binding, else the session model (full precedence in `references/repo-owners.md`); `role=review` is the role for independent reviewers.

Late escalation: Main keeps ownership of the repository whose work already ran; dispatch an owner for a newly discovered repository (or handle it directly only if the task stays cleanly single-writer and small). If the discovery changes the cross-repo contract or architecture, update the specification before further mutation — no ceremonial restart.

## Worker verification reports

Every writer (both Main and any RepoOwner) follows the same done-means-committed-and-verified ordering: commit the candidate via `checkpoint_commit` / `agent-kit task commit`, then run final verification AFTER that commit before treating the work as `done`; any later repository change means a new candidate commit and a new final verification.

Before yielding, a RepoOwner returns a compact structured report; the schema and completion ordering are the worker report contract in `references/repo-owners.md`. Main trusts this report and does not mechanically repeat local worker checks. Main re-runs checks only when the report is missing or incomplete, repository state changed after the check, a result looks suspicious, or the check is part of integration acceptance.

## Review and repair

Main performs the final diff/contract review on the settled state after each owner's yield (or after its own committed, verified candidate); an interim look while an owner works is advisory only. If review finds a defect, Main may apply small, localized repairs directly in the free managed worktree (followed by a new candidate commit and post-commit verification) or dispatch a fresh RepoOwner that first inspects current state for substantial or owner-scoped repairs — never by writing into a worktree held by a live RepoOwner, and never by steering a settled owner.

After accepting each final-verified committed candidate, Main makes an explicit review decision: whether its own review and verification are enough, or the candidate deserves an independent fresh-context reviewer. For a local, obvious, low-risk change the answer is usually no reviewer — review it in Main and move on. For substantial work the expectation shifts toward the reviewer: a large or wide diff, changes to architecture, contracts, or ownership boundaries, impact across several components, security sensitivity or expensive-to-regress behavior, correctness that ordinary tests cannot convincingly demonstrate, a suspicious or ambiguous owner report, a high cost of error, or an explicit user request. When Main implemented the change directly rather than reviewing a RepoOwner's diff, Main has author bias, so the bar for requesting an independent fresh-context read-only reviewer on non-trivial changes is lower. None of these automatically forces a reviewer, but skipping one on a substantial candidate must be a stated decision with a reason, never the default reached by silence.

An independent reviewer is a plain `subagent` spawn rooted at the managed worktree (`cwd=<worktree>`, no `workspace`) with `role=review` (the user's bound reviewer model, else the session model; pass `model` instead when the user named one): a fresh session, never the implementing owner — its independence comes from the fresh context, not from a differing model. A model or binding that fails to resolve still fails closed before dispatch; never invent a fallback. The assignment carries the goal or the `SPEC.md` path when one exists, the base SHA Main dispatched against and the candidate HEAD from `git_facts`, the worktree path, and what to verify — at minimum intent fidelity to the task/spec, engineering correctness, and regressions or missed failure modes, working per `skill://code-review`. Review is read-only; the verdict and output contract are `skill://code-review`'s, not repeated here.

On a FAIL, repair either by applying a localized fix directly in the free managed worktree (with a new candidate commit and post-commit verification) or by dispatching a fresh RepoOwner whose task carries the findings and begins by inspecting current state for substantial or owner-scoped repairs. Reviewers are strictly read-only and never patch what they flagged. After a repair, Main again decides whether another independent round adds value; do not loop mechanically.

A reviewer is never spawned ritually; the same judgment governs a separate fresh-context verifier using `skill://code-review`'s checkpoint verification mode when an acceptance is itself a big independent task.

Delegation follows context and independence — never create committer/branch-fixer/pusher-style microagents to route around broken or blocked tooling. When the runtime tools work, Main calls them directly.

## Checkpoints

The commit contract is `skill://git-commit` and its `skills/git-commit/references/checkpoint.md`: exact intended paths, hooks run, no blanket staging, no implicit push. A push is separate and requires its own authority, including an explicitly assigned full-send/full-stop task grant. A merge into a branch that triggers CI or a deploy is an external side effect; verify the run for that branch and the deployed revision, or state explicitly that the merge was unverified.
