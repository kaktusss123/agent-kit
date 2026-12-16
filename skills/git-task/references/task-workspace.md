# Task workspace runtime (Pi)

Deterministic contract of the `task-workspace` Pi extension. Every guarantee below is enforced by extension code, not by model discipline. The model calls the tools and reads structured results; it never reimplements the mechanics.

## Environment

- The task-root location is resolved deterministically by the extension (`AGENT_TASK_ROOT` override honored; otherwise `~/.agent-kit/tasks`). The model never constructs workspace paths from branch names — call `task_status` and use the reported absolute paths.

## task_status

Classifies a path and reports current Git facts.

- Input: `path` (optional; defaults to the session cwd).
- Output: classification of the path (`PRIMARY_CHECKOUT`, `MANAGED_TASK_WORKTREE`, …) plus every managed task workspace with its key (the workspace directory name), its `identity` (the task identity the directory encodes), repos, paths, canonical-or-lane kind, slot, artifacts, and per-repo `owner` state.
- Git facts (`branch`, `headSha`, `upstream`, `dirty` paths) are collected only for worktrees of the repository that contains `path`: a repo entry with `facts: "full"` carries them, an entry with `facts: "omitted"` belongs to another repository and has none of these fields (they are absent, not empty). Top-level `factsScope` is `{ "commonDir": "<realpath of the common Git dir>" }` for that repository, or `"all"` when `path` is outside Git or its repository cannot be resolved; then every entry is `full`. To read the settled facts of a worktree, pass that worktree (or any checkout of its repository) as `path`.
- In a `full` entry, `branch` is `""` on detached HEAD, `headSha` is `""` when HEAD cannot be read, and `upstream` is the configured short upstream name (`origin/feat/x`), reported even when that remote branch is gone, or `null` when none is configured.
- `owner` reports cross-process worktree ownership: `free`, `owned` (with the holding process ids, roles, and run id), `stale` (recorded processes are dead, so it is recoverable), `foreign_host`, or `unknown`. Use it to answer "who is working in this worktree right now" without guessing; Main checks `owner: free` before writing directly into a managed worktree, and RepoOwner dispatch checks the same record.
- Use it to discover existing task workspaces before creating anything, and to check which checkout a branch is attached to.

## ensure_task_repo

Attaches a source repository to the task workspace as a git worktree.

Inputs the model chooses deliberately:

- `branch` — task branch name; the canonical call's task identity. With `slot`, the lane's own branch.
- `source_path` — the source git repository to attach.
- `base_ref` — only per the base-selection policy in SKILL.md; omit otherwise.
- `remote` — only when remote resolution is needed and auto-detection is wrong or ambiguous. Then an explicit name must identify a configured remote. Existing local task branches ignore it because no remote is involved.
- `task` + `slot` — secondary lane inside the canonical workspace; `task` is required with `slot` and ignored otherwise.

Meaningful results and the required reaction:

- `reused`, `attached`, `created`, `created_from_remote` → proceed. The result carries self-describing `inputRepo` facts (input path, git root, classification, branch, HEAD, dirty state). The input checkout is read-only for the task — never commit, reset, or fetch into it.
- `base_selection_required`, `remote_selection_required` → the runtime refuses to guess product branching semantics; ask the user (see SKILL.md) and retry with an explicit value. For a local-only repository with no task branch, `base_selection_required` names the missing local `base_ref`; supplying it creates without a fetch.
- `branch_in_use` → another worktree already holds the branch; report which one and ask. Never force, detach, or remove it.

Guarantees: an existing local task branch is attached before remote selection or fetch; for a secondary lane (`slot` + `task`) with no explicit `remote` and a `base_ref` that resolves locally as an existing local branch (such as the canonical task branch) or local commit SHA, the runtime skips remote selection and `git fetch` and creates the lane directly from that local base (explicit `remote`, remote-tracking `base_ref`, or omitted `base_ref` still fetches); the runtime never forces, resets, or detaches anything; the same task identity resolves to the same workspace location for every session; protected default development branches (`main`, `master`, `develop`) are refused as task branches — canonical and lane calls alike — before anything is created or changed; all state lives in git (branches + worktrees), so there are no manifest files to corrupt or migrate.

## Secondary lanes

