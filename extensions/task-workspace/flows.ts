/**
 * task-workspace core — runtime tool flows.
 *
 * Deterministic mechanics behind task_status / ensure_task_repo /
 * remove_task_lane / checkpoint_commit. Host-independent: no pi SDK
 * imports, no host result representation. Each flow takes plain parameters,
 * the session cwd, and an explicit task root, and returns a plain domain
 * result object; the host binding owns schemas, serialization, result
 * attachment (e.g. details), and error catching.
 */
import { randomBytes } from "node:crypto";
import { basename, dirname, join, relative, resolve } from "node:path";
import { mkdir, readdir } from "node:fs/promises";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import {
  checkBranchMerged,
  classifyPath,
  computePatchScanFloor,
  couldBeDirOrSymlink,
  createPatchIdCache,
  expandPath,
  findGitRoot,
  getInputRepoFacts,
  getLaneFacts,
  getRepoBranch,
  getRepoCommonDir,
  getRepoGitDir,
  getRepoRootSummary,
  getRepoSha,
  getUpstream,
  getWorktreeGitFacts,
  git,
  getWorktreeList,
  isLinkedWorktree,
  laneIdentity,
  legacyTaskWorkspacePath,
  mapConcurrent,
  parseLaneName,
  parseWorktreePaths,
  percentTaskWorkspacePath,
  PROTECTED_BRANCHES,
  realpath,
  resolveCommonDirFromPointer,
  resolveRepoMergeContext,
  resolveTaskWorkspacePath,
  scanTaskWorkspaces,
  taskWorkspacePath,
  type MergeMethod,
  type PatchIdCache,
  type RepoMergeContext,
} from "./git.ts";
import { decodeTaskWorkspaceName } from "./workspace-path.ts";
import {
  describeOwner,
  OWNER_DIR_NAME,
  ownerRecordPath,
  removeDeadOwnerRecord,
  type OwnerView,
} from "./owner-lock.ts";
import type { BootstrapConfig } from "./bootstrap.ts";
import type { BootstrapResult, DirtyState, FactsScope, LinkedWorktreeFact } from "./types.ts";

const DEFERRED_PASS_RESULTS: Record<string, true> = {
  pass: true,
  passed: true,
  ok: true,
  success: true,
  successful: true,
  true: true,
  yes: true,
};

/** Default development branches can never be task branches (canonical or
 *  lane): task work must land on its own reviewable branch. Exact names
 *  only — "release/main" or "develop-2" stay ordinary task branches. */
const PROTECTED_TASK_BRANCHES = PROTECTED_BRANCHES;

/** Worktree dependency provisioning (F013: a fresh managed worktree of a
 *  manifest-free extension repo must be test-capable with no manual steps).
 *  The binding supplies the package configuration and the environment; the
 *  worktree is the only thing touched, the source/primary checkout never
 *  is. Absent → results carry no bootstrap field (provisioning off). */
export interface EnsureBootstrap {
  config: BootstrapConfig;
  env: Record<string, string | undefined>;
}

async function withBootstrap<T extends { status: string }>(
  result: T,
  worktree: string,
  bootstrap?: EnsureBootstrap,
): Promise<T & { bootstrap?: BootstrapResult }> {
  if (!bootstrap) return { ...result };
  const [{ bootstrapWorktreeDependencies }, primaryDir] = await Promise.all([
    import("./bootstrap.ts"),
    getRepoCommonDir(worktree),
  ]);
  return {
    ...result,
    bootstrap: await bootstrapWorktreeDependencies(worktree, bootstrap.config, {
      env: bootstrap.env,
      primaryDir,
    }),
  };
}

// ─── task_status ────────────────────────────────────────────────────────

export async function taskStatus(
  params: { path?: string },
  ctxCwd: string,
  opts: { taskRoot: string },
) {
  const cwd = realpath(ctxCwd);
  const targetPath = params.path ? expandPath(params.path, cwd) : cwd;
  const classification = classifyPath(targetPath, cwd, opts.taskRoot);

  let repoRoot = "";
  let branch = "";
  let isLinked = false;
  // Git facts are collected only for worktrees of the requested repository;
  // when it cannot be identified, for every worktree.
  let factsScope: FactsScope = "all";
  if (classification !== "OUTSIDE_GIT") {
    const abs = expandPath(targetPath, cwd);
    const root = findGitRoot(abs);
    if (root) {
      repoRoot = root;
      const summary = await getRepoRootSummary(root);
      branch = summary.branch;
      isLinked = summary.isLinked;
      if (summary.commonDir) factsScope = { commonDir: summary.commonDir };
    }
  }

  const taskWorkspaces = await scanTaskWorkspaces(opts.taskRoot, { factsScope });

  const result = {
    classification,
    cwd: targetPath,
    repoRoot,
    branch,
    isLinkedWorktree: isLinked,
    taskRoot: opts.taskRoot,
    factsScope,
    taskWorkspaces,
  };

  return result;
}

// ─── ensure_task_repo ───────────────────────────────────────────────────

export interface EnsureTaskRepoParams {
  branch: string;
  source_path: string;
  base_ref?: string;
  remote?: string;
  task?: string;
  slot?: string;
}

