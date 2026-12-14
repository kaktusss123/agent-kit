/**
 * task-workspace core — path classification, git facts, workspace scanning.
 *
 * Host-independent: node/fs + git CLI only. Every function that depends on
 * the task workspace root receives it explicitly; no host-specific default
 * or environment lookup lives here.
 */
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  decodeTaskWorkspaceName,
  encodeTaskWorkspaceName,
  joinTaskWorkspaceName,
  percentTaskWorkspaceName,
  taskWorkspaceLayout,
} from "./workspace-path.ts";
import { describeOwner, OWNER_DIR_NAME, ownerRecordPath, type OwnerView } from "./owner-lock.ts";
import { realpath } from "./realpath.ts";
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, realpath as realpathAsync, stat as statAsync } from "node:fs/promises";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { Readable } from "node:stream";
import type {
  DirtyState,
  FactsScope,
  InputRepoFacts,
  LinkedWorktreeFact,
  ManagedRepoStatus,
  PathClassification,
  WorktreeGitFacts,
} from "./types.ts";

export { realpath } from "./realpath.ts";

/** Resolved git executable path injected by host bindings (keeps this core
 *  module env-free while avoiding macOS libuv PATH-lookup serialization). */
let configuredGitExecutable = "git";

export function setGitExecutable(executable: string | null | undefined): void {
  configuredGitExecutable = executable && executable.trim() ? executable : "git";
}

export function getGitExecutable(): string {
  return configuredGitExecutable;
}

function streamText(stream: Readable): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  stream.on("error", reject);
  return promise;
}

// Host-neutral git runner: node child_process,
// async so long operations (fetch) never block the host event loop.
export async function git(
  cwd: string,
  ...args: string[]
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const proc = spawn(configuredGitExecutable, ["-C", cwd, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = Promise.withResolvers<number>();
  proc.on("error", exited.reject);
  proc.on("close", (code) => exited.resolve(code ?? -1));
  const [stdout, stderr, exitCode] = await Promise.all([
    streamText(proc.stdout),
    streamText(proc.stderr),
    exited.promise,
  ]);
  return { ok: exitCode === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}



export function expandPath(p: string, cwd: string): string {
  if (p.startsWith("~")) return join(homedir(), p.slice(1));
  if (!p.startsWith("/")) return join(cwd, p);
  return p;
}


export function findGitRoot(start: string): string | null {
  let dir = start;
  while (true) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = join(dir, "..");
    if (parent === dir) return null;
    dir = parent;
  }
}


export function isLinkedWorktree(repoRoot: string): boolean {
  try {
    const content = readFileSync(join(repoRoot, ".git"), "utf-8");
    return content.startsWith("gitdir:");
  } catch {
    return false;
  }
}


export function underTaskRoot(p: string, taskRoot: string): boolean {
  return p.startsWith(taskRoot + "/") || p === taskRoot;
}


const TEMPORARY_ROOT_RE = /^\/(?:private\/)?tmp(?:\/|$)/;

export function isTemporaryPath(p: string): boolean {
  return TEMPORARY_ROOT_RE.test(realpath(p));
}

export function isGitMetadataPath(root: string, target: string): boolean {
  const gitDir = join(root, ".git");
  return target === gitDir || target.startsWith(gitDir + "/");
}
function hasSymlinkComponent(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith("../")) return true;
  let current = root;
  for (const part of rel.split("/")) {
    if (!part) continue;
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      // Missing path components cannot contain a symlink at this point.
      break;
    }
  }
  return false;
}


function literalPathspec(root: string, target: string): string {
  return `./${relative(root, target)}`;
}
// check-ignore rejects the global --literal-pathspecs option, so prefixing the
// path with ./ prevents a leading :(...) from being parsed as pathspec magic.

function isTrackedPath(root: string, target: string): boolean {
  const proc = spawnSync(
    configuredGitExecutable,
    [
      "--literal-pathspecs",
      "-C",
      root,
      "ls-files",
      "--error-unmatch",
      "--",
      literalPathspec(root, target),
    ],
    { encoding: "utf8" },
  );
  return proc.status === 0;
}

function isGitIgnoredPath(root: string, target: string): boolean {
  const proc = spawnSync(
    configuredGitExecutable,
    ["-C", root, "check-ignore", "--quiet", "--no-index", "--", literalPathspec(root, target)],
    { encoding: "utf8" },
  );
  // Only Git's explicit "ignored" result authorizes the escape hatch.
  // Errors and non-ignored paths remain blocked.
  return proc.status === 0;
}