Establish the repository's canonical worktree first, before any lane: lane identity and safe removal depend on its canonical sibling. For deliberate arena candidates, swarm writing slices, or independent parallel implementation slices of one task, use `task` and explicit distinct `slot` and `branch` values for each additional managed lane. Same-task parallel lanes may pass `base_ref = <canonical task branch>` (or its canonical `headSha`) without `remote` to branch locally without fetching. Record each returned absolute path and the integration destination; do not infer a product/release `base_ref` or bypass `branch_in_use`. Pi leases are per physical worktree, not per repository; native Claude Code, Codex, and Antigravity controllers must coordinate their own active writers.

`remove_task_lane(task, path)` removes one clean secondary lane from its managed workspace. Meaningful results: `removed`; `lane_rejected` (canonical worktrees and other invalid targets are refused); `lane_dirty` (uncommitted changes — clean up first); `worktree_remove_failed` / `branch_delete_blocked` (git refused; report, never force). Both removal and branch deletion are non-force operations; before removing the lane, it performs the same pre-flight writeability check on Git admin dirs and the workspace (`status: "error"`, nothing removed).

## teardown_task_repo

`teardown_task_repo(task)` performs a guarded teardown of one whole canonical managed task workspace (every linked worktree and secondary lane in that workspace, their task branches, and recognized task artifacts: `SPEC.md`, `RESEARCH.md`, `ADR-*.md`, `specs/*.md`, and `*.log`). Unmanaged files, symlinks, and subdirectories (such as extra directories or standalone nested repositories) are left untouched and reported in `preserved`; the workspace directory itself is removed only when empty (`workspaceRemoved: true`, never recursive `rm -rf`). Call it from outside that workspace (`teardown_task_repo` does not guard the caller's cwd). Its merge check accepts branches contained in their own existing upstream (Git `branch -d` semantics — so an unmerged branch pushed to a live upstream is not blocked by `branch_unmerged`) or merged into local/remote integration targets (`main`, `master`, `develop`, remote default, or primary `HEAD`) via `ancestor`, squash (`squash`), or linear rebased/cherry-picked (`cherry`) matching; fetch the merged target base ref (for example `origin/<base>`) first when tearing down after a remote merge. Before removing any worktree, teardown verifies write access to each repository's Git admin directories and the workspace; unwritable metadata (for example inside a terminal sandbox) fails closed with `status: "error"` before any file is deleted. Meaningful results: `torn_down` (with `workspaceRemoved`, removed `artifacts`, and kept `preserved`); pre-flight fail-closed refusals `task_dirty`, `owner_active`, `branch_in_use`, `protected_branch`, `branch_unmerged`, and `workspace_layout_rejected` (broken/detached linked worktree, a Git common dir inside the workspace, or unreadable workspace — nothing removed); and partial-teardown failures `worktree_remove_failed` and `branch_delete_blocked` (earlier worktrees/branches may already be removed and the workspace directory is kept — inspect, fix, and rerun). Never bypass a refusal or failure with raw `rm -rf`, `git worktree remove --force`, or `git branch -D`.

## Mutation guard (workspace relationship)

While a task workspace exists for a repository, the extension classifies the target path of every `write` and `edit` call, and enforces git policy where git actually executes: the bash tool is overridden so every shell child gets a PATH shim for `git` (`extensions/task-workspace/shim/`). Each real git invocation reports its post-`cd` working directory and exact argv to the policy module, which classifies it with the shared subcommand/flag tables: read-only commands pass, `git push` (an external side effect) passes, and local/ref mutations under the task root (managed worktree), in another linked worktree, under a temporary root, or outside git pass. The primary checkout of a repository that HAS managed worktrees is blocked, naming the worktrees. `--no-verify` on a mutating command is blocked everywhere (recovery path: `checkpoint_commit` with `deferred_hook` evidence), and `--git-dir`/`--work-tree`/`GIT_DIR`/`GIT_WORK_TREE` redirection blocks local mutations — use `git -C <worktree>` instead.

The guard is routing protection, not a sandbox; external side effects such as `push` are outside this policy. Documented bypasses: absolute git paths (`/usr/bin/git`), `sudo`/secure_path, and inline `PATH=` reassignment. The gain over command-string inspection: git inside project scripts and makefiles IS caught, because it resolves through PATH, and prose that merely contains the word "git" can never trip the guard. A guard block means the command was addressed at the wrong place, and the fix is to address the managed worktree. Primary-checkout commits are separately rejected by `checkpoint_commit` (see `skills/git-commit/references/checkpoint.md` for that contract).
