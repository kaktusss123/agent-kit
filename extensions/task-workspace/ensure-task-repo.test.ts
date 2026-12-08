/**
 * ensure_task_repo protected-branch tests: default development branches
 * (main, master, develop) are refused as task branches — canonical and lane
 * calls alike — before any worktree is created or branch state is changed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after as afterAll, describe, test } from "node:test";
import { expect } from "../../tests/support/expect.ts";
import { ensureTaskRepo } from "./flows.ts";

let rootDir: string | null = null;

function tempDir(prefix: string): string {
  rootDir ??= mkdtempSync(join(tmpdir(), "ensure-protected-"));
  const dir = join(rootDir, prefix + "-" + Math.random().toString(36).slice(2, 8));
  mkdirSync(dir, { recursive: true });
  return dir;
}

afterAll(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

function sh(cwd: string, ...cmd: string[]): string {
  return execFileSync(cmd[0], cmd.slice(1), { cwd, encoding: "utf8" }).trim();
}

/** Source repo, optionally with a bare origin, and its primary checkout off `main`. */
function makeSourceRepo(
  name: string,
  options?: { withRemote?: boolean },
): { source: string; remote: string; taskRoot: string } {
  const base = tempDir(name);
  const source = join(base, "src");
  const remote = join(base, "origin.git");
  const taskRoot = join(base, "tasks");
  mkdirSync(source, { recursive: true });
  if (options?.withRemote !== false) sh(base, "git", "init", "-q", "--bare", "origin.git");
  sh(source, "git", "init", "-q", "-b", "main");
  sh(source, "git", "config", "user.email", "test@example.invalid");
  sh(source, "git", "config", "user.name", "Test");
  writeFileSync(join(source, "README.md"), "init\n");
  sh(source, "git", "add", "-A");
  sh(source, "git", "commit", "-qm", "init");
  if (options?.withRemote !== false) {
    sh(source, "git", "remote", "add", "origin", remote);
    sh(source, "git", "push", "-q", "-u", "origin", "main");
    sh(remote, "git", "symbolic-ref", "HEAD", "refs/heads/main");
  }
  sh(source, "git", "checkout", "-qb", "side-work");
  return { source, remote, taskRoot };
}

function publishRemoteCommit(
  remote: string,
  branch: string,
  fileName: string,
  createBranch = false,
): string {
  const base = tempDir("publisher");
  const publisher = join(base, "repo");
  sh(base, "git", "clone", "-q", remote, "repo");
  sh(publisher, "git", "config", "user.email", "publisher@example.invalid");
  sh(publisher, "git", "config", "user.name", "Publisher");
  if (createBranch) sh(publisher, "git", "checkout", "-qb", branch, "origin/main");
  else sh(publisher, "git", "checkout", "-q", branch);
  writeFileSync(join(publisher, fileName), `${branch}\n`);
  sh(publisher, "git", "add", fileName);
  sh(publisher, "git", "commit", "-qm", `update ${branch}`);
  const sha = sh(publisher, "git", "rev-parse", "HEAD");
  sh(publisher, "git", "push", "-q", "origin", branch);
  return sha;
}

function worktreeCount(source: string): number {
  return sh(source, "git", "worktree", "list").split("\n").length;
}