export function isAllowedIgnoredPrimaryPath(root: string, target: string): boolean {
  if (isGitMetadataPath(root, target)) return false;
  if (hasSymlinkComponent(root, target)) return false;
  if (!isGitIgnoredPath(root, target)) return false;
  return !isTrackedPath(root, target);
}


export function classifyPath(p: string, cwd: string, taskRoot: string): PathClassification {
  const expanded = expandPath(p, cwd);
  let abs = expanded;
  try {
    abs = realpath(expanded);
  } catch {
    // Target may not exist yet (e.g. a brand-new file); classify the
    // expanded path instead of throwing out of a guard.
  }
  const root = findGitRoot(abs);
  if (!root) return "OUTSIDE_GIT";
  if (underTaskRoot(root, taskRoot)) return "MANAGED_TASK_WORKTREE";
  if (isLinkedWorktree(root)) return "OTHER_LINKED_WORKTREE";
  return "PRIMARY_CHECKOUT";
}



export async function getRepoBranch(repoRoot: string): Promise<string> {
  const r = await git(repoRoot, "branch", "--show-current");
  return r.ok ? r.stdout : "";
}

/** Explicit HEAD facts for projections that must not fake a branch: detached
 *  HEAD is reported directly, and a failed read is `available: false` so
 *  callers never render an unknown state as a clean known one. `branch` is
 *  empty on detached HEAD and whenever the read failed. */
export interface HeadFacts {
  available: boolean;
  branch: string;
  detached: boolean;
  sha: string | null;
}

export async function getHeadFacts(repoRoot: string): Promise<HeadFacts> {
  const abbrev = await git(repoRoot, "rev-parse", "--abbrev-ref", "HEAD");
  const sha = await git(repoRoot, "rev-parse", "HEAD");
  const available = abbrev.ok && sha.ok;
  const detached = available && abbrev.stdout === "HEAD";
  return {
    available,
    branch: available && !detached ? abbrev.stdout : "",
    detached,
    sha: available ? sha.stdout : null,
  };
}

export async function getRepoSha(repoRoot: string): Promise<string> {
  const r = await git(repoRoot, "rev-parse", "HEAD");
  return r.ok ? r.stdout : "";
}
export async function getUpstream(repoRoot: string, branch: string): Promise<string | null> {
  const r = await git(
    repoRoot,
    "for-each-ref",
    "--format=%(upstream:short)",
    `refs/heads/${branch}`,
  );
  const out = r.ok ? r.stdout.trim() : "";
  return out || null;
}

export async function getSourceDirty(
  sourceRoot: string,
): Promise<DirtyState> {
  // porcelain v2: lines start with a token ("1 ", "? "), never a bare status
  // column — immune to the whitespace-trimming inside git().
  const r = await git(sourceRoot, "status", "--porcelain=v2", "--no-renames");
  if (!r.ok) return { staged: [], unstaged: [] };
  return parseDirtyStatus(r.stdout);
}

/** Parse `git status --porcelain=v2 --no-renames` output; the single
 *  definition of the dirty-state shape (staged = index differs from HEAD,
 *  unstaged = worktree/index differs, untracked counts as unstaged; lists
 *  are capped). Trailing "\t<origPath>" rename fields cannot occur because
 *  --no-renames is always passed with this format. */
export function parseDirtyStatus(stdout: string): DirtyState {
  const staged: string[] = [];
  const unstaged: string[] = [];
  const push = (xy: string, path: string): void => {
    if (xy[0] !== ".") staged.push(path);
    if (xy[1] !== ".") unstaged.push(path);
  };
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    if (line.startsWith("# ")) continue; // --branch header lines, not entries
    if (line.startsWith("? ")) {
      // Untracked files are dirt too — the typical manual-change case.
      unstaged.push(line.slice(2));
      continue;
    }
    if (line.startsWith("! ")) continue; // ignored files are not dirt
    // "1 XY sub mH mI mW hH hI <path>" / "u XY sub m1 m2 m3 mW h1 h2 h3 <path>"
    const fields = line.split(" ");
    if (fields[0] === "1" && fields.length >= 9) {
      push(fields[1]!, fields.slice(8).join(" "));
    } else if (fields[0] === "u" && fields.length >= 11) {
      push(fields[1]!, fields.slice(10).join(" "));
    }
  }
  return {
    staged: staged.slice(0, 50),
    unstaged: unstaged.slice(0, 50),
  };
}