export async function ensureTaskRepo(
  params: EnsureTaskRepoParams,
  ctxCwd: string,
  opts: { taskRoot: string; bootstrap?: EnsureBootstrap },
) {
  // 0. Protected branches: refuse before anything is created or changed.
  if (PROTECTED_TASK_BRANCHES.has(params.branch)) {
    return {
      status: "error",
      message: `Refusing ${params.branch} as a task branch: ${[...PROTECTED_TASK_BRANCHES].join(", ")} are default development branches, not task branches. Ask the user or derive a proper task branch name.`,
    };
  }

  // 1. Resolve source repo (canonicalize cwd to avoid symlink mismatches)
  const cwd = realpath(ctxCwd);
  const sourceAbs = expandPath(params.source_path, cwd);
  const srcRoot = await git(sourceAbs, "rev-parse", "--show-toplevel");
  if (!srcRoot.ok) {
    return {
      status: "error",
      message: `Not a git repository: ${params.source_path}`,
    };
  }
  const sourceRoot = srcRoot.stdout;

  // 2. Workspace + target path. Canonical call: workspace identity is the
  // branch, target dir is the repo basename. Lane call: same canonical
  // workspace (identity from `task`), sibling dir <repo>__<slot>, and the
  // lane's own `branch`/base — no second task workspace, no manifest.
  if (params.slot && !params.task) {
    return {
      status: "error",
      message:
        "slot requires task (the canonical workspace identity) so the lane lands inside the existing task workspace",
    };
  }
  if (
    params.slot &&
    (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(params.slot) ||
      params.slot.includes("__"))
  ) {
    return {
      status: "error",
      message: "slot must match [A-Za-z0-9][A-Za-z0-9._-]* and must not contain __",
    };
  }
  const identity = params.slot ? params.task : params.branch;
  if (identity === undefined) {
    return {
      status: "error",
      message: "Task identity is required: pass branch, or slot together with task",
    };
  }
  const targetName = params.slot
    ? `${basename(sourceRoot)}__${params.slot}`
    : basename(sourceRoot);
  let workspaceDir = taskWorkspacePath(identity, opts.taskRoot);
  let target = join(workspaceDir, targetName);
  // Workspaces created under an older directory spelling are reused in place,
  // in the order the layouts shipped: previous (`%2F` escapes), then the
  // original flattening (`/` → `_`). Reuse requires the Git worktree to carry
  // provably the requested branch of this source repository; a mismatch falls
  // through to the identity's own directory (whose existing checks then
  // create it or refuse), never to a takeover of the old one. Nothing is
  // renamed or moved.
  let olderLayout: "percent" | "legacy" | null = null;
  if (!existsSync(target)) {
    const candidates: ["percent" | "legacy", string | null][] = [
      ["percent", percentTaskWorkspacePath(identity, opts.taskRoot)],
      ["legacy", legacyTaskWorkspacePath(identity, opts.taskRoot)],
    ];
    for (const [layout, olderDir] of candidates) {
      if (olderDir === null || olderDir === workspaceDir) continue;
      const olderTarget = join(olderDir, targetName);
      if (
        existsSync(olderTarget) &&
        (await legacyWorkspaceMatches(olderTarget, sourceRoot, params.branch))
      ) {
        workspaceDir = olderDir;
        target = olderTarget;
        olderLayout = layout;
        break;
      }
    }
  }

  // Fetch source repo's worktree list once and reuse across steps 3, 4, and 5.
  const worktrees = await getWorktreeList(sourceRoot);
  const resolvedTarget = realpath(target);
  const matchingWorktree = worktrees.find((entry) => realpath(entry.path) === resolvedTarget);

  // 3. Check if target exists but is not a worktree of source
  if (existsSync(target)) {
    const gDir = findGitRoot(target);
    if (gDir && worktrees.length > 0 && !matchingWorktree) {
      return {
        status: "error",
        message: `Target exists at ${target} but is not a worktree of ${sourceRoot}`,
      };
    }
  }

  // 4. Check if target is already managed by source repo
  if (matchingWorktree) {
    const currentBranch = matchingWorktree.branch ?? "";
    if (currentBranch === params.branch) {
      const [inputRepo, headSha, upstream] = await Promise.all([
        getInputRepoFacts(sourceAbs, sourceRoot, cwd, opts.taskRoot),
        getRepoSha(target),
        getUpstream(sourceRoot, params.branch),
      ]);
      return await withBootstrap({
        status: "reused",
        task: identity,
        worktree: target,
        kind: params.slot ? "lane" : "canonical",
        slot: params.slot ?? null,
        branch: params.branch,
        branchSource: "local",
        upstream,
        base: null,
        inputRepo,
        headSha,
        ...(olderLayout ? { layout: olderLayout } : {}),
      }, target, opts.bootstrap);
    }
    return {
      status: "error",
      message: `Worktree exists at ${target} but on branch ${currentBranch}, not ${params.branch}`,
    };
  }

  // 5. A local task branch needs no remote selection or network access.
  const localRef = await git(
    sourceRoot,
    "show-ref",
    "--verify",
    `refs/heads/${params.branch}`,
  );
  if (localRef.ok) {
    // Local branch exists — check if it's checked out elsewhere
    const inUseElsewhere = worktrees.find(
      (entry) => entry.branch === params.branch && realpath(entry.path) !== resolvedTarget,
    );
    if (inUseElsewhere) {
      return {
        status: "branch_in_use",
        worktree: inUseElsewhere.path,
      };
    }

    // Branch is free — create worktree
    await mkdir(workspaceDir, { recursive: true });
    const add = await git(
      sourceRoot,
      "worktree",
      "add",
      target,
      params.branch,
    );
    if (!add.ok) {
      return {
        status: "error",
        message: `Failed to create worktree: ${add.stderr}`,
      };
    }
    const [inputRepo, headSha, upstream] = await Promise.all([
      getInputRepoFacts(sourceAbs, sourceRoot, cwd, opts.taskRoot),
      getRepoSha(target),
      getUpstream(sourceRoot, params.branch),
    ]);
    return await withBootstrap({
      status: "attached",
      task: identity,
      worktree: target,
      kind: params.slot ? "lane" : "canonical",
      slot: params.slot ?? null,
      branch: params.branch,
      branchSource: "local",
      upstream,
      base: null,
      inputRepo,
      headSha,
    }, target, opts.bootstrap);
  }

  // 5b. A secondary lane based on an existing local branch or local commit SHA
  // (without an explicit remote) needs no remote selection or network fetch.
  let localBaseSha: string | undefined;
  if (params.slot && !params.remote && params.base_ref) {
    const localBaseBranch = await git(
      sourceRoot,
      "show-ref",
      "--verify",
      `refs/heads/${params.base_ref}`,
    );
    if (localBaseBranch.ok) {
      const sha = localBaseBranch.stdout.split(/\s+/)[0];
      if (sha) localBaseSha = sha;
    } else if (/^[0-9a-f]{7,40}$/i.test(params.base_ref)) {
      const localBaseCommit = await git(
        sourceRoot,
        "rev-parse",
        "--verify",
        `${params.base_ref}^{commit}`,
      );
      if (localBaseCommit.ok && localBaseCommit.stdout) {
        localBaseSha = localBaseCommit.stdout;
      }
    }
  }

  let baseSha: string;
  let baseRef: string;

  if (localBaseSha && params.base_ref) {
    baseSha = localBaseSha;
    baseRef = params.base_ref;
  } else {
    // 6. The task branch is absent. Resolve and validate a remote only now;
    // local-only repositories can create directly from an explicit local base.
    const remoteList = await git(sourceRoot, "remote");
    if (!remoteList.ok) {
      return {
        status: "error",
        message: `Failed to list configured remotes: ${remoteList.stderr.trim()}`,
      };
    }
    const remotes = remoteList.stdout.split("\n").filter((r) => r);
    let remote: string | undefined;
    if (params.remote) {
      if (!remotes.includes(params.remote)) {
        return {
          status: "error",
          message: `Unknown remote ${params.remote}; configured remotes: ${remotes.length > 0 ? remotes.join(", ") : "none"}`,
        };
      }
      remote = params.remote;
    } else if (remotes.includes("origin")) {
      remote = "origin";
    } else if (remotes.length === 1) {
      remote = remotes[0];
    } else if (remotes.length > 1) {
      return {
        status: "remote_selection_required",
        remotes,
      };
    } else if (!params.base_ref) {
      return {
        status: "base_selection_required",
        reason:
          "The task branch is absent and the source repository has no remotes; pass an explicit local base_ref.",
        remotes: [],
      };
    }

    // 6b. With a remote, perform one required successful fetch, then resolve
    // against refreshed refs. Fail closed on fetch failure: stale remote refs
    // never materialize a task branch.
    if (remote) {
      const fetchRes = await git(
        sourceRoot,
        "fetch",
        "--prune",
        "--no-prune-tags",
        remote,
      );
      if (!fetchRes.ok) {
        return {
          status: "error",
          message: `Fetch of ${remote} failed; refusing to create task branch from stale refs: ${fetchRes.stderr.trim()}`,
        };
      }
      const remoteRef = await git(
        sourceRoot,
        "show-ref",
        "--verify",
        `refs/remotes/${remote}/${params.branch}`,
      );
      if (remoteRef.ok) {
        const remoteSha = remoteRef.stdout.split(/\s+/)[0];
        await mkdir(workspaceDir, { recursive: true });
        const add = await git(
          sourceRoot,
          "worktree",
          "add",
          "--track",
          "-b",
          params.branch,
          target,
          `${remote}/${params.branch}`,
        );
        if (!add.ok) {
          return {
            status: "error",
            message: `Failed to create worktree from remote: ${add.stderr}`,
          };
        }
        const [inputRepo, headSha] = await Promise.all([
          getInputRepoFacts(sourceAbs, sourceRoot, cwd, opts.taskRoot),
          getRepoSha(target),
        ]);
        return await withBootstrap({
          status: "created_from_remote",
          task: identity,
          worktree: target,
          kind: params.slot ? "lane" : "canonical",
          slot: params.slot ?? null,
          branch: params.branch,
          branchSource: "remote",
          upstream: `${remote}/${params.branch}`,
          remoteSha,
          base: null,
          inputRepo,
          headSha,
        }, target, opts.bootstrap);
      }
    }

    // 6c. The task branch is absent locally and on the selected remote, or the
    // repository is local-only — resolve the requested/default base.
    if (params.base_ref) {
      const baseRes = await git(sourceRoot, "rev-parse", params.base_ref);
      if (!baseRes.ok) {
        return {
          status: "error",
          message: `Invalid base ref: ${params.base_ref}`,
        };
      }
      baseSha = baseRes.stdout;
      baseRef = params.base_ref;
    } else {
      // No explicit base reaches this branch only when a remote was selected.
      // Refs were already refreshed by the required fetch in 6b; base selection
      // must not trigger a second fetch for the same decision.
      if (!remote) {
        return {
          status: "base_selection_required",
          reason:
            "The task branch is absent and the source repository has no remotes; pass an explicit local base_ref.",
          remotes: [],
        };
      }
      // Determine remote default branch
      const symRef = await git(
        sourceRoot,
        "symbolic-ref",
        `refs/remotes/${remote}/HEAD`,
      );
      let remoteDefault = "";
      if (symRef.ok) {
        remoteDefault = symRef.stdout.replace(
          `refs/remotes/${remote}/`,
          "",
        );
      } else {
        // Fallback: git remote show
        const show = await git(sourceRoot, "remote", "show", remote);
        const m = show.stdout.match(/HEAD branch:\s*(\S+)/);
        if (m) remoteDefault = m[1];
      }

      if (!remoteDefault) {
        return {
          status: "error",
          message: `Cannot determine remote default branch for ${remote}`,
        };
      }

      const devRef = await git(
        sourceRoot,
        "show-ref",
        "--verify",
        `refs/remotes/${remote}/develop`,
      );
      if (remoteDefault !== "develop" && devRef.ok) {
        return {
          status: "base_selection_required",
          remoteDefault,
          developExists: true,
        };
      }

      const baseBranch = `${remote}/${remoteDefault}`;
      const baseRes = await git(sourceRoot, "rev-parse", baseBranch);
      if (!baseRes.ok) {
        return {
          status: "error",
          message: `Cannot resolve base branch ${baseBranch}`,
        };
      }
      baseSha = baseRes.stdout;
      baseRef = baseBranch;
    }
  }
  // Create branch from base
  await mkdir(workspaceDir, { recursive: true });
  const add = await git(
    sourceRoot,
    "worktree",
    "add",
    "-b",
    params.branch,
    target,
    baseSha,
  );
  if (!add.ok) {
    return {
      status: "error",
      message: `Failed to create worktree with branch: ${add.stderr}`,
    };
  }
  const [inputRepo, headSha] = await Promise.all([
    getInputRepoFacts(sourceAbs, sourceRoot, cwd, opts.taskRoot),
    getRepoSha(target),
  ]);
  return await withBootstrap({
    status: "created",
    task: identity,
    worktree: target,
    kind: params.slot ? "lane" : "canonical",
    slot: params.slot ?? null,
    branch: params.branch,
    branchSource: "base",
    upstream: null,
    base: { ref: baseRef, sha: baseSha },
    inputRepo,
    headSha,
  }, target, opts.bootstrap);
}

/** Proof that a pre-encoding directory really is the requested task: a linked
 *  worktree of the same source repository, on exactly the requested branch,
 *  registered in that repository's worktree list. */
async function legacyWorkspaceMatches(
  target: string,
  sourceRoot: string,
  branch: string,
): Promise<boolean> {
  if (!isLinkedWorktree(target)) return false;
  if ((await getRepoBranch(target)) !== branch) return false;
  const resolved = realpath(target);
  const list = await getWorktreeList(sourceRoot);
  return list.some(
    (entry) => realpath(entry.path) === resolved && entry.branch === branch,
  );
}

// ─── remove_task_lane ───────────────────────────────────────────────────