describe("ensure_task_repo local-only repositories", () => {
  test("attaches an existing local task branch without resolving a remote", async () => {
    const { source, taskRoot } = makeSourceRepo("local-branch", { withRemote: false });
    sh(source, "git", "branch", "feat/local-task", "main");

    const r = await ensureTaskRepo(
      { branch: "feat/local-task", source_path: source },
      source,
      { taskRoot },
    );

    expect(r.status).toBe("attached");
    expect((r as { branchSource: string }).branchSource).toBe("local");
    expect(sh(source, "git", "remote")).toBe("");
  });

  test("requires an explicit local base when the task branch and remotes are absent", async () => {
    const { source, taskRoot } = makeSourceRepo("local-no-base", { withRemote: false });
    const before = worktreeCount(source);

    const r = await ensureTaskRepo(
      { branch: "feat/local-task", source_path: source },
      source,
      { taskRoot },
    );

    expect(r.status).toBe("base_selection_required");
    expect(String((r as { reason: string }).reason)).toContain("no remotes");
    expect(worktreeCount(source)).toBe(before);
    expect(sh(source, "git", "branch", "--list", "feat/local-task")).toBe("");
    expect(existsSync(taskRoot) ? readdirSync(taskRoot) : []).toEqual([]);
  });

  test("creates a task worktree from an explicit local base without fetching", async () => {
    const { source, taskRoot } = makeSourceRepo("local-base", { withRemote: false });
    const baseSha = sh(source, "git", "rev-parse", "main");

    const r = await ensureTaskRepo(
      { branch: "feat/local-task", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );

    expect(r.status).toBe("created");
    expect((r as { base: { ref: string; sha: string } }).base).toEqual({ ref: "main", sha: baseSha });
    expect((r as { headSha: string }).headSha).toBe(baseSha);
    expect(sh(source, "git", "remote")).toBe("");
  });

  test("rejects an unknown explicit remote before fetch or mutation", async () => {
    const { source, taskRoot } = makeSourceRepo("unknown-remote");
    const before = worktreeCount(source);

    const r = await ensureTaskRepo(
      { branch: "feat/missing", source_path: source, remote: "upstream" },
      source,
      { taskRoot },
    );

    expect(r.status).toBe("error");
    expect(String((r as { message: string }).message)).toContain("Unknown remote upstream");
    expect(String((r as { message: string }).message)).toContain("origin");
    expect(worktreeCount(source)).toBe(before);
    expect(sh(source, "git", "branch", "--list", "feat/missing")).toBe("");
    expect(existsSync(taskRoot) ? readdirSync(taskRoot) : []).toEqual([]);
  });
});

describe("ensure_task_repo remote-backed repositories", () => {
  test("fetches and tracks a task branch that exists only on origin", async () => {
    const { source, remote, taskRoot } = makeSourceRepo("remote-branch");
    const branch = "feat/remote-task";
    const expectedSha = publishRemoteCommit(remote, branch, "remote-task.txt", true);
    expect(sh(source, "git", "branch", "--list", branch)).toBe("");
    expect(sh(source, "git", "branch", "-r", "--list", `origin/${branch}`)).toBe("");

    const r = await ensureTaskRepo({ branch, source_path: source }, source, { taskRoot });

    expect(r.status).toBe("created_from_remote");
    expect((r as { remoteSha: string }).remoteSha).toBe(expectedSha);
    expect((r as { headSha: string }).headSha).toBe(expectedSha);
    expect((r as { upstream: string }).upstream).toBe(`origin/${branch}`);
    const worktree = (r as { worktree: string }).worktree;
    expect(sh(worktree, "git", "rev-parse", "HEAD")).toBe(expectedSha);
    expect(sh(worktree, "git", "rev-parse", "--abbrev-ref", "@{upstream}")).toBe(
      `origin/${branch}`,
    );
  });

  test("creates an absent task branch from the refreshed remote default", async () => {
    const { source, remote, taskRoot } = makeSourceRepo("remote-default");
    const staleSha = sh(source, "git", "rev-parse", "origin/main");
    const expectedSha = publishRemoteCommit(remote, "main", "remote-main.txt");
    expect(expectedSha).not.toBe(staleSha);

    const r = await ensureTaskRepo(
      { branch: "feat/from-default", source_path: source },
      source,
      { taskRoot },
    );

    expect(r.status).toBe("created");
    expect((r as { base: { ref: string; sha: string } }).base).toEqual({
      ref: "origin/main",
      sha: expectedSha,
    });
    expect((r as { headSha: string }).headSha).toBe(expectedSha);
    expect(sh(source, "git", "rev-parse", "origin/main")).toBe(expectedSha);
  });
});

describe("ensure_task_repo protected branches", () => {
  for (const branch of ["main", "master", "develop"]) {
    test(`refuses ${branch} as a canonical task branch`, async () => {
      const { source, taskRoot } = makeSourceRepo("prot-" + branch);
      const before = worktreeCount(source);

      const r = await ensureTaskRepo({ branch, source_path: source }, source, { taskRoot });

      expect(r.status).toBe("error");
      expect((r as { message: string }).message).toContain("task branch");
      expect((r as { message: string }).message).toContain(branch);
      // Nothing was created or changed before the refusal.
      expect(worktreeCount(source)).toBe(before);
      expect(existsSync(taskRoot) ? readdirSync(taskRoot) : []).toEqual([]);
    });
  }

  test("refuses a protected branch as a secondary lane branch", async () => {
    const { source, taskRoot } = makeSourceRepo("prot-lane");
    sh(source, "git", "branch", "feat/canonical", "main");
    const canonical = await ensureTaskRepo(
      { branch: "feat/canonical", source_path: source },
      source,
      { taskRoot },
    );
    expect(canonical.status).toBe("attached");
    const before = worktreeCount(source);

    const r = await ensureTaskRepo(
      { branch: "develop", source_path: source, task: "feat/canonical", slot: "backport" },
      source,
      { taskRoot },
    );

    expect(r.status).toBe("error");
    expect((r as { message: string }).message).toContain("task branch");
    expect(worktreeCount(source)).toBe(before);
  });

  test("a normal task branch still works", async () => {
    const { source, taskRoot } = makeSourceRepo("normal");
    sh(source, "git", "branch", "feat/normal-task", "main");

    const r = await ensureTaskRepo(
      { branch: "feat/normal-task", source_path: source },
      source,
      { taskRoot },
    );

    expect(r.status).toBe("attached");
    expect((r as { branch: string }).branch).toBe("feat/normal-task");
    expect((r as { worktree: string }).worktree.startsWith(taskRoot)).toBe(true);
  });

  test("refusal covers names that merely contain a protected name (exact match only)", async () => {
    const { source, taskRoot } = makeSourceRepo("prefix");
    sh(source, "git", "branch", "develop-2", "main");

    const r = await ensureTaskRepo({ branch: "develop-2", source_path: source }, source, {
      taskRoot,
    });

    expect(r.status).toBe("attached");
  });
});

describe("ensure_task_repo local secondary lanes", () => {
  test("creates a secondary lane from a local canonical task branch without fetching (unreachable remote)", async () => {
    const { source, taskRoot } = makeSourceRepo("lane-local-broken-remote");
    sh(source, "git", "branch", "feat/canonical", "main");
    const canonical = await ensureTaskRepo(
      { branch: "feat/canonical", source_path: source },
      source,
      { taskRoot },
    );
    expect(canonical.status).toBe("attached");
    const canonicalWorktree = (canonical as { worktree: string }).worktree;
    writeFileSync(join(canonicalWorktree, "canonical.txt"), "slice base\n");
    sh(canonicalWorktree, "git", "add", "canonical.txt");
    sh(canonicalWorktree, "git", "commit", "-qm", "canonical base");
    const canonicalSha = sh(canonicalWorktree, "git", "rev-parse", "HEAD");

    // Break origin so any git fetch attempt would fail closed.
    sh(source, "git", "remote", "set-url", "origin", "/nonexistent/unreachable-origin.git");

    const lane = await ensureTaskRepo(
      {
        branch: "feat/canonical-slice-a",
        source_path: source,
        task: "feat/canonical",
        slot: "slice-a",
        base_ref: "feat/canonical",
      },
      source,
      { taskRoot },
    );

    expect(lane.status).toBe("created");
    expect((lane as { kind: string }).kind).toBe("lane");
    expect((lane as { slot: string }).slot).toBe("slice-a");
    expect((lane as { branchSource: string }).branchSource).toBe("base");
    expect((lane as { upstream: string | null }).upstream).toBe(null);
    expect((lane as { base: { ref: string; sha: string } }).base).toEqual({
      ref: "feat/canonical",
      sha: canonicalSha,
    });
    expect((lane as { headSha: string }).headSha).toBe(canonicalSha);
  });

  test("creates a secondary lane from a local branch without remote selection in a multi-remote repo", async () => {
    const { source, taskRoot } = makeSourceRepo("lane-local-multi-remote", { withRemote: false });
    sh(source, "git", "remote", "add", "upstream", "/nonexistent/upstream.git");
    sh(source, "git", "remote", "add", "fork", "/nonexistent/fork.git");
    sh(source, "git", "branch", "feat/canonical", "main");
    const canonical = await ensureTaskRepo(
      { branch: "feat/canonical", source_path: source },
      source,
      { taskRoot },
    );
    expect(canonical.status).toBe("attached");
    const canonicalSha = sh(source, "git", "rev-parse", "feat/canonical");

    const lane = await ensureTaskRepo(
      {
        branch: "feat/canonical-slice-b",
        source_path: source,
        task: "feat/canonical",
        slot: "slice-b",
        base_ref: "feat/canonical",
      },
      source,
      { taskRoot },
    );

    expect(lane.status).toBe("created");
    expect((lane as { kind: string }).kind).toBe("lane");
    expect((lane as { slot: string }).slot).toBe("slice-b");
    expect((lane as { base: { ref: string; sha: string } }).base).toEqual({
      ref: "feat/canonical",
      sha: canonicalSha,
    });
    expect((lane as { headSha: string }).headSha).toBe(canonicalSha);
  });

  test("creates a secondary lane from an existing local commit SHA without fetching", async () => {
    const { source, taskRoot } = makeSourceRepo("lane-local-sha");
    sh(source, "git", "branch", "feat/canonical", "main");
    const canonical = await ensureTaskRepo(
      { branch: "feat/canonical", source_path: source },
      source,
      { taskRoot },
    );
    expect(canonical.status).toBe("attached");
    const fullSha = sh(source, "git", "rev-parse", "feat/canonical");
    const shortSha = fullSha.slice(0, 10);

    // Break origin so any fetch attempt would fail.
    sh(source, "git", "remote", "set-url", "origin", "/nonexistent/unreachable-origin.git");

    const laneFull = await ensureTaskRepo(
      {
        branch: "feat/canonical-sha-full",
        source_path: source,
        task: "feat/canonical",
        slot: "sha-full",
        base_ref: fullSha,
      },
      source,
      { taskRoot },
    );
    expect(laneFull.status).toBe("created");
    expect((laneFull as { base: { ref: string; sha: string } }).base).toEqual({
      ref: fullSha,
      sha: fullSha,
    });
    expect((laneFull as { headSha: string }).headSha).toBe(fullSha);

    const laneShort = await ensureTaskRepo(
      {
        branch: "feat/canonical-sha-short",
        source_path: source,
        task: "feat/canonical",
        slot: "sha-short",
        base_ref: shortSha,
      },
      source,
      { taskRoot },
    );
    expect(laneShort.status).toBe("created");
    expect((laneShort as { base: { ref: string; sha: string } }).base).toEqual({
      ref: shortSha,
      sha: fullSha,
    });
    expect((laneShort as { headSha: string }).headSha).toBe(fullSha);
  });

  test("secondary lane with an explicit remote still validates and fetches", async () => {
    const { source, taskRoot } = makeSourceRepo("lane-explicit-remote");
    sh(source, "git", "branch", "feat/canonical", "main");
    const canonical = await ensureTaskRepo(
      { branch: "feat/canonical", source_path: source },
      source,
      { taskRoot },
    );
    expect(canonical.status).toBe("attached");
    const before = worktreeCount(source);

    const unknownRemote = await ensureTaskRepo(
      {
        branch: "feat/canonical-bad-remote",
        source_path: source,
        task: "feat/canonical",
        slot: "bad-remote",
        base_ref: "feat/canonical",
        remote: "upstream",
      },
      source,
      { taskRoot },
    );
    expect(unknownRemote.status).toBe("error");
    expect(String((unknownRemote as { message: string }).message)).toContain(
      "Unknown remote upstream",
    );
    expect(worktreeCount(source)).toBe(before);

    sh(source, "git", "remote", "set-url", "origin", "/nonexistent/unreachable-origin.git");
    const brokenExplicit = await ensureTaskRepo(
      {
        branch: "feat/canonical-fetch-remote",
        source_path: source,
        task: "feat/canonical",
        slot: "fetch-remote",
        base_ref: "feat/canonical",
        remote: "origin",
      },
      source,
      { taskRoot },
    );
    expect(brokenExplicit.status).toBe("error");
    expect(String((brokenExplicit as { message: string }).message)).toContain(
      "Fetch of origin failed",
    );
    expect(worktreeCount(source)).toBe(before);
  });

  test("secondary lane with remote-tracking base_ref or omitted base_ref still fetches", async () => {
    const { source, remote, taskRoot } = makeSourceRepo("lane-remote-fetch");
    sh(source, "git", "branch", "feat/canonical", "main");
    const canonical = await ensureTaskRepo(
      { branch: "feat/canonical", source_path: source },
      source,
      { taskRoot },
    );
    expect(canonical.status).toBe("attached");

    const staleSha = sh(source, "git", "rev-parse", "origin/main");
    const firstRemoteSha = publishRemoteCommit(remote, "main", "lane-remote-1.txt");
    expect(firstRemoteSha).not.toBe(staleSha);

    const laneFromTracking = await ensureTaskRepo(
      {
        branch: "feat/lane-tracking",
        source_path: source,
        task: "feat/canonical",
        slot: "tracking",
        base_ref: "origin/main",
      },
      source,
      { taskRoot },
    );
    expect(laneFromTracking.status).toBe("created");
    expect((laneFromTracking as { base: { ref: string; sha: string } }).base).toEqual({
      ref: "origin/main",
      sha: firstRemoteSha,
    });
    expect((laneFromTracking as { headSha: string }).headSha).toBe(firstRemoteSha);

    const secondRemoteSha = publishRemoteCommit(remote, "main", "lane-remote-2.txt");
    expect(secondRemoteSha).not.toBe(firstRemoteSha);

    const laneOmittedBase = await ensureTaskRepo(
      {
        branch: "feat/lane-default",
        source_path: source,
        task: "feat/canonical",
        slot: "default-base",
      },
      source,
      { taskRoot },
    );
    expect(laneOmittedBase.status).toBe("created");
    expect((laneOmittedBase as { base: { ref: string; sha: string } }).base).toEqual({
      ref: "origin/main",
      sha: secondRemoteSha,
    });
    expect((laneOmittedBase as { headSha: string }).headSha).toBe(secondRemoteSha);
  });

  test("canonical worktree creation with an existing local branch base_ref still fetches and fails closed on unreachable remote", async () => {
    const { source, taskRoot } = makeSourceRepo("canonical-local-base-fetches");
    sh(source, "git", "branch", "feat/local-base", "main");
    sh(source, "git", "remote", "set-url", "origin", "/nonexistent/unreachable-origin.git");
    const before = worktreeCount(source);

    const r = await ensureTaskRepo(
      {
        branch: "feat/new-canonical",
        source_path: source,
        base_ref: "feat/local-base",
      },
      source,
      { taskRoot },
    );

    expect(r.status).toBe("error");
    expect(String((r as { message: string }).message)).toContain("Fetch of origin failed");
    expect(worktreeCount(source)).toBe(before);
    expect(sh(source, "git", "branch", "--list", "feat/new-canonical")).toBe("");
    expect(existsSync(taskRoot) ? readdirSync(taskRoot) : []).toEqual([]);
  });

  test("secondary lane with a non-commit hex object SHA does not take the local-commit fast path and fails validation", async () => {
    const { source, taskRoot } = makeSourceRepo("lane-non-commit-sha");
    sh(source, "git", "branch", "feat/canonical", "main");
    const canonical = await ensureTaskRepo(
      { branch: "feat/canonical", source_path: source },
      source,
      { taskRoot },
    );
    expect(canonical.status).toBe("attached");
    const before = worktreeCount(source);

    const treeSha = sh(source, "git", "rev-parse", "HEAD^{tree}");
    const blobSha = sh(source, "git", "rev-parse", "HEAD:README.md");

    // With a reachable remote, the local-commit fast path rejects the non-commit SHA and normal creation fails cleanly.
    const fromTree = await ensureTaskRepo(
      {
        branch: "feat/canonical-tree-base",
        source_path: source,
        task: "feat/canonical",
        slot: "tree-base",
        base_ref: treeSha,
      },
      source,
      { taskRoot },
    );
    expect(fromTree.status).toBe("error");
    expect(String((fromTree as { message: string }).message)).toContain(
      "Failed to create worktree with branch",
    );
    expect(worktreeCount(source)).toBe(before);
    expect(sh(source, "git", "branch", "--list", "feat/canonical-tree-base")).toBe("");

    // With an unreachable remote, falling through the local-commit fast path attempts git fetch instead of creating locally.
    sh(source, "git", "remote", "set-url", "origin", "/nonexistent/unreachable-origin.git");
    const fromBlob = await ensureTaskRepo(
      {
        branch: "feat/canonical-blob-base",
        source_path: source,
        task: "feat/canonical",
        slot: "blob-base",
        base_ref: blobSha,
      },
      source,
      { taskRoot },
    );
    expect(fromBlob.status).toBe("error");
    expect(String((fromBlob as { message: string }).message)).toContain("Fetch of origin failed");
    expect(worktreeCount(source)).toBe(before);
    expect(sh(source, "git", "branch", "--list", "feat/canonical-blob-base")).toBe("");
  });
});