/** Branch, HEAD, upstream and dirty state from ONE git process (a scan of
 *  many worktrees is dominated by process spawn cost). `--no-ahead-behind`
 *  skips the commit walk the facts never use. A failed read degrades to
 *  empty facts, as the separate per-fact reads always did. */
export async function getWorktreeGitFacts(worktree: string): Promise<WorktreeGitFacts> {
  const r = await git(
    worktree,
    "--no-optional-locks",
    "status",
    "--porcelain=v2",
    "--branch",
    "--no-renames",
    "--no-ahead-behind",
  );
  if (!r.ok) return { branch: "", headSha: "", upstream: null, dirty: { staged: [], unstaged: [] } };
  return parseBranchStatus(r.stdout);
}

/** Parse `git status --porcelain=v2 --branch --no-renames`. The headers keep
 *  the conventions of the per-fact reads: `branch.head (detached)` → "" (like
 *  `branch --show-current`), `branch.oid (initial)` → "" (unborn HEAD, like a
 *  failed `rev-parse HEAD`), and `branch.upstream` is the short upstream name
 *  (like `%(upstream:short)`), still reported when the remote branch is gone
 *  because it reflects configuration, not the remote-tracking ref. Detached
 *  HEAD has no upstream (null). */
export function parseBranchStatus(stdout: string): WorktreeGitFacts {
  let branch = "";
  let headSha = "";
  let upstream: string | null = null;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("# ")) continue;
    const space = line.indexOf(" ", 2);
    if (space < 0) continue;
    const key = line.slice(2, space);
    const value = line.slice(space + 1);
    if (key === "branch.oid") headSha = value === "(initial)" ? "" : value;
    else if (key === "branch.head") branch = value === "(detached)" ? "" : value;
    else if (key === "branch.upstream") upstream = value || null;
  }
  return { branch, headSha, upstream, dirty: parseDirtyStatus(stdout) };
}


export async function getInputRepoFacts(
  inputPath: string,
  gitRoot: string,
  cwd: string,
  taskRoot: string,
): Promise<InputRepoFacts> {
  const facts = await getWorktreeGitFacts(gitRoot);
  return {
    inputPath,
    gitRoot,
    classification: classifyPath(inputPath, cwd, taskRoot),
    branch: facts.branch,
    headSha: facts.headSha,
    dirty: facts.dirty,
  };
}


/**
 * Directory of one task identity under the task root. The mapping is the
 * reversible encoding of ./workspace-path: distinct identities always get
 * distinct directories (`feat/a_b` and `feat/a/b` no longer share one), and
 * an identity without escaped characters keeps its historical name.
 *
 * This is the creation target; existing workspaces in an older spelling are
 * found by {@link resolveTaskWorkspacePath}, never migrated into this one.
 */
export function taskWorkspacePath(task: string, taskRoot: string): string {
  return joinTaskWorkspaceName(taskRoot, encodeTaskWorkspaceName(task));
}

/**
 * Path the previous (`%`-escape) encoding used for the same identity. Present
 * only while such a directory can exist, so never a creation target; callers
 * must prove the Git branch before reusing it.
 */
export function percentTaskWorkspacePath(task: string, taskRoot: string): string | null {
  const percent = taskWorkspaceLayout(task).percentDirectory;
  return percent === null ? null : joinTaskWorkspaceName(taskRoot, percent);
}

/**
 * Path the oldest layout used for the same identity (`/` → `_`). Present only
 * while such a directory can exist, so never a creation target; callers must
 * prove the Git branch before reusing it.
 */
export function legacyTaskWorkspacePath(task: string, taskRoot: string): string | null {
  const legacy = taskWorkspaceLayout(task).legacyDirectory;
  return legacy === null ? null : joinTaskWorkspaceName(taskRoot, legacy);
}

/**
 * Existing workspace directory for a task identity, searched in the order the
 * layouts were deployed: current (`~`), previous (`%`), oldest (`_`), else the
 * current directory as the creation target. Never renames or moves anything.
 */
export function resolveTaskWorkspacePath(task: string, taskRoot: string): string {
  const current = taskWorkspacePath(task, taskRoot);
  if (existsSync(current)) return current;
  for (const older of [
    percentTaskWorkspacePath(task, taskRoot),
    legacyTaskWorkspacePath(task, taskRoot),
  ]) {
    if (older && existsSync(older)) return older;
  }
  return current;
}