export async function removeTaskLane(
  params: { task: string; path: string },
  ctxCwd: string,
  opts: { taskRoot: string },
) {
  const cwd = realpath(ctxCwd);
  const target = realpath(expandPath(params.path, cwd));
  const workspace = realpath(resolveTaskWorkspacePath(params.task, opts.taskRoot));
  const relativeTarget = relative(workspace, target);
  const laneName = basename(target);
  const parsedLane = parseLaneName(laneName);
  const isDirectChild =
    relativeTarget.length > 0 &&
    !relativeTarget.startsWith("..") &&
    !relativeTarget.includes("/") &&
    resolve(workspace, relativeTarget) === target;

  if (!isDirectChild || !parsedLane) {
    return {
      status: "lane_rejected",
      task: params.task,
      path: target,
      reason:
        "Only a secondary lane directly inside the requested managed task workspace can be removed.",
    };
  }

  const repo = parsedLane.repo;
  const slot = parsedLane.slot;
  const root = findGitRoot(target);
  const classification = classifyPath(target, cwd, opts.taskRoot);
  const canonicalPath = join(workspace, repo);
  const linked = new Map<string, LinkedWorktreeFact>();
  if (
    classification === "MANAGED_TASK_WORKTREE" &&
    root === target &&
    isLinkedWorktree(target)
  ) {
    linked.set(laneName, {
      path: target,
      commonDir: await getRepoCommonDir(target),
    });
  }
  if (
    existsSync(canonicalPath) &&
    findGitRoot(canonicalPath) === canonicalPath &&
    isLinkedWorktree(canonicalPath)
  ) {
    linked.set(repo, {
      path: canonicalPath,
      commonDir: await getRepoCommonDir(canonicalPath),
    });
  }
  const identity = laneIdentity(laneName, linked);
  if (
    classification !== "MANAGED_TASK_WORKTREE" ||
    root !== target ||
    identity.kind !== "lane"
  ) {
    return {
      status: "lane_rejected",
      task: params.task,
      repo,
      slot,
      path: target,
      classification,
      reason:
        "The target is not a managed linked secondary lane with a canonical sibling.",
    };
  }

  const facts = await getLaneFacts(params.task, target, slot, repo);
  if (!facts.branch) {
    return {
      status: "lane_rejected",
      ...facts,
      reason: "A secondary lane must have an attached local branch.",
    };
  }
  if (facts.dirty.staged.length > 0 || facts.dirty.unstaged.length > 0) {
    return {
      status: "lane_dirty",
      ...facts,
      reason:
        "Refusing to remove a dirty lane; inspect or commit its changes first.",
    };
  }

  // Ownership guard (mirrors the teardown guard): a lane whose worktree is
  // held by a live (or unverifiable) cross-process owner is never removed
  // from under that owner. A provably-dead record is not a blocker.
  const { describeOwner } = await import("./owner-lock.ts");
  const laneOwner = describeOwner(opts.taskRoot, target);
  if (laneOwner.state === "owned" || laneOwner.state === "unknown" || laneOwner.state === "foreign_host") {
    return {
      status: "owner_active",
      task: params.task,
      path: target,
      owner: laneOwner,
      reason:
        "Refusing to remove a lane whose worktree is held by a RepoOwner that is alive or cannot be proven gone. Wait for that owner to settle (its record is released after the child exits and the final Git check finishes); nothing was removed.",
    };
  }

  const worktrees = await git(target, "worktree", "list", "--porcelain");
  const controlPath = worktrees.ok
    ? parseWorktreePaths(worktrees.stdout).find(
        (path) => realpath(path) !== target,
      )
    : undefined;
  if (!controlPath) {
    return {
      status: "lane_rejected",
      ...facts,
      reason:
        "Cannot find another worktree from which to perform safe lane cleanup.",
    };
  }

  const laneCommonDir = linked.get(laneName)?.commonDir ?? null;
  let laneGitDir: string | null = null;
  try {
    const ptr = resolveCommonDirFromPointer(target, readFileSync(join(target, ".git"), "utf-8"));
    if (ptr.status === "ok") laneGitDir = ptr.gitdir;
  } catch {
    // Fall back to git CLI below.
  }
  if (!laneGitDir) laneGitDir = await getRepoGitDir(target);
  if (laneCommonDir) {
    const writeErr = verifyGitRemovalWritable(
      [{ commonDir: laneCommonDir, gitdir: laneGitDir, worktreePath: target, branch: facts.branch }],
      [workspace],
    );
    if (writeErr) {
      return {
        status: "error",
        task: params.task,
        path: writeErr.path,
        message: writeErr.message,
      };
    }
  }

  const remove = await git(controlPath, "worktree", "remove", target);
  if (!remove.ok) {
    return {
      status: "worktree_remove_failed",
      ...facts,
      reason: remove.stderr,
    };
  }

  const deleteBranch = await git(controlPath, "branch", "-d", facts.branch);
  if (!deleteBranch.ok) {
    return {
      status: "branch_delete_blocked",
      ...facts,
      reason:
        `Worktree removed, but safe branch deletion was refused: ${deleteBranch.stderr}. The branch was not force-deleted.`,
    };
  }

  return {
    status: "removed",
    ...facts,
  };
}

// ─── Pre-flight Git writeability guard ──────────────────────────────────

interface GitRemovalWriteTarget {
  commonDir: string;
  gitdir: string | null;
  worktreePath: string;
  branch: string;
}

function formatFsError(error: unknown): string {
  const err = error as NodeJS.ErrnoException;
  if (err && typeof err.message === "string" && err.message) {
    return err.code && !err.message.startsWith(err.code) ? `${err.code}: ${err.message}` : err.message;
  }
  return String(error);
}

function isExistingDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function probeDirectoryWritable(dir: string): string | null {
  const probe = join(
    dir,
    `.agent-kit-write-probe-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  let fd: number | null = null;
  try {
    fd = openSync(probe, "wx");
    closeSync(fd);
    fd = null;
    unlinkSync(probe);
    return null;
  } catch (error) {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
      try { unlinkSync(probe); } catch {}
    }
    return formatFsError(error);
  }
}

function checkDirectoryAccess(dir: string): string | null {
  try {
    accessSync(dir, fsConstants.W_OK);
    return null;
  } catch (error) {
    return formatFsError(error);
  }
}

/**
 * Verify writeability of Git admin directories (`commonDir`, worktree `gitdir`,
 * `worktrees/`, `refs/heads/...`, `reftable/`) and workspace paths BEFORE the
 * first `git worktree remove`. `git worktree remove` deletes the working tree
 * before unlinking `<commonDir>/worktrees/<id>`, so an `EPERM`/`EACCES` on
 * `.git` (for example inside a terminal sandbox) would otherwise leave a
 * half-deleted worktree and orphaned branch behind.
 */
function verifyGitRemovalWritable(
  targets: readonly GitRemovalWriteTarget[],
  extraProbeDirs: readonly string[],
): { path: string; message: string } | null {
  const probeDirs = new Set<string>();
  const accessDirs = new Set<string>();

  for (const dir of extraProbeDirs) {
    if (dir) probeDirs.add(dir);
  }
  for (const t of targets) {
    probeDirs.add(t.commonDir);
    if (t.gitdir) {
      probeDirs.add(t.gitdir);
      accessDirs.add(dirname(t.gitdir));
      const wtReftable = join(t.gitdir, "reftable");
      if (isExistingDir(wtReftable)) accessDirs.add(wtReftable);
    } else {
      const worktreesDir = join(t.commonDir, "worktrees");
      if (isExistingDir(worktreesDir)) accessDirs.add(worktreesDir);
    }
    // Guard with isExistingDir: Git 2.45+ reftable repos place a regular
    // sentinel file at `<commonDir>/refs/heads`.
    const refsHeads = join(t.commonDir, "refs", "heads");
    if (isExistingDir(refsHeads)) {
      accessDirs.add(refsHeads);
      if (t.branch) {
        let cur = dirname(join(refsHeads, t.branch));
        while (cur.startsWith(refsHeads + "/")) {
          if (isExistingDir(cur)) accessDirs.add(cur);
          const parent = dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
    }
    const reftableDir = join(t.commonDir, "reftable");
    if (isExistingDir(reftableDir)) accessDirs.add(reftableDir);
    accessDirs.add(t.worktreePath);
  }

  // Run zero-write access checks first so an unwritable subdir rejects without touching disk.
  for (const dir of accessDirs) {
    const err = checkDirectoryAccess(dir);
    if (err) {
      return {
        path: dir,
        message: `Refusing removal: cannot write ${dir} (${err}). Nothing was removed.`,
      };
    }
  }
  for (const dir of probeDirs) {
    const err = probeDirectoryWritable(dir);
    if (err) {
      return {
        path: dir,
        message: `Refusing removal: cannot write ${dir} (${err}). Nothing was removed.`,
      };
    }
  }
  return null;
}

// ─── teardown_task_repo ──────────────────────────────────────────────

interface TeardownWorktreeFact {
  name: string;
  path: string;
  branch: string;
  headSha: string;
  upstream: string | null;
  commonDir: string;
  gitdir: string | null;
  dirty: DirtyState;
}

interface TeardownRepoGroup {
  commonDir: string;
  worktrees: TeardownWorktreeFact[];
}

/** Check whether a dirent is a real directory (never following symlinks). */
function isDirentDirectory(
  parentDir: string,
  entry: {
    name: string;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    isFile(): boolean;
    isFIFO(): boolean;
    isSocket(): boolean;
    isBlockDevice(): boolean;
    isCharacterDevice(): boolean;
  },
): boolean {
  if (entry.isDirectory()) return true;
  if (entry.isSymbolicLink() || !couldBeDirOrSymlink(entry)) return false;
  // DT_UNKNOWN fallback (Linux XFS ftype=0, NFS, FUSE): never follow symlinks.
  try {
    return lstatSync(join(parentDir, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

/** Check whether a dirent is a real regular file (never following symlinks). */
function isDirentRegularFile(
  parentDir: string,
  entry: {
    name: string;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    isFile(): boolean;
    isFIFO(): boolean;
    isSocket(): boolean;
    isBlockDevice(): boolean;
    isCharacterDevice(): boolean;
  },
): boolean {
  if (entry.isFile()) return true;
  if (entry.isSymbolicLink() || entry.isDirectory()) return false;
  if (entry.isFIFO() || entry.isSocket() || entry.isBlockDevice() || entry.isCharacterDevice()) {
    return false;
  }
  // DT_UNKNOWN fallback (Linux XFS ftype=0, NFS, FUSE): never follow symlinks.
  try {
    return lstatSync(join(parentDir, entry.name)).isFile();
  } catch {
    return false;
  }
}

function isKnownTaskArtifactFile(name: string): boolean {
  return (
    name === "SPEC.md" ||
    name === "RESEARCH.md" ||
    /^ADR-.+\.md$/.test(name) ||
    (!name.startsWith(".") && name.endsWith(".log") && name.length > 4)
  );
}

function isKnownSpecFile(name: string): boolean {
  return !name.startsWith(".") && name.endsWith(".md") && name.length > 3;
}

/** Check whether a path is a real directory without following symlinks. */
function inspectRealDirectory(p: string): "dir" | "missing" | "other" {
  try {
    return lstatSync(p).isDirectory() ? "dir" : "other";
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "other";
  }
}

/** Enumerate the linked worktrees directly inside a task workspace and
 *  group them by their git common dir, classifying recognized task artifacts
 *  versus unmanaged files/directories that teardown must preserve untouched.
 *  Returns a fail-closed refusal only when the workspace cannot be read or
 *  contains a genuine Git layout hazard (a broken/detached linked worktree
 *  or a git common dir inside the workspace). */
async function collectTeardownFacts(
  workspace: string,
): Promise<
  | {
      ok: true;
      groups: Map<string, TeardownRepoGroup>;
      artifacts: string[];
      preserved: string[];
      hasRemovableSpecsDir: boolean;
    }
  | { ok: false; refusal: Record<string, unknown> }
> {
  const groups = new Map<string, TeardownRepoGroup>();
  const artifacts: string[] = [];
  const preserved: string[] = [];
  const brokenWorktrees: string[] = [];
  const badCommon: string[] = [];
  const linkedCandidates: { name: string; path: string; gitContent: string }[] = [];
  let hasRemovableSpecsDir = false;
  let dirEntries;
  try {
    dirEntries = readdirSync(workspace, { withFileTypes: true });
  } catch (error) {
    return {
      ok: false,
      refusal: {
        status: "workspace_layout_rejected",
        brokenWorktrees: [],
        commonDirInsideWorkspace: [],
        reason: `Refusing teardown: cannot read workspace directory ${workspace}: ${(error as Error).message}`,
      },
    };
  }
  for (const entry of dirEntries) {
    const child = join(workspace, entry.name);
    if (!isDirentDirectory(workspace, entry)) {
      if (isDirentRegularFile(workspace, entry) && isKnownTaskArtifactFile(entry.name)) {
        artifacts.push(entry.name);
      } else {
        preserved.push(entry.name);
      }
      continue;
    }
    const gitPath = join(child, ".git");
    let gitStat: ReturnType<typeof lstatSync> | null = null;
    try {
      // Linked worktrees always have a regular `.git` pointer file; never follow symlinks.
      gitStat = lstatSync(gitPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        // Cannot inspect `.git` (for example an unsearchable 0o000 child dir):
        // fail closed instead of assuming the directory is unmanaged.
        brokenWorktrees.push(entry.name);
        continue;
      }
    }
    if (gitStat !== null) {
      if (gitStat.isFile()) {
        let gitContent: string;
        try {
          gitContent = readFileSync(gitPath, "utf-8");
        } catch {
          brokenWorktrees.push(entry.name);
          continue;
        }
        if (gitContent.startsWith("gitdir:")) {
          linkedCandidates.push({ name: entry.name, path: child, gitContent });
        } else {
          // A regular `.git` file is a linked-worktree pointer (standalone repos use `.git/`):
          // corrupted or truncated pointers must fail closed instead of being skipped.
          brokenWorktrees.push(entry.name);
        }
        continue;
      }
      // Standalone nested repo (`.git/` directory) or non-file `.git` entry (e.g. symlink):
      // preserve untouched and never enter the `specs` artifact branch.
      preserved.push(entry.name);
      continue;
    }
    if (entry.name === "specs") {
      let specEntries;
      try {
        specEntries = readdirSync(child, { withFileTypes: true });
      } catch {
        preserved.push(entry.name);
        continue;
      }
      let specsHasPreserved = false;
      for (const sub of specEntries) {
        if (isDirentRegularFile(child, sub) && isKnownSpecFile(sub.name)) {
          artifacts.push(`specs/${sub.name}`);
        } else {
          preserved.push(`specs/${sub.name}`);
          specsHasPreserved = true;
        }
      }
      if (!specsHasPreserved) {
        hasRemovableSpecsDir = true;
      }
      continue;
    }
    // Unmanaged directory is preserved untouched.
    preserved.push(entry.name);
  }

  const inspected = await Promise.all(
    linkedCandidates.map(async ({ name, path: child, gitContent }) => {
      const ptr = resolveCommonDirFromPointer(child, gitContent);
      const commonDir = ptr.status === "ok" ? ptr.commonDir : await getRepoCommonDir(child);
      const gitdir = ptr.status === "ok" ? ptr.gitdir : await getRepoGitDir(child);
      const facts = await getWorktreeGitFacts(child);
      return { name, path: child, commonDir, gitdir, facts };
    }),
  );

  for (const { name, path: child, commonDir, gitdir, facts } of inspected) {
    if (!facts.branch || !commonDir) {
      brokenWorktrees.push(name);
      continue;
    }
    if (commonDir === workspace || commonDir.startsWith(workspace + "/")) {
      badCommon.push(name);
      continue;
    }
    const group = groups.get(commonDir) ?? { commonDir, worktrees: [] };
    group.worktrees.push({
      name,
      path: child,
      branch: facts.branch,
      headSha: facts.headSha,
      upstream: facts.upstream,
      commonDir,
      gitdir,
      dirty: facts.dirty,
    });
    groups.set(commonDir, group);
  }
  if (brokenWorktrees.length > 0 || badCommon.length > 0) {
    return {
      ok: false,
      refusal: {
        status: "workspace_layout_rejected",
        brokenWorktrees: brokenWorktrees.sort(),
        commonDirInsideWorkspace: badCommon.sort(),
        reason:
          "Refusing teardown: the workspace contains a broken, detached, or unreadable linked worktree or a git common dir inside the workspace. Inspect and resolve it manually; nothing was removed.",
      },
    };
  }
  return {
    ok: true,
    groups,
    artifacts: artifacts.sort(),
    preserved: preserved.sort(),
    hasRemovableSpecsDir,
  };
}

export async function teardownTaskRepo(
  params: { task: string },
  ctxCwd: string,
  opts: {
    taskRoot: string;
    /** Internal option used by `pruneTaskWorkspaces({ include_gone: true })` to allow removing clean, unowned branches whose upstream is `[gone]`. */
    allowUpstreamGone?: boolean;
    /** Internal option used by `pruneTaskWorkspaces` to bind teardown to the exact inspected workspace directory. */
    exactWorkspace?: string;
    /** Internal option used by `pruneTaskWorkspaces` to preserve `prune`'s stricter merge policy during `--apply`. */
    mergeMode?: "teardown" | "prune";
    /** Internal option used by `pruneTaskWorkspaces` to fail closed if worktrees, branches, or HEAD commits moved since inspection. */
    expectedWorktrees?: ReadonlyMap<string, { branch: string; headSha: string }>;
    /** Internal immutable target-SHA patch-id cache reused across sequential `prune --apply` teardowns. */
    patchIdCache?: PatchIdCache;
  },
) {
  // 0. Resolve the workspace: the task identity maps to a directory that
  // must be a DIRECT child of the task root — never the root itself, never
  // outside it (identity traversal like ".." or "a/../../b" resolves to an
  // escape and is refused before anything is inspected).
  if (!params.task.trim()) {
    return { status: "error", message: "Task identity is required." };
  }
  const taskRoot = realpath(opts.taskRoot);
  const workspace = realpath(opts.exactWorkspace ?? resolveTaskWorkspacePath(params.task, taskRoot));
  if (dirname(workspace) !== taskRoot || workspace === taskRoot) {
    return {
      status: "error",
      message: `Refusing task identity ${JSON.stringify(params.task)}: it does not resolve to a workspace directly inside ${taskRoot}`,
    };
  }
  if (!existsSync(workspace)) {
    return {
      status: "error",
      message: `No task workspace for ${JSON.stringify(params.task)} under ${taskRoot}; run task_status to list existing workspaces`,
    };
  }

  // 1. Inventory: all linked worktrees grouped per repo, recognized task artifacts,
  // and unmanaged entries to preserve untouched.
  const inventory = await collectTeardownFacts(workspace);
  if (!inventory.ok) return inventory.refusal;
  const { groups, artifacts, preserved, hasRemovableSpecsDir } = inventory;
  const allWorktrees = [...groups.values()].flatMap((g) => g.worktrees);

  // 1b. Protected-branch guard (symmetric with ensure_task_repo): never delete
  // a default development branch (`main`/`master`/`develop`) checked out inside
  // a task workspace.
  const protectedWorktrees = allWorktrees.filter((w) => PROTECTED_TASK_BRANCHES.has(w.branch));
  if (protectedWorktrees.length > 0) {
    return {
      status: "protected_branch",
      task: params.task,
      workspace,
      branches: protectedWorktrees.map((w) => ({
        name: w.name,
        path: w.path,
        branch: w.branch,
      })),
      reason:
        `Refusing teardown: a worktree is checked out on a protected development branch (${[...PROTECTED_TASK_BRANCHES].join(", ")}). Switch or remove it manually; nothing was removed.`,
    };
  }

  // 1c. Snapshot consistency guard (used by `prune --apply`): fail closed if
  // worktrees were added/removed or any branch/HEAD moved after scan.
  if (opts.expectedWorktrees) {
    const drifted =
      allWorktrees.length !== opts.expectedWorktrees.size ||
      allWorktrees.some((w) => {
        const expected = opts.expectedWorktrees!.get(realpath(w.path));
        return !expected || expected.branch !== w.branch || expected.headSha !== w.headSha;
      });
    if (drifted) {
      return {
        status: "workspace_changed",
        task: params.task,
        workspace,
        reason:
          "Refusing teardown: workspace worktrees, branches, or HEAD commits changed since inspection; rerun prune to inspect the current state.",
      };
    }
  }

  // 2. Dirty guard: no worktree with uncommitted changes is ever removed.
  const dirty = allWorktrees.filter(
    (w) => w.dirty.staged.length > 0 || w.dirty.unstaged.length > 0,
  );
  if (dirty.length > 0) {
    return {
      status: "task_dirty",
      task: params.task,
      workspace,
      dirty: dirty.map((w) => ({
        name: w.name,
        path: w.path,
        branch: w.branch,
        staged: w.dirty.staged,
        unstaged: w.dirty.unstaged,
      })),
      reason:
        "Refusing teardown: a worktree in this task workspace has uncommitted changes. Commit, discard, or move them first; nothing was removed.",
    };
  }

  // 2b. Ownership guard: a worktree with a live (or unverifiable) cross-
  // process owner is never removed from under that owner. A record whose
  // processes are provably dead is not a blocker; it is cleaned up after the
  // removal (see step 6).
  const ownedWorktrees: { name: string; path: string; owner: OwnerView }[] = [];
  for (const w of allWorktrees) {
    const owner = describeOwner(taskRoot, realpath(w.path));
    if (owner.state === "owned" || owner.state === "unknown" || owner.state === "foreign_host") {
      ownedWorktrees.push({ name: w.name, path: w.path, owner });
    }
  }
  if (ownedWorktrees.length > 0) {
    return {
      status: "owner_active",
      task: params.task,
      workspace,
      owners: ownedWorktrees,
      reason:
        "Refusing teardown: a worktree in this task workspace is held by a RepoOwner that is alive or cannot be proven gone. Wait for that owner to settle (its record is released after the child exits and the final Git check finishes), or inspect the owner record; nothing was removed.",
    };
  }

  // 3. branch_in_use guard: a task branch checked out in a worktree OUTSIDE
  // this workspace (typically another session's) must produce a clear
  // refusal — never a silent removal path.
  const inUse: { branch: string; worktree: string }[] = [];
  for (const group of groups.values()) {
    const list = await getWorktreeList(group.commonDir);
    if (list.length === 0) {
      return {
        status: "error",
        message: `Cannot read the worktree registry of ${group.commonDir}; refusing to tear down without it`,
      };
    }
    const ourPaths = new Set(group.worktrees.map((w) => realpath(w.path)));
    for (const entry of list) {
      if (!entry.branch) continue;
      if (ourPaths.has(realpath(entry.path))) continue;
      if (group.worktrees.some((w) => w.branch === entry.branch)) {
        inUse.push({ branch: entry.branch, worktree: entry.path });
      }
    }
  }
  if (inUse.length > 0) {
    return {
      status: "branch_in_use",
      task: params.task,
      workspace,
      branches: inUse,
      reason:
        "Refusing teardown: a task branch is checked out in a worktree outside this task workspace (possibly another session). Coordinate and detach or remove that worktree first; nothing was removed.",
    };
  }

  // 4. Merge guard: every task branch must be proven merged into its upstream
  // (existing) or an integration target via ancestor, squash patch-id match,
  // or per-commit cherry/rebase patch-id match (pure local Git, zero forge API).
  // Refuse up front so a refusal never leaves a partially torn-down workspace behind.
  const unmerged: { repo: string; branch: string; target: string | null }[] = [];
  const mergeProof = new Map<
    string,
    { method: MergeMethod | "upstream_gone"; target: string | null; needsForceDelete: boolean }
  >();
  const checkMode = opts.mergeMode ?? "teardown";
  for (const group of groups.values()) {
    const mergeCtx = await resolveRepoMergeContext(group.commonDir);
    for (const w of group.worktrees) {
      const res = await checkBranchMerged(group.commonDir, w.branch, w.headSha, mergeCtx, {
        mode: checkMode,
        upstream: w.upstream,
        patchIdCache: opts.patchIdCache,
      });
      if (res.merged) {
        mergeProof.set(w.path, {
          method: res.method,
          target: res.target,
          needsForceDelete: res.needsForceDelete,
        });
      } else if (opts.allowUpstreamGone && res.upstreamGone) {
        mergeProof.set(w.path, {
          method: "upstream_gone",
          target: w.upstream,
          needsForceDelete: true,
        });
      } else {
        unmerged.push({ repo: group.commonDir, branch: w.branch, target: res.target });
      }
    }
  }
  if (unmerged.length > 0) {
    return {
      status: "branch_unmerged",
      task: params.task,
      workspace,
      branches: unmerged,
      reason:
        "Refusing teardown: a task branch has commits not contained in its upstream or integration branches (checked via ancestor, squash patch-id, and per-commit patch-id matching). Push, merge, or delete the branch explicitly; nothing was removed.",
    };
  }

  // 4b. Writeability pre-flight: prove Git admin dirs and workspace paths are
  // writable BEFORE calling `git worktree remove` (which deletes the working
  // tree before unlinking `<commonDir>/worktrees/<id>`).
  const extraDirs: string[] = [];
  if (allWorktrees.length > 0 || artifacts.length > 0 || hasRemovableSpecsDir) {
    extraDirs.push(workspace);
  }
  if (preserved.length === 0) {
    extraDirs.push(taskRoot);
  }
  const specsDir = join(workspace, "specs");
  if (artifacts.some((a) => a.startsWith("specs/"))) {
    // Re-verify `specs` is still a real directory before probing writeability so a
    // concurrently swapped symlink can never be probed outside the workspace.
    if (inspectRealDirectory(specsDir) !== "dir") {
      return {
        status: "error",
        task: params.task,
        workspace,
        path: specsDir,
        message: `Refusing removal: ${specsDir} is no longer a real directory. Nothing was removed.`,
      };
    }
    extraDirs.push(specsDir);
  }
  const writeErr =
    allWorktrees.length > 0 || extraDirs.length > 0
      ? verifyGitRemovalWritable(
          allWorktrees.map((w) => ({
            commonDir: w.commonDir,
            gitdir: w.gitdir,
            worktreePath: w.path,
            branch: w.branch,
          })),
          extraDirs,
        )
      : null;
  if (writeErr) {
    return {
      status: "error",
      task: params.task,
      workspace,
      path: writeErr.path,
      message: writeErr.message,
    };
  }

  // 5. Execute per repo: remove that repo's worktrees (non-force), then
  // delete its branches (non-force `-d` for standard ancestors; SHA-verified
  // `-D` only for proven squash/cherry/remote-merged or explicitly authorized
  // upstream-gone branches), then prune stale registrations.
  const tornDown: {
    repo: string;
    worktrees: {
      name: string;
      path: string;
      branch: string;
      headSha: string;
      mergedBy: MergeMethod | "upstream_gone";
      mergedInto: string | null;
    }[];
    branches: string[];
  }[] = [];
  for (const group of groups.values()) {
    for (const w of group.worktrees) {
      const remove = await git(group.commonDir, "worktree", "remove", w.path);
      if (!remove.ok) {
        return {
          status: "worktree_remove_failed",
          task: params.task,
          workspace,
          repo: group.commonDir,
          name: w.name,
          path: w.path,
          reason: remove.stderr,
          note:
            "Partial teardown: earlier worktrees were already removed and the workspace directory was kept. Fix the cause and rerun teardown_task_repo.",
        };
      }
    }
    const deletedBranches: string[] = [];
    for (const w of group.worktrees) {
      const proof = mergeProof.get(w.path)!;
      let del: { ok: boolean; stdout: string; stderr: string };
      if (proof.needsForceDelete) {
        // Re-verify the branch ref still points at the exact inspected SHA before `-D`.
        const curSha = await git(group.commonDir, "rev-parse", "--verify", "--quiet", `refs/heads/${w.branch}`);
        if (!curSha.ok || curSha.stdout !== w.headSha) {
          return {
            status: "branch_delete_blocked",
            task: params.task,
            workspace,
            repo: group.commonDir,
            branch: w.branch,
            deletedBranches,
            reason:
              "Branch HEAD moved during teardown; refusing to force-delete an unverified commit.",
            note:
              "Partial teardown: the branch was not force-deleted and the workspace directory was kept. Inspect, then rerun teardown_task_repo.",
          };
        }
        del = await git(group.commonDir, "branch", "-D", w.branch);
      } else {
        del = await git(group.commonDir, "branch", "-d", w.branch);
      }
      if (!del.ok) {
        return {
          status: "branch_delete_blocked",
          task: params.task,
          workspace,
          repo: group.commonDir,
          branch: w.branch,
          deletedBranches,
          reason: del.stderr,
          note:
            "Partial teardown: the branch was not force-deleted and the workspace directory was kept. Inspect, then rerun teardown_task_repo.",
        };
      }
      deletedBranches.push(w.branch);
    }
    await git(group.commonDir, "worktree", "prune");
    tornDown.push({
      repo: group.commonDir,
      worktrees: group.worktrees.map((w) => {
        const proof = mergeProof.get(w.path)!;
        return {
          name: w.name,
          path: w.path,
          branch: w.branch,
          headSha: w.headSha,
          mergedBy: proof.method,
          mergedInto: proof.target,
        };
      }),
      branches: deletedBranches,
    });
  }

  // 6. Clean ONLY recognized task artifacts and remove empty directories
  // (never recursive `rm -rf`). Unmanaged files, symlinks, and directories
  // stay untouched in the workspace and are reported in `preserved`.
  const removedArtifacts: string[] = [];
  const remainingPreserved = new Set<string>(preserved);
  for (const rel of artifacts) {
    if (rel.startsWith("specs/")) {
      const specsState = inspectRealDirectory(specsDir);
      if (specsState !== "dir") {
        // Never follow a `specs` symlink swapped in after inventory.
        if (specsState === "other") remainingPreserved.add("specs");
        continue;
      }
    }
    const target = join(workspace, rel);
    try {
      // Re-verify regular file immediately before unlink (never follow symlinks).
      if (!lstatSync(target).isFile()) {
        remainingPreserved.add(rel);
        continue;
      }
      unlinkSync(target);
      removedArtifacts.push(rel);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        remainingPreserved.add(rel);
      }
    }
  }
  if (hasRemovableSpecsDir) {
    const specsState = inspectRealDirectory(specsDir);
    if (specsState === "other") {
      remainingPreserved.add("specs");
    } else if (specsState === "dir") {
      try {
        rmdirSync(specsDir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          let recorded = false;
          if (inspectRealDirectory(specsDir) === "dir") {
            try {
              for (const sub of readdirSync(specsDir)) {
                remainingPreserved.add(`specs/${sub}`);
                recorded = true;
              }
            } catch {
              // Fall through to record `"specs"` itself below.
            }
          }
          if (!recorded) {
            remainingPreserved.add("specs");
          }
        }
      }
    }
  }

  let workspaceRemoved = false;
  if (remainingPreserved.size === 0) {
    try {
      rmdirSync(workspace);
      workspaceRemoved = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        workspaceRemoved = true;
      } else {
        try {
          for (const left of readdirSync(workspace)) {
            remainingPreserved.add(left);
          }
        } catch {
          // Leave workspaceRemoved = false.
        }
      }
    }
  }
  // Ownership records of the removed worktrees: provably dead by the guard
  // above, so they carry no ownership anymore.
  for (const w of allWorktrees) removeDeadOwnerRecord(taskRoot, realpath(w.path));

  return {
    status: "torn_down",
    task: params.task,
    workspace,
    workspaceRemoved,
    repos: tornDown,
    artifacts: removedArtifacts.sort(),
    preserved: [...remainingPreserved].sort(),
  };
}

// ─── prune_task_workspaces ──────────────────────────────────────────────

export interface PruneTaskWorkspacesParams {
  /** Execute teardowns when true; dry-run inspection only when false/omitted. */
  apply?: boolean;
  /** Run `git fetch --prune --all` once per unique source repository before evaluating. */
  fetch?: boolean;
  /** Also prune clean, unowned workspaces whose branches have a `[gone]` upstream. */
  include_gone?: boolean;
  /** Optional repository path scope: only workspaces containing a worktree of this repo. */
  path?: string;
}

interface PruneWorktreeSummary {
  name: string;
  path: string;
  branch: string;
  headSha: string;
  upstream: string | null;
  mergedBy?: MergeMethod | "upstream_gone";
  mergedInto?: string | null;
}

interface PruneCandidate {
  key: string;
  identity: string;
  workspace: string;
  category: "merged" | "upstream_gone";
  worktrees: PruneWorktreeSummary[];
  artifacts: string[];
  preserved: string[];
}

interface PruneKept {
  key: string;
  identity: string;
  workspace: string;
  reason:
    | "current_cwd"
    | "layout_rejected"
    | "empty_workspace"
    | "protected_branch"
    | "dirty"
    | "owner_active"
    | "branch_in_use"
    | "unmerged"
    | "worktree_registry_unreadable";
  details?: unknown;
}

const PRUNE_SCAN_CONCURRENCY = 12;
const PRUNE_FETCH_CONCURRENCY = 6;

export async function pruneTaskWorkspaces(
  params: PruneTaskWorkspacesParams,
  ctxCwd: string,
  opts: { taskRoot: string },
) {
  const apply = params.apply === true;
  const doFetch = params.fetch === true;
  const includeGone = params.include_gone === true;
  const taskRoot = realpath(opts.taskRoot);
  const cwd = realpath(ctxCwd);

  let scopeCommonDir: string | null = null;
  if (params.path !== undefined && params.path !== "") {
    const abs = realpath(expandPath(params.path, cwd));
    const root = findGitRoot(abs);
    if (!root) {
      return {
        status: "error",
        message: `Path ${JSON.stringify(params.path)} is not inside a Git repository`,
      };
    }
    scopeCommonDir = await getRepoCommonDir(root);
    if (!scopeCommonDir) {
      return {
        status: "error",
        message: `Cannot resolve common Git directory for ${JSON.stringify(params.path)}`,
      };
    }
  }

  let dirEntries;
  try {
    dirEntries = await readdir(taskRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        status: apply ? "pruned" : "dry_run",
        apply,
        fetch: doFetch,
        include_gone: includeGone,
        summary: {
          scanned: 0,
          eligible: 0,
          merged: 0,
          upstream_gone: 0,
          kept: 0,
          removed: 0,
          failed: 0,
        },
        merged: [],
        upstream_gone: [],
        kept: [],
        removed: [],
        failed: [],
        fetch_errors: [],
      };
    }
    return {
      status: "error",
      message: `Cannot read task root ${taskRoot}: ${(error as Error).message}`,
    };
  }

  const workspaceEntries = dirEntries.filter(
    (entry) => entry.name !== OWNER_DIR_NAME && isDirentDirectory(taskRoot, entry),
  );

  // Read .owners directory once so unowned worktrees skip per-worktree fs reads;
  // non-ENOENT errors stay fail-closed via describeOwner.
  const ownersDir = join(taskRoot, OWNER_DIR_NAME);
  const existingOwnerPathsPromise = readdir(ownersDir).then(
    (files): ReadonlySet<string> | null =>
      new Set(files.filter((f) => f.endsWith(".json")).map((f) => join(ownersDir, f))),
    (err): ReadonlySet<string> | null =>
      (err as NodeJS.ErrnoException)?.code === "ENOENT" ? new Set<string>() : null,
  );

  type InspectedWorkspace =
    | { kind: "skip" }
    | { kind: "kept"; item: PruneKept }
    | {
        kind: "candidate";
        key: string;
        identity: string;
        workspace: string;
        groups: Map<string, TeardownRepoGroup>;
        allWorktrees: TeardownWorktreeFact[];
        artifacts: string[];
        preserved: string[];
      };

  const workspaceMayMatchScope = (workspace: string, targetCommonDir: string): "match" | "fallback" | "none" => {
    let children;
    try {
      children = readdirSync(workspace, { withFileTypes: true });
    } catch {
      return "none";
    }
    let sawFallback = false;
    for (const child of children) {
      if (!isDirentDirectory(workspace, child)) continue;
      const childPath = join(workspace, child.name);
      let gitContent = "";
      try {
        gitContent = readFileSync(join(childPath, ".git"), "utf-8");
      } catch {
        continue;
      }
      if (!gitContent.startsWith("gitdir:")) continue;
      const ptr = resolveCommonDirFromPointer(childPath, gitContent);
      if (ptr.status === "ok" && ptr.commonDir === targetCommonDir) return "match";
      // Keep fallback pointers so collectTeardownFacts can resolve them via git;
      // skip definitively inaccessible pointers (EPERM/ENOENT on unrelated repos).
      if (ptr.status === "fallback") sawFallback = true;
    }
    return sawFallback ? "fallback" : "none";
  };

  const inspected = await mapConcurrent(
    workspaceEntries,
    PRUNE_SCAN_CONCURRENCY,
    async (entry): Promise<InspectedWorkspace> => {
      const key = entry.name;
      const identity = decodeTaskWorkspaceName(key);
      const workspace = realpath(join(taskRoot, key));
      if (dirname(workspace) !== taskRoot || workspace === taskRoot) {
        return { kind: "skip" };
      }
      const scopeMatch = scopeCommonDir ? workspaceMayMatchScope(workspace, scopeCommonDir) : "match";
      if (scopeMatch === "none") {
        return { kind: "skip" };
      }
      if (cwd === workspace || cwd.startsWith(workspace + "/")) {
        return {
          kind: "kept",
          item: { key, identity, workspace, reason: "current_cwd" },
        };
      }
      const inventory = await collectTeardownFacts(workspace);
      if (!inventory.ok) {
        if (scopeCommonDir && scopeMatch !== "match") return { kind: "skip" };
        return {
          kind: "kept",
          item: {
            key,
            identity,
            workspace,
            reason: "layout_rejected",
            details: inventory.refusal,
          },
        };
      }
      const allWorktrees = [...inventory.groups.values()].flatMap((g) => g.worktrees);
      if (allWorktrees.length === 0) {
        if (scopeCommonDir) return { kind: "skip" };
        return {
          kind: "kept",
          item: { key, identity, workspace, reason: "empty_workspace" },
        };
      }
      if (scopeCommonDir && !allWorktrees.some((w) => w.commonDir === scopeCommonDir)) {
        return { kind: "skip" };
      }
      const protectedWts = allWorktrees.filter((w) => PROTECTED_TASK_BRANCHES.has(w.branch));
      if (protectedWts.length > 0) {
        return {
          kind: "kept",
          item: {
            key,
            identity,
            workspace,
            reason: "protected_branch",
            details: protectedWts.map((w) => ({ name: w.name, path: w.path, branch: w.branch })),
          },
        };
      }
      return {
        kind: "candidate",
        key,
        identity,
        workspace,
        groups: inventory.groups,
        allWorktrees,
        artifacts: inventory.artifacts,
        preserved: inventory.preserved,
      };
    },
  );

  const existingOwnerPaths = await existingOwnerPathsPromise;
  const candidateList = inspected.filter(
    (x): x is Extract<InspectedWorkspace, { kind: "candidate" }> => x.kind === "candidate",
  );

  // Unique source repositories referenced by in-scope candidate workspaces.
  const uniqueCommonDirs = [...new Set(candidateList.flatMap((c) => [...c.groups.keys()]))];

  // Optional fetch: once per unique source repository, never failing the whole prune.
  const fetchErrors: { repo: string; error: string }[] = [];
  if (doFetch && uniqueCommonDirs.length > 0) {
    await mapConcurrent(uniqueCommonDirs, PRUNE_FETCH_CONCURRENCY, async (commonDir) => {
      const remotesRes = await git(commonDir, "--no-optional-locks", "remote");
      if (!remotesRes.ok || !remotesRes.stdout.trim()) return;
      const fetched = await git(commonDir, "fetch", "--prune", "--no-prune-tags", "--all");
      if (!fetched.ok) {
        fetchErrors.push({ repo: commonDir, error: fetched.stderr || "fetch failed" });
      }
    });
  }

  // Per-repo merge context & worktree registry caches (fetched once per unique repo).
  const mergeCtxByRepo = new Map<string, RepoMergeContext>();
  const worktreeListByRepo = new Map<string, Awaited<ReturnType<typeof getWorktreeList>>>();
  await mapConcurrent(uniqueCommonDirs, PRUNE_SCAN_CONCURRENCY, async (commonDir) => {
    const [mergeCtx, wtList] = await Promise.all([
      resolveRepoMergeContext(commonDir),
      getWorktreeList(commonDir),
    ]);
    mergeCtxByRepo.set(commonDir, mergeCtx);
    worktreeListByRepo.set(commonDir, wtList);
  });

  const patchIdCache = createPatchIdCache();
  // Precompute common ancestor floors per `(commonDir, targetSha)` so shared
  // patch-id scans only walk commits after the oldest candidate branch point.
  const shasByRepo = new Map<string, string[]>();
  for (const c of candidateList) {
    for (const w of c.allWorktrees) {
      if (!w.headSha) continue;
      const list = shasByRepo.get(w.commonDir);
      if (list) list.push(w.headSha);
      else shasByRepo.set(w.commonDir, [w.headSha]);
    }
  }
  const floorTasks: { commonDir: string; targetSha: string; branchShas: string[] }[] = [];
  for (const [commonDir, mergeCtx] of mergeCtxByRepo) {
    const branchShas = shasByRepo.get(commonDir);
    if (!branchShas || branchShas.length === 0) continue;
    const seen = new Set<string>();
    for (const t of mergeCtx.pruneTargets) {
      if (seen.has(t.sha)) continue;
      seen.add(t.sha);
      floorTasks.push({ commonDir, targetSha: t.sha, branchShas });
    }
  }
  await mapConcurrent(floorTasks, PRUNE_SCAN_CONCURRENCY, async ({ commonDir, targetSha, branchShas }) => {
    const floor = await computePatchScanFloor(commonDir, targetSha, branchShas);
    if (floor) patchIdCache.floors.set(`${commonDir}\0${targetSha}`, floor);
  });

  // Evaluate each workspace in directory order.
  type Evaluated =
    | { kind: "skip" }
    | { kind: "kept"; item: PruneKept }
    | { kind: "candidate"; item: PruneCandidate };

  const evaluated = await mapConcurrent(
    inspected,
    PRUNE_SCAN_CONCURRENCY,
    async (entry): Promise<Evaluated> => {
      if (entry.kind !== "candidate") return entry;
      const { key, identity, workspace, groups, allWorktrees, artifacts, preserved } = entry;

      // 1. Dirty guard.
      const dirty = allWorktrees.filter(
        (w) => w.dirty.staged.length > 0 || w.dirty.unstaged.length > 0,
      );
      if (dirty.length > 0) {
        return {
          kind: "kept",
          item: {
            key,
            identity,
            workspace,
            reason: "dirty",
            details: dirty.map((w) => ({
              name: w.name,
              branch: w.branch,
              staged: w.dirty.staged,
              unstaged: w.dirty.unstaged,
            })),
          },
        };
      }

      // 2. Ownership guard.
      const owned: { name: string; path: string; owner: OwnerView }[] = [];
      for (const w of allWorktrees) {
        const wsReal = realpath(w.path);
        const recPath = ownerRecordPath(taskRoot, wsReal);
        if (existingOwnerPaths !== null && !existingOwnerPaths.has(recPath)) continue;
        const owner = describeOwner(taskRoot, wsReal);
        if (owner.state === "owned" || owner.state === "unknown" || owner.state === "foreign_host") {
          owned.push({ name: w.name, path: w.path, owner });
        }
      }
      if (owned.length > 0) {
        return {
          kind: "kept",
          item: { key, identity, workspace, reason: "owner_active", details: owned },
        };
      }

      // 3. branch_in_use guard.
      const inUse: { branch: string; worktree: string }[] = [];
      for (const group of groups.values()) {
        const list = worktreeListByRepo.get(group.commonDir) ?? [];
        if (list.length === 0) {
          return {
            kind: "kept",
            item: {
              key,
              identity,
              workspace,
              reason: "worktree_registry_unreadable",
              details: { repo: group.commonDir },
            },
          };
        }
        const ourPaths = new Set(group.worktrees.map((w) => realpath(w.path)));
        for (const reg of list) {
          if (!reg.branch) continue;
          if (ourPaths.has(realpath(reg.path))) continue;
          if (group.worktrees.some((w) => w.branch === reg.branch)) {
            inUse.push({ branch: reg.branch, worktree: reg.path });
          }
        }
      }
      if (inUse.length > 0) {
        return {
          kind: "kept",
          item: { key, identity, workspace, reason: "branch_in_use", details: inUse },
        };
      }

      // 4. Pure-Git merge / upstream-gone classification across ALL worktrees of the workspace.
      const wtSummaries: PruneWorktreeSummary[] = [];
      const unmerged: { repo: string; branch: string; upstream: string | null; target: string | null }[] = [];
      let hasGone = false;

      for (const group of groups.values()) {
        const mergeCtx = mergeCtxByRepo.get(group.commonDir)!;
        for (const w of group.worktrees) {
          const check = await checkBranchMerged(group.commonDir, w.branch, w.headSha, mergeCtx, {
            mode: "prune",
            upstream: w.upstream,
            patchIdCache,
          });
          if (check.merged) {
            wtSummaries.push({
              name: w.name,
              path: w.path,
              branch: w.branch,
              headSha: w.headSha,
              upstream: w.upstream,
              mergedBy: check.method,
              mergedInto: check.target,
            });
          } else if (check.upstreamGone) {
            hasGone = true;
            wtSummaries.push({
              name: w.name,
              path: w.path,
              branch: w.branch,
              headSha: w.headSha,
              upstream: w.upstream,
              mergedBy: "upstream_gone",
              mergedInto: w.upstream,
            });
          } else {
            unmerged.push({
              repo: group.commonDir,
              branch: w.branch,
              upstream: w.upstream,
              target: check.target,
            });
          }
        }
      }

      if (unmerged.length > 0) {
        return {
          kind: "kept",
          item: { key, identity, workspace, reason: "unmerged", details: unmerged },
        };
      }

      return {
        kind: "candidate",
        item: {
          key,
          identity,
          workspace,
          category: hasGone ? "upstream_gone" : "merged",
          worktrees: wtSummaries,
          artifacts,
          preserved,
        },
      };
    },
  );

  const merged: PruneCandidate[] = [];
  const upstreamGone: PruneCandidate[] = [];
  const kept: PruneKept[] = [];
  for (const item of evaluated) {
    if (item.kind === "skip") continue;
    if (item.kind === "kept") kept.push(item.item);
    else if (item.item.category === "merged") merged.push(item.item);
    else upstreamGone.push(item.item);
  }

  const eligible = includeGone ? [...merged, ...upstreamGone] : [...merged];
  const removed: {
    key: string;
    identity: string;
    workspace: string;
    workspaceRemoved: boolean;
    category: "merged" | "upstream_gone";
    repos: unknown;
    preserved: string[];
  }[] = [];
  const failed: { key: string; identity: string; workspace: string; category: "merged" | "upstream_gone"; result: Record<string, unknown> }[] = [];

  if (apply) {
    // Execute teardowns sequentially so deletions sharing a commonDir never race on packed-refs/index locks.
    for (const candidate of eligible) {
      const expectedWorktrees = new Map(
        candidate.worktrees.map((w) => [realpath(w.path), { branch: w.branch, headSha: w.headSha }]),
      );
      const res = await teardownTaskRepo({ task: candidate.identity }, cwd, {
        taskRoot,
        allowUpstreamGone: candidate.category === "upstream_gone",
        exactWorkspace: candidate.workspace,
        mergeMode: "prune",
        expectedWorktrees,
        patchIdCache,
      });
      if (res.status === "torn_down") {
        const done = res as {
          repos: unknown;
          workspaceRemoved?: boolean;
          preserved?: string[];
        };
        removed.push({
          key: candidate.key,
          identity: candidate.identity,
          workspace: candidate.workspace,
          workspaceRemoved: done.workspaceRemoved === true,
          category: candidate.category,
          repos: done.repos,
          preserved: done.preserved ?? [],
        });
      } else {
        failed.push({
          key: candidate.key,
          identity: candidate.identity,
          workspace: candidate.workspace,
          category: candidate.category,
          result: res,
        });
      }
    }
  }

  const scanned = merged.length + upstreamGone.length + kept.length;
  return {
    status: apply ? "pruned" : "dry_run",
    apply,
    fetch: doFetch,
    include_gone: includeGone,
    summary: {
      scanned,
      eligible: eligible.length,
      merged: merged.length,
      upstream_gone: upstreamGone.length,
      kept: kept.length,
      removed: removed.length,
      failed: failed.length,
    },
    merged,
    upstream_gone: upstreamGone,
    kept,
    removed,
    failed,
    fetch_errors: fetchErrors,
  };
}

// ─── checkpoint_commit ──────────────────────────────────────────────────

/** The created commit's file set as Git reports it (empty for an unreadable
 *  state, which the comparison below then fails closed on). The exact SHA is
 *  passed in, never HEAD: the postcondition must be bound to the immutable
 *  commit being reported, even if the worktree moves on. */
async function commitFiles(repoRoot: string, commitSha: string): Promise<string[]> {
  const r = await git(
    repoRoot,
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "-r",
    "--root",
    // A merge commit has two parents; its own change set is the diff
    // against the first parent. Without this Git prints nothing for merges
    // (verified on git 2.47) and the scope postcondition would reject a
    // legitimate merge.
    "--diff-merges=first-parent",
    commitSha,
  );
  return r.ok ? r.stdout.split("\n").filter((f) => f) : [];
}

/** Postcondition for every successful commit: the created commit's file set
 *  must equal the intended paths. Pre-commit hooks may adjust the index they
 *  run against and Git commits that adjusted index (verified on git 2.47:
 *  even `commit --only` picks up hook-staged files), so the scope can only
 *  be proven after the commit exists — read from the exact reported SHA.
 *  Fail closed: report the fact; the model decides the repair — no automatic
 *  history rewrite. Returns the mismatch result, or null when exact. */
async function commitScopeResult(
  repoRoot: string,
  commitSha: string,
  intended: string[],
): Promise<
  | null
  | {
      status: "commit_scope_mismatch";
      commit: string;
      intended: string[];
      actual: string[];
      reason: string;
    }
> {
  const actual = await commitFiles(repoRoot, commitSha);
  const same =
    actual.length === intended.length &&
    [...actual].sort().join("\n") === [...intended].sort().join("\n");
  if (same) return null;
  return {
    status: "commit_scope_mismatch",
    commit: commitSha,
    intended: [...intended].sort(),
    actual: [...actual].sort(),
    reason:
      "The created commit file set differs from the intended path set (typically a pre-commit hook staging extra files or dropping intended ones). The commit exists; inspect it and decide the repair (e.g. revert it). Nothing was rewritten automatically.",
  };
}

export interface DeferredHookEvidence {
  blocker_kind: "external_prerequisite" | "external_availability";
  failed_hook: string;
  failed_step_command: string;
  failure_reason: string;
  staged_tree: string;
  manual_checks: { command: string; result: string }[];
  remaining_gap: string;
}

export async function checkpointCommit(
  params: {
    repo: string;
    paths: string[];
    message: string;
    allow_primary?: boolean;
    deferred_hook?: DeferredHookEvidence;
  },
  ctxCwd: string,
  opts: { taskRoot: string },
) {
  // 1. Classify repo (canonicalize cwd to avoid symlink mismatches)
  const cwd = realpath(ctxCwd);
  const repoAbs = expandPath(params.repo, cwd);
  const classification = classifyPath(repoAbs, cwd, opts.taskRoot);
  const repoRoot = realpath(findGitRoot(repoAbs) ?? repoAbs);

  if (classification === "PRIMARY_CHECKOUT" && !params.allow_primary) {
    return {
      status: "primary_commit_blocked",
      reason: `Refusing to commit to primary checkout ${repoRoot}. Use allow_primary=true or commit to a task worktree instead.`,
    };
  }

  // 2. Verify all paths resolve inside repoRoot
  const offenders: string[] = [];
  const resolvedPaths: string[] = [];
  for (const p of params.paths) {
    // Paths are repo-scoped: relative entries resolve against the repo
    // root, not the session cwd — `repo` may live in another directory.
    const abs = p.startsWith("/") ? p : p.startsWith("~") ? expandPath(p, cwd) : resolve(repoRoot, p);
    const resolved = resolve(abs);
    if (!resolved.startsWith(repoRoot + "/") && resolved !== repoRoot) {
      offenders.push(p);
    } else {
      resolvedPaths.push(resolved);
    }
  }
  if (offenders.length > 0) {
    return {
      status: "path_outside_repo",
      offenders,
    };
  }

  // 3. Secret check
  const { isSecretPath } = await import("./guard.ts");
  const secrets: string[] = [];
  for (const p of resolvedPaths) {
    if (isSecretPath(p)) secrets.push(p);
  }
  if (secrets.length > 0) {
    return {
      status: "secret_path_rejected",
      offenders: secrets,
    };
  }

  // 4. Pre-staged check
  const cached = await git(repoRoot, "diff", "--cached", "--name-only");
  if (cached.ok && cached.stdout) {
    const existingStaged = new Set(
      cached.stdout.split("\n").filter((f) => f),
    );
    const intendedSet = new Set(
      resolvedPaths.map((p) => relative(repoRoot, p)),
    );
    // A staged SUBSET is allowed (idempotent retry, partial pre-staging):
    // staging below adds the remaining intended paths, so the commit's file
    // set is still exactly `intended`. Only an outside path is ambiguous —
    // it would silently broaden the commit.
    const different = [...existingStaged].some((f) => !intendedSet.has(f));
    if (different) {
      return {
        status: "ambiguous_staged",
        staged: [...existingStaged],
        intended: [...intendedSet],
      };
    }
  }

  // 5. Stage exactly the intended paths
  const relPaths = resolvedPaths.map((p) => relative(repoRoot, p));
  // -A is defensive: it stages a deleted intended path as a deletion for
  // path states where plain `git add <path>` rejects it. It is not required
  // for the ordinary case — modern Git stages deletions with plain `add` too.
  const stage = await git(repoRoot, "add", "-A", "--", ...relPaths);
  if (!stage.ok) {
    return {
      status: "error",
      message: `Failed to stage files: ${stage.stderr}`,
    };
  }

  // 6. Commit (hooks run normally)
  let commit = await git(repoRoot, "commit", "-m", params.message);

  // 7. Hook-modified retry: some hooks rewrite the files they inspect
  // (formatters, import sorting). Re-stage only the intended paths and
  // retry the normal hooked commit once before any failure handling.
  if (!commit.ok) {
    const diffCheck = await git(repoRoot, "diff", "--name-only");
    if (diffCheck.ok && diffCheck.stdout) {
      const modifiedFiles = new Set(diffCheck.stdout.split("\n"));
      const needsRestage = relPaths.some((p) => modifiedFiles.has(p));
      if (needsRestage) {
        await git(repoRoot, "add", "-A", "--", ...relPaths);
        commit = await git(repoRoot, "commit", "-m", params.message);
      }
    }
  }
  if (!commit.ok) {
    const failureOutput = `${commit.stderr}\n${commit.stdout}`;
    if (!params.deferred_hook) {
      const finalTreeSha = (await git(repoRoot, "write-tree")).stdout.trim();
      return {
        status: "commit_failed",
        stderr: commit.stderr,
        staged_tree: finalTreeSha,
        deferred_hook_hint:
          "If and only if this hook failure is caused by an external prerequisite that cannot be satisfied at this task stage (e.g. an unpublished same-task dependency) — not by a code-validation failure — retry checkpoint_commit with deferred_hook evidence naming the failing step and passing this staged_tree value verbatim.",
      };
    }
    const d = params.deferred_hook;
    // Evidence is bound to the exact final staged tree of the failed
    // attempt (after any hook-induced restage). A tree mismatch means
    // the verified contents are not the contents being committed.
    const finalTreeSha = (await git(repoRoot, "write-tree")).stdout.trim();
    const evidenceTreeMatches =
      finalTreeSha !== "" && d.staged_tree.trim() === finalTreeSha;
    const evidenceMatches =
      d.failed_step_command.trim().length > 0 &&
      failureOutput.includes(d.failed_step_command);
    const checksComplete =
      d.failed_hook.trim().length > 0 &&
      d.failure_reason.trim().length > 0 &&
      d.remaining_gap.trim().length > 0 &&
      d.manual_checks.length > 0 &&
      d.manual_checks.every(
        (c) =>
          c.command.trim().length > 0 &&
          DEFERRED_PASS_RESULTS[c.result.trim().toLowerCase()] === true,
      );
    if (!evidenceTreeMatches || !evidenceMatches || !checksComplete) {
      return {
        status: "deferred_hook_rejected",
        evidenceTreeMatches,
        evidenceMatches,
        checksComplete,
        reason:
          "Deferred hook verification requires a current hook failure, evidence bound to the exact staged tree being committed, and manual checks with machine-readable pass results. Fix the failure or escalate instead of bypassing.",
      };
    }
    const bypass = await git(repoRoot, "commit", "--no-verify", "-m", params.message);
    if (!bypass.ok) {
      return {
        status: "error",
        message: `Deferred hook commit failed: ${bypass.stderr}`,
      };
    }
    const deferredLog = await git(repoRoot, "log", "-1", "--format=%H");
    const deferredScope = await commitScopeResult(repoRoot, deferredLog.stdout, relPaths);
    if (deferredScope) return deferredScope;
    return {
      status: "committed_with_deferred_hook",
      commit: deferredLog.stdout,
      branch: await getRepoBranch(repoRoot),
      files: relPaths,
      failed_hook: d.failed_hook,
      failure_reason: d.failure_reason,
      manual_checks: d.manual_checks,
      remaining_gap: d.remaining_gap,
      note:
        "Do not report this repository fully verified. Re-run the deferred check once the prerequisite is available (a pass closes the gap); surface the gap in any MR or task report.",
    };
  }

  if (!commit.ok) {
    return {
      status: "commit_failed",
      stderr: commit.stderr,
    };
  }

  // 8. Verify: scope postcondition first, then the worktree state.
  const log = await git(repoRoot, "log", "-1", "--format=%H");
  const [scopeResult, status, branch] = await Promise.all([
    commitScopeResult(repoRoot, log.stdout, relPaths),
    git(repoRoot, "status", "--porcelain"),
    getRepoBranch(repoRoot),
  ]);
  if (scopeResult) return scopeResult;
  const remainingDirty = status.ok
    ? status.stdout
      ? status.stdout.split("\n")
      : []
    : [];

  return {
    status: "committed",
    commit: log.stdout,
    branch,
    files: relPaths,
    remainingDirty,
  };
}