/** Identity behind a workspace directory name (see ./workspace-path). */
export function taskWorkspaceIdentity(directoryName: string): string {
  return decodeTaskWorkspaceName(directoryName);
}

export function parseWorktreePaths(output: string): string[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

export interface WorktreeListEntry {
  path: string;
  head: string;
  /** Checked-out local branch (short name), or null when detached. */
  branch: string | null;
}

/** Parsed `git worktree list --porcelain`; empty when the repo dir cannot
 *  be read (callers treat that as a refusal, not as "no worktrees"). */
export async function getWorktreeList(repoDir: string): Promise<WorktreeListEntry[]> {
  const r = await git(repoDir, "worktree", "list", "--porcelain");
  if (!r.ok) return [];
  const entries: WorktreeListEntry[] = [];
  let current: WorktreeListEntry | null = null;
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: line.slice("worktree ".length), head: "", branch: null };
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace("refs/heads/", "");
    }
  }
  if (current) entries.push(current);
  return entries;
}


export async function getRepoCommonDir(repoRoot: string): Promise<string | null> {
  const result = await git(repoRoot, "rev-parse", "--git-common-dir");
  return result.ok && result.stdout
    ? realpath(resolve(repoRoot, result.stdout))
    : null;
}

/** Strip the trailing line terminators Git itself strips from pointer files. */
function pointerValue(content: string): string {
  return content.replace(/[\r\n]+$/, "");
}

type PointerCommonDirResult =
  | { status: "ok"; commonDir: string; gitdir: string }
  | { status: "inaccessible" }
  | { status: "fallback" };

const DEFINITIVE_POINTER_ERRORS = new Set(["ENOENT", "ENOTDIR", "EPERM", "EACCES"]);

function parseGitdirTarget(gitFileContent: string): string | null {
  const pointer = pointerValue(gitFileContent);
  if (!pointer.startsWith("gitdir: ")) return null;
  const target = pointer.slice("gitdir: ".length);
  return target && !target.includes("\n") ? target : null;
}

function cachedRealpath(target: string, cache?: Map<string, Promise<string>>): Promise<string> {
  if (!cache) return realpathAsync(target);
  let pending = cache.get(target);
  if (!pending) {
    pending = realpathAsync(target);
    // Avoid caching unhandled rejections as noisy globals; callers handle rejection.
    pending.catch(() => {});
    cache.set(target, pending);
  }
  return pending;
}

async function resolveCommonDirFromPointerAsync(
  worktree: string,
  gitFileContent: string,
  realpathCache?: Map<string, Promise<string>>,
): Promise<PointerCommonDirResult> {
  const target = parseGitdirTarget(gitFileContent);
  if (!target) return { status: "fallback" };
  try {
    const gitdir = isAbsolute(target)
      ? target
      : resolve(await cachedRealpath(worktree, realpathCache), target);
    const realGitdir = await cachedRealpath(gitdir, realpathCache);
    const [headRes, commondirRes] = await Promise.all([
      statAsync(join(realGitdir, "HEAD")).then(
        () => ({ ok: true as const }),
        (error) => ({ ok: false as const, code: (error as NodeJS.ErrnoException).code }),
      ),
      readFile(join(realGitdir, "commondir"), "utf-8").then(
        (text) => ({ ok: true as const, value: pointerValue(text) }),
        (error) => ({ ok: false as const, code: (error as NodeJS.ErrnoException).code }),
      ),
    ]);
    if (!headRes.ok) {
      return headRes.code && DEFINITIVE_POINTER_ERRORS.has(headRes.code)
        ? { status: "inaccessible" }
        : { status: "fallback" };
    }
    let common = realGitdir;
    if (commondirRes.ok) {
      if (!commondirRes.value || commondirRes.value.includes("\n")) return { status: "fallback" };
      common = resolve(realGitdir, commondirRes.value);
    } else if (commondirRes.code !== "ENOENT") {
      return commondirRes.code && DEFINITIVE_POINTER_ERRORS.has(commondirRes.code)
        ? { status: "inaccessible" }
        : { status: "fallback" };
    }
    return { status: "ok", commonDir: await cachedRealpath(common, realpathCache), gitdir: realGitdir };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code && DEFINITIVE_POINTER_ERRORS.has(code)
      ? { status: "inaccessible" }
      : { status: "fallback" };
  }
}

/** Fast branch + commonDir lookup for a repository root directly from `.git`
 *  metadata, falling back to spawning git only for unusual layouts. */
export async function getRepoRootSummary(
  repoRoot: string,
): Promise<{ branch: string; commonDir: string | null; isLinked: boolean }> {
  const dotGit = join(repoRoot, ".git");
  try {
    const st = await statAsync(dotGit);
    if (st.isDirectory()) {
      const [realDotGit, headRaw, commondirCode] = await Promise.all([
        realpathAsync(dotGit),
        readFile(join(dotGit, "HEAD"), "utf-8").catch(() => null),
        statAsync(join(dotGit, "commondir")).then(
          () => "EXISTS" as const,
          (error) => (error as NodeJS.ErrnoException).code ?? "ERR",
        ),
      ]);
      // Only trust `.git` as its own commonDir when HEAD exists and no commondir file overrides it.
      const branch = headRaw !== null ? parseHeadBranch(headRaw) : null;
      const directCommonDir = headRaw !== null && commondirCode === "ENOENT" ? realDotGit : null;
      const [resolvedBranch, commonDir] = await Promise.all([
        branch !== null ? Promise.resolve(branch) : getRepoBranch(repoRoot),
        directCommonDir !== null ? Promise.resolve(directCommonDir) : getRepoCommonDir(repoRoot),
      ]);
      return { branch: resolvedBranch, commonDir, isLinked: false };
    }
    if (st.isFile()) {
      const gitContent = await readFile(dotGit, "utf-8");
      const ptr = await resolveCommonDirFromPointerAsync(repoRoot, gitContent);
      if (ptr.status === "ok") {
        const headRaw = await readFile(join(ptr.gitdir, "HEAD"), "utf-8").catch(() => null);
        const branch = headRaw !== null ? parseHeadBranch(headRaw) : null;
        return {
          branch: branch ?? (await getRepoBranch(repoRoot)),
          commonDir: ptr.commonDir,
          isLinked: true,
        };
      }
    }
  } catch {
    // Fall through to git CLI fallback.
  }
  const [branch, commonDir] = await Promise.all([
    getRepoBranch(repoRoot),
    getRepoCommonDir(repoRoot),
  ]);
  return { branch, commonDir, isLinked: isLinkedWorktree(repoRoot) };
}

function parseHeadBranch(raw: string): string | null {
  const line = pointerValue(raw);
  if (line.startsWith("ref: refs/heads/")) {
    const name = line.slice("ref: refs/heads/".length);
    // Git 2.45+ reftable repositories write a `.invalid` stub into `.git/HEAD`.
    return name && name !== ".invalid" ? name : null;
  }
  if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(line)) return "";
  return null;
}

function resolveCommonDirFromPointer(worktree: string, gitFileContent: string): PointerCommonDirResult {
  const target = parseGitdirTarget(gitFileContent);
  if (!target) return { status: "fallback" };
  try {
    // Skip realpathSync(worktree) when the pointer is already absolute (the common case).
    const gitdir = isAbsolute(target) ? target : resolve(realpathSync(worktree), target);
    const realGitdir = realpathSync(gitdir);
    try {
      statSync(join(realGitdir, "HEAD"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code && DEFINITIVE_POINTER_ERRORS.has(code)
        ? { status: "inaccessible" }
        : { status: "fallback" };
    }
    let common = realGitdir;
    let commondir: string | null = null;
    try {
      commondir = pointerValue(readFileSync(join(realGitdir, "commondir"), "utf-8"));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        return code && DEFINITIVE_POINTER_ERRORS.has(code)
          ? { status: "inaccessible" }
          : { status: "fallback" };
      }
    }
    if (commondir !== null) {
      if (!commondir || commondir.includes("\n")) return { status: "fallback" };
      common = resolve(realGitdir, commondir);
    }
    return { status: "ok", commonDir: realpathSync(common), gitdir: realGitdir };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code && DEFINITIVE_POINTER_ERRORS.has(code)
      ? { status: "inaccessible" }
      : { status: "fallback" };
  }
}

/**
 * Realpath common Git dir of a linked worktree, read from its pointer files
 * the way Git resolves them, without spawning git: `<worktree>/.git` holds
 * `gitdir: <path>` (relative to the worktree), and `<gitdir>/commondir`
 * (relative to the gitdir) names the shared dir; without that file the
 * gitdir is its own common dir. Null when anything is missing or malformed,
 * so the caller can fall back to asking Git.
 */
export function commonDirFromPointer(worktree: string, gitFileContent: string): string | null {
  const res = resolveCommonDirFromPointer(worktree, gitFileContent);
  return res.status === "ok" ? res.commonDir : null;
}

export function parseLaneName(name: string): { repo: string; slot: string } | null {
  const marker = name.lastIndexOf("__");
  if (marker <= 0 || marker === name.length - 2) return null;
  return { repo: name.slice(0, marker), slot: name.slice(marker + 2) };
}

export function laneIdentity(
  name: string,
  linked: Map<string, LinkedWorktreeFact>,
): {
  kind: "canonical" | "lane";
  slot: string | null;
  repo: string;
} {
  const parsed = parseLaneName(name);
  const current = linked.get(name);
  const canonical = parsed ? linked.get(parsed.repo) : undefined;
  if (
    parsed &&
    current?.commonDir &&
    canonical?.commonDir &&
    current.commonDir === canonical.commonDir
  ) {
    return { kind: "lane", slot: parsed.slot, repo: parsed.repo };
  }
  return { kind: "canonical", slot: null, repo: name };
}
export async function getLaneFacts(
  task: string,
  path: string,
  slot: string,
  repo: string,
): Promise<{
  task: string;
  repo: string;
  slot: string;
  path: string;
  branch: string;
  headSha: string;
  upstream: string | null;
  dirty: DirtyState;
}> {
  return { task, repo, slot, path, ...(await getWorktreeGitFacts(path)) };
}



interface DiscoveredWorktree {
  name: string;
  path: string;
  commonDir: string | null;
  inaccessible: boolean;
}

/** True when a Dirent is a directory, symlink, or DT_UNKNOWN (on Linux XFS
 *  ftype=0, NFS, or FUSE mounts where every `is*()` method returns false). */
function couldBeDirOrSymlink(entry: {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isFile(): boolean;
  isFIFO(): boolean;
  isSocket(): boolean;
  isBlockDevice(): boolean;
  isCharacterDevice(): boolean;
}): boolean {
  return (
    entry.isDirectory() ||
    entry.isSymbolicLink() ||
    (!entry.isFile() &&
      !entry.isFIFO() &&
      !entry.isSocket() &&
      !entry.isBlockDevice() &&
      !entry.isCharacterDevice())
  );
}

async function discoverWorkspaceContents(
  wsPath: string,
  options: {
    strict?: boolean;
    collectArtifacts?: boolean;
    realpathCache?: Map<string, Promise<string>>;
  } = {},
): Promise<{ linked: DiscoveredWorktree[]; artifacts: string[] }> {
  let entries;
  try {
    entries = await readdir(wsPath, { withFileTypes: true });
  } catch (error) {
    if (!options.strict || (error as NodeJS.ErrnoException).code === "ENOENT") {
      return { linked: [], artifacts: [] };
    }
    throw error;
  }

  const artifacts: string[] = [];
  if (options.collectArtifacts) {
    for (const entry of entries) {
      const name = entry.name;
      if (name.endsWith(".md") || name.endsWith(".json") || name.endsWith(".txt")) {
        artifacts.push(name);
      }
    }
  }

  const candidates = entries.filter(couldBeDirOrSymlink);
  const resolved = await Promise.all(
    candidates.map(async (entry): Promise<DiscoveredWorktree | null> => {
      const subPath = join(wsPath, entry.name);
      let gitContent: string;
      try {
        gitContent = await readFile(join(subPath, ".git"), "utf-8");
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!options.strict || code === "ENOENT" || code === "ENOTDIR") return null;
        throw error;
      }
      if (!gitContent.startsWith("gitdir:")) return null;
      try {
        const ptr = await resolveCommonDirFromPointerAsync(subPath, gitContent, options.realpathCache);
        if (ptr.status === "ok") {
          return { name: entry.name, path: subPath, commonDir: ptr.commonDir, inaccessible: false };
        }
        if (ptr.status === "inaccessible") {
          // A gitdir failing with EPERM/EACCES/ENOENT cannot succeed in a child git either.
          return { name: entry.name, path: subPath, commonDir: null, inaccessible: true };
        }
        return {
          name: entry.name,
          path: subPath,
          commonDir: await getRepoCommonDir(subPath),
          inaccessible: false,
        };
      } catch (error) {
        if (options.strict) throw error;
        return null;
      }
    }),
  );

  const linked: DiscoveredWorktree[] = [];
  for (const item of resolved) {
    if (item) linked.push(item);
  }
  return { linked, artifacts };
}

/** Linked worktrees directly inside one workspace directory: entries whose
 *  `.git` is a gitdir pointer file, with their resolved common dir. The
 *  single repo-set definition shared by the global catalog scan
 *  (scanTaskWorkspaces) and the single-workspace current-task projection
 *  (readWorkspaceRepos in ./current). */
export async function linkedWorktreeFacts(
  wsPath: string,
  options: { strict?: boolean } = {},
): Promise<{ name: string; path: string; commonDir: string | null }[]> {
  const { linked } = await discoverWorkspaceContents(wsPath, options);
  return linked.map(({ name, path, commonDir }) => ({ name, path, commonDir }));
}

/** Ownership view of one worktree; skips per-worktree fs reads when
 *  `<taskRoot>/.owners` was read cleanly and has no matching record file. */
function scanOwnerFast(
  taskRoot: string,
  workspace: string,
  existingOwnerPaths: ReadonlySet<string> | null,
): OwnerView {
  const recordPath = ownerRecordPath(taskRoot, workspace);
  if (existingOwnerPaths !== null && !existingOwnerPaths.has(recordPath)) {
    return { state: "free", workspace, recordPath };
  }
  try {
    return describeOwner(taskRoot, workspace);
  } catch (error) {
    return {
      state: "unknown",
      workspace,
      recordPath: "",
      problem: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface ScannedTaskWorkspace {
  workspace: string;
  /** Workspace directory name (as task_status has always reported it). */
  key: string;
  /** Directory name; the pre-encoding identity for old workspaces. */
  task: string;
  /**
   * Task identity decoded from the directory name. Both escape spellings
   * (`~2F`, then `%2F`) are inverted here; a directory written by the oldest
   * flattening is reported as its own name, which is the only identity that
   * name can honestly claim.
   */
  identity: string;
  repos: ManagedRepoStatus[];
  artifacts: string[];
}

/** Concurrent worktree probes in one scan. Each probe is one single-threaded
 *  read-only git status process; 12 overlaps spawn/I/O without APFS thrashing. */
const SCAN_CONCURRENCY = 12;
const DISCOVER_CONCURRENCY = 16;

const EMPTY_WORKTREE_FACTS: WorktreeGitFacts = {
  branch: "",
  headSha: "",
  upstream: null,
  dirty: { staged: [], unstaged: [] },
};

/** Bounded async concurrency pool for pipelined worktree probes. */
function createLimiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolveSlot) => queue.push(resolveSlot));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

/** `fn` over `items` with at most `limit` in flight; results keep input order. */
async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Every managed task workspace with its linked worktrees, in directory
 * listing order. Git facts (branch, HEAD, upstream, dirty) are collected
 * only for worktrees inside `factsScope`: all of them, or those whose common
 * Git dir equals the given one. Other worktrees are still listed with their
 * identity and owner, marked `facts: "omitted"`.
 */
export async function scanTaskWorkspaces(
  taskRoot: string,
  options: { factsScope?: FactsScope } = {},
): Promise<ScannedTaskWorkspace[]> {
  const scope = options.factsScope ?? "all";
  let entries;
  try {
    entries = await readdir(taskRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  // Read .owners directory once instead of per-worktree ENOENT probes;
  // non-ENOENT errors fall back to describeOwner (fail-closed `unknown`).
  const ownersDir = join(taskRoot, OWNER_DIR_NAME);
  const ownersDirPromise = readdir(ownersDir).then(
    (files): ReadonlySet<string> | null =>
      new Set(files.filter((f) => f.endsWith(".json")).map((f) => join(ownersDir, f))),
    (err): ReadonlySet<string> | null =>
      (err as NodeJS.ErrnoException)?.code === "ENOENT" ? new Set<string>() : null,
  );

  const inScope = (commonDir: string | null): boolean =>
    scope === "all" || commonDir === scope.commonDir;
  const realpathCache = new Map<string, Promise<string>>();
  const probeLimit = createLimiter(SCAN_CONCURRENCY);
  const probePromises = new Map<string, Promise<WorktreeGitFacts>>();
  const factsByPath = new Map<string, WorktreeGitFacts>();

  const workspaceEntries = entries.filter(
    (entry) => couldBeDirOrSymlink(entry) && entry.name !== OWNER_DIR_NAME,
  );
  // Pipeline discovery and git status probing: each in-scope accessible worktree
  // starts probing as soon as its workspace is discovered, while preserving exact
  // directory listing order in the returned array.
  const discovered = await mapConcurrent(workspaceEntries, DISCOVER_CONCURRENCY, async (entry) => {
    const wsPath = join(taskRoot, entry.name);
    const { linked, artifacts } = await discoverWorkspaceContents(wsPath, {
      collectArtifacts: true,
      realpathCache,
    });
    for (const f of linked) {
      if (!inScope(f.commonDir)) continue;
      if (f.inaccessible) {
        factsByPath.set(f.path, {
          ...EMPTY_WORKTREE_FACTS,
          dirty: { staged: [], unstaged: [] },
        });
      } else if (!probePromises.has(f.path)) {
        probePromises.set(
          f.path,
          probeLimit(() => getWorktreeGitFacts(f.path)),
        );
      }
    }
    return { entry: entry.name, wsPath, linkedList: linked, artifacts };
  });

  const [existingOwnerPaths] = await Promise.all([
    ownersDirPromise,
    Promise.all(
      [...probePromises.entries()].map(async ([wtPath, promise]) => {
        factsByPath.set(wtPath, await promise);
      }),
    ),
  ]);

  const workspaces: ScannedTaskWorkspace[] = [];
  for (const item of discovered) {
    if (item.linkedList.length === 0) continue;
    const linked = new Map<string, LinkedWorktreeFact>(
      item.linkedList.map((f) => [f.name, { path: f.path, commonDir: f.commonDir }]),
    );
    const repos: ManagedRepoStatus[] = [];
    for (const [sub, worktree] of linked) {
      const identity = laneIdentity(sub, linked);
      const base = {
        name: sub,
        path: worktree.path,
        kind: identity.kind,
        slot: identity.slot,
        classification: "MANAGED_TASK_WORKTREE" as const,
      };
      const facts = factsByPath.get(worktree.path);
      const owner = scanOwnerFast(taskRoot, worktree.path, existingOwnerPaths);
      repos.push(
        facts
          ? { ...base, facts: "full", ...facts, owner }
          : { ...base, facts: "omitted", owner },
      );
    }

    workspaces.push({
      workspace: item.wsPath,
      key: item.entry,
      task: item.entry,
      identity: decodeTaskWorkspaceName(item.entry),
      repos,
      artifacts: item.artifacts,
    });
  }

  return workspaces;
}



function formatManagedHint(managed: string[]): string | null {
  if (managed.length === 0) return null;
  if (managed.length === 1) return managed[0]!;
  const shown = managed.slice(0, 8).join("\n  ");
  return `\n  ${shown}${managed.length > 8 ? `\n  … (${managed.length} managed worktrees total)` : ""}`;
}

/** Fast path: read `<root>/.git/worktrees/<id>/gitdir` files directly without
 *  spawning git. Returns null to signal fallback to `git worktree list`. */
function managedWorktreesFromAdminDir(root: string, taskRoot: string): string[] | null {
  if (isLinkedWorktree(root)) return null;
  const worktreesDir = join(root, ".git", "worktrees");
  let entries: string[];
  try {
    entries = readdirSync(worktreesDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    return null;
  }
  if (entries.length === 0) return [];
  entries.sort();
  const managed: string[] = [];
  for (const entry of entries) {
    const entryDir = join(worktreesDir, entry);
    let raw: string;
    try {
      raw = readFileSync(join(entryDir, "gitdir"), "utf8");
    } catch {
      return null;
    }
    const target = pointerValue(raw);
    if (!target || target.includes("\n")) return null;
    const gitFile = isAbsolute(target) ? target : resolve(entryDir, target);
    if (!gitFile.endsWith("/.git")) return null;
    const wt = realpath(gitFile.slice(0, -"/.git".length));
    if (underTaskRoot(wt, taskRoot)) managed.push(wt);
  }
  return managed;
}

/** Managed worktrees of the SAME repository that a blocked primary-checkout
 *  mutation should be redirected to: all of them when several exist, none
 *  invented when there are none. */
export function managedWorktreeHint(root: string, taskRoot: string): string | null {
  const direct = managedWorktreesFromAdminDir(root, taskRoot);
  if (direct !== null) return formatManagedHint(direct);
  const proc = spawnSync(configuredGitExecutable, ["-C", root, "worktree", "list", "--porcelain"], {
    encoding: "utf8",
  });
  if (proc.status !== 0) return null;
  const managed: string[] = [];
  for (const line of proc.stdout.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const wt = line.slice("worktree ".length);
    if (underTaskRoot(wt, taskRoot)) managed.push(wt);
  }
  return formatManagedHint(managed);
}

