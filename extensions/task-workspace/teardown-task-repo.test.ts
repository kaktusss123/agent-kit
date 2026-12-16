/**
 * teardown_task_repo tests: guarded teardown of whole canonical task
 * workspaces. Fail-closed guards first (dirty worktrees, branches checked
 * out outside the workspace, unmerged branches, unexpected layout, identity
 * traversal), then the full multi-repo teardown: worktrees unregistered
 * (non-force), branches deleted (non-force), workspace directory cleaned.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after as afterAll, describe, test } from "node:test";
import { expect } from "../../tests/support/expect.ts";
import { ensureTaskRepo, removeTaskLane, teardownTaskRepo } from "./flows.ts";
import { taskWorkspacePath } from "./git.ts";
import { acquireOwnerLease, releaseOwnerLease } from "./owner-lock.ts";

let rootDir: string | null = null;

function tempDir(prefix: string): string {
  rootDir ??= mkdtempSync(join(tmpdir(), "teardown-"));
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

/** Local-only source repo off `main` with task branch(es) ready to attach.
 *  `dirName` controls the worktree directory name inside the workspace
 *  (basename of the repo root); two repos in ONE workspace need distinct
 *  basenames. */
function makeSourceRepo(name: string, branches: string[], dirName = "src"): string {
  const base = tempDir(name);
  const source = join(base, dirName);
  mkdirSync(source, { recursive: true });
  sh(source, "git", "init", "-q", "-b", "main");
  sh(source, "git", "config", "user.email", "test@example.invalid");
  sh(source, "git", "config", "user.name", "Test");
  writeFileSync(join(source, "README.md"), "init\n");
  sh(source, "git", "add", "-A");
  sh(source, "git", "commit", "-qm", "init");
  for (const branch of branches) sh(source, "git", "branch", branch, "main");
  return source;
}

interface Built {
  taskRoot: string;
  workspace: string;
  repos: Record<string, { source: string; canonical: string }>;
}

/** A true multi-repo workspace: ONE task identity (task/multi) spanning
 *  two repositories — repoA canonical + lane, repoB canonical (the same
 *  branch name in repoB; worktree dirs differ by repo basename). */
async function buildMultiRepoWorkspace(name: string): Promise<Built> {
  const taskRoot = tempDir(name + "-tasks");
  const repoA = makeSourceRepo(name + "-a", ["task/multi", "feat/lane"]);
  const repoB = makeSourceRepo(name + "-b", ["task/multi"], "src-b");
  const canonicalA = await ensureTaskRepo(
    { branch: "task/multi", source_path: repoA },
    repoA,
    { taskRoot },
  );
  expect(canonicalA.status).toBe("attached");
  const laneA = await ensureTaskRepo(
    { branch: "feat/lane", source_path: repoA, task: "task/multi", slot: "backport" },
    repoA,
    { taskRoot },
  );
  expect(laneA.status).toBe("attached");
  const canonicalB = await ensureTaskRepo(
    { branch: "task/multi", source_path: repoB },
    repoB,
    { taskRoot },
  );
  expect(canonicalB.status).toBe("attached");
  return {
    taskRoot,
    workspace: taskWorkspacePath("task/multi", taskRoot),
    repos: {
      a: { source: repoA, canonical: (canonicalA as { worktree: string }).worktree },
      b: { source: repoB, canonical: (canonicalB as { worktree: string }).worktree },
    },
  };
}

describe("teardown_task_repo guards", () => {
  test("refuses an unknown task identity without touching anything", async () => {
    const taskRoot = tempDir("unknown-tasks");

    const r = await teardownTaskRepo({ task: "feat/nope" }, taskRoot, { taskRoot });

    expect(r.status).toBe("error");
    expect(String((r as { message: string }).message)).toContain("No task workspace");
  });

  test("refuses an identity that escapes the task root", async () => {
    const taskRoot = tempDir("escape-tasks");

    // "taskWorkspacePath" flattens slashes, so the only traversal vector is
    // the literal "..": join(taskRoot, "..") lands on the PARENT directory.
    const r = await teardownTaskRepo({ task: ".." }, taskRoot, { taskRoot });

    expect(r.status).toBe("error");
    expect(String((r as { message: string }).message)).toContain("does not resolve");
    expect(existsSync(dirname(taskRoot))).toBe(true);
  });

  test("refuses to remove a worktree with a live owner", async () => {
    const built = await buildMultiRepoWorkspace("owned");
    const lease = await acquireOwnerLease(built.taskRoot, realpathSync(built.repos.a.canonical));
    expect(lease.ok).toBe(true);
    try {
      const r = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
        taskRoot: built.taskRoot,
      });
      expect(r.status).toBe("owner_active");
      expect(existsSync(built.workspace)).toBe(true);
      expect(sh(built.repos.a.source, "git", "branch", "--list", "task/multi")).not.toBe("");
    } finally {
      if (lease.ok) releaseOwnerLease(lease.lease);
    }
    // Once the owner is gone the same teardown proceeds.
    const after = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
      taskRoot: built.taskRoot,
    });
    expect(after.status).toBe("torn_down");
    expect(existsSync(built.workspace)).toBe(false);
  });

  test("refuses dirty worktrees and removes nothing", async () => {
    const built = await buildMultiRepoWorkspace("dirty");
    writeFileSync(join(built.repos.a.canonical, "uncommitted.txt"), "wip\n");

    const r = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
      taskRoot: built.taskRoot,
    });

    expect(r.status).toBe("task_dirty");
    const dirty = (r as { dirty: { name: string; unstaged: string[] }[] }).dirty;
    expect(dirty).toHaveLength(1);
    expect(dirty[0]!.name).toBe("src");
    expect(dirty[0]!.unstaged).toEqual(["uncommitted.txt"]);
    // Nothing was removed.
    expect(existsSync(built.workspace)).toBe(true);
    expect(sh(built.repos.a.source, "git", "branch", "--list", "task/multi")).not.toBe("");
  });

  test("refuses a dirty secondary lane and removes nothing", async () => {
    const built = await buildMultiRepoWorkspace("dirty-lane");
    const lane = join(built.workspace, "src__backport");
    writeFileSync(join(lane, "staged.txt"), "wip\n");
    sh(lane, "git", "add", "staged.txt");

    const r = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
      taskRoot: built.taskRoot,
    });

    expect(r.status).toBe("task_dirty");
    const dirty = (r as { dirty: { name: string; staged: string[] }[] }).dirty;
    expect(dirty[0]!.name).toBe("src__backport");
    expect(dirty[0]!.staged).toEqual(["staged.txt"]);
    expect(existsSync(built.workspace)).toBe(true);
  });

  test("refuses a task branch checked out outside the workspace (branch_in_use)", async () => {
    const built = await buildMultiRepoWorkspace("in-use");
    // A forced duplicate checkout outside the workspace — the state a
    // bypass attempt leaves behind (git normally refuses duplicate
    // checkouts, worktree add --force does not).
    const duplicate = tempDir("in-use-dup") + "/dup";
    sh(built.repos.a.source, "git", "worktree", "add", "--force", duplicate, "task/multi");

    const r = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
      taskRoot: built.taskRoot,
    });

    expect(r.status).toBe("branch_in_use");
    const branches = (r as { branches: { branch: string; worktree: string }[] }).branches;
    // git reports worktree paths in real-path space (/var → /private/var
    // on macOS), so the expectation is stated in the same space.
    expect(branches).toEqual([{ branch: "task/multi", worktree: realpathSync(duplicate) }]);
    expect(existsSync(built.workspace)).toBe(true);
  });

  test("refuses unmerged branches (non-force) and removes nothing", async () => {
    const built = await buildMultiRepoWorkspace("unmerged");
    writeFileSync(join(built.repos.a.canonical, "work.txt"), "work\n");
    sh(built.repos.a.canonical, "git", "add", "work.txt");
    sh(built.repos.a.canonical, "git", "commit", "-qm", "task work");

    const r = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
      taskRoot: built.taskRoot,
    });

    expect(r.status).toBe("branch_unmerged");
    const branches = (r as { branches: { repo: string; branch: string; target: string }[] }).branches;
    expect(branches).toEqual([
      { repo: expect.any(String), branch: "task/multi", target: expect.any(String) },
    ]);
    // Nothing was removed.
    expect(existsSync(built.workspace)).toBe(true);
    expect(existsSync(built.repos.a.canonical)).toBe(true);
  });

  test("refuses broken/detached linked worktrees and git common dirs inside the workspace", async () => {
    const builtDetached = await buildMultiRepoWorkspace("layout-detached");
    sh(builtDetached.repos.a.canonical, "git", "checkout", "-q", "--detach");

    const rDetached = await teardownTaskRepo({ task: "task/multi" }, builtDetached.taskRoot, {
      taskRoot: builtDetached.taskRoot,
    });
    expect(rDetached.status).toBe("workspace_layout_rejected");
    expect((rDetached as { brokenWorktrees: string[] }).brokenWorktrees).toEqual(["src"]);
    expect((rDetached as { commonDirInsideWorkspace: string[] }).commonDirInsideWorkspace).toEqual([]);
    expect(existsSync(builtDetached.repos.a.canonical)).toBe(true);
    expect(existsSync(builtDetached.repos.b.canonical)).toBe(true);

    // Linked worktree whose git common dir lives inside the task workspace itself.
    const builtCommon = await buildMultiRepoWorkspace("layout-common");
    const nested = join(builtCommon.workspace, "nested-repo");
    mkdirSync(nested, { recursive: true });
    sh(nested, "git", "init", "-q", "-b", "main");
    sh(nested, "git", "config", "user.email", "test@example.invalid");
    sh(nested, "git", "config", "user.name", "Test");
    writeFileSync(join(nested, "a.txt"), "a\n");
    sh(nested, "git", "add", "a.txt");
    sh(nested, "git", "commit", "-qm", "init");
    const innerWt = join(builtCommon.workspace, "linked-in-ws");
    sh(nested, "git", "worktree", "add", "-q", "-b", "feat/inner", innerWt);

    const rCommon = await teardownTaskRepo({ task: "task/multi" }, builtCommon.taskRoot, {
      taskRoot: builtCommon.taskRoot,
    });
    expect(rCommon.status).toBe("workspace_layout_rejected");
    expect((rCommon as { commonDirInsideWorkspace: string[] }).commonDirInsideWorkspace).toEqual([
      "linked-in-ws",
    ]);
    expect(existsSync(builtCommon.repos.a.canonical)).toBe(true);
    expect(existsSync(builtCommon.repos.b.canonical)).toBe(true);
  });

  test("refuses corrupted or unreadable .git pointer files and unsearchable child dirs", async (t) => {
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

    // 1. Corrupted/truncated regular `.git` file inside a worktree must fail closed.
    const builtCorrupt = await buildMultiRepoWorkspace("layout-corrupt-git");
    writeFileSync(join(builtCorrupt.workspace, "SPEC.md"), "spec\n");
    writeFileSync(join(builtCorrupt.repos.a.canonical, ".git"), "corrupted-pointer\n");

    const rCorrupt = await teardownTaskRepo({ task: "task/multi" }, builtCorrupt.taskRoot, {
      taskRoot: builtCorrupt.taskRoot,
    });
    expect(rCorrupt.status).toBe("workspace_layout_rejected");
    expect((rCorrupt as { brokenWorktrees: string[] }).brokenWorktrees).toEqual(["src"]);
    expect(existsSync(join(builtCorrupt.workspace, "SPEC.md"))).toBe(true);
    expect(existsSync(builtCorrupt.repos.b.canonical)).toBe(true);
    expect(sh(builtCorrupt.repos.b.source, "git", "branch", "--list", "task/multi")).not.toBe("");

    if (isRoot) {
      t.skip("root bypasses 0000/0444 permission checks");
      return;
    }

    // 2. Unreadable regular `.git` file (0o000) must fail closed rather than look unmanaged.
    const builtUnreadableGit = await buildMultiRepoWorkspace("layout-unreadable-git");
    writeFileSync(join(builtUnreadableGit.workspace, "SPEC.md"), "spec\n");
    const unreadableGitFile = join(builtUnreadableGit.repos.a.canonical, ".git");
    chmodSync(unreadableGitFile, 0o000);
    try {
      const rUnreadable = await teardownTaskRepo(
        { task: "task/multi" },
        builtUnreadableGit.taskRoot,
        { taskRoot: builtUnreadableGit.taskRoot },
      );
      expect(rUnreadable.status).toBe("workspace_layout_rejected");
      expect((rUnreadable as { brokenWorktrees: string[] }).brokenWorktrees).toEqual(["src"]);
      expect(existsSync(join(builtUnreadableGit.workspace, "SPEC.md"))).toBe(true);
      expect(existsSync(builtUnreadableGit.repos.b.canonical)).toBe(true);
    } finally {
      chmodSync(unreadableGitFile, 0o644);
    }

    // 3. Unsearchable child directory (0o000) and unsearchable specs/ (0o444) must fail closed.
    const builtUnsearchable = await buildMultiRepoWorkspace("layout-unsearchable-dir");
    writeFileSync(join(builtUnsearchable.workspace, "SPEC.md"), "spec\n");
    const specsDir = join(builtUnsearchable.workspace, "specs");
    mkdirSync(specsDir, { recursive: true });
    writeFileSync(join(specsDir, "api.md"), "spec\n");
    chmodSync(builtUnsearchable.repos.a.canonical, 0o000);
    chmodSync(specsDir, 0o444);
    try {
      const rUnsearchable = await teardownTaskRepo(
        { task: "task/multi" },
        builtUnsearchable.taskRoot,
        { taskRoot: builtUnsearchable.taskRoot },
      );
      expect(rUnsearchable.status).toBe("workspace_layout_rejected");
      expect((rUnsearchable as { brokenWorktrees: string[] }).brokenWorktrees).toEqual([
        "specs",
        "src",
      ]);
      expect(existsSync(join(builtUnsearchable.workspace, "SPEC.md"))).toBe(true);
      expect(existsSync(builtUnsearchable.repos.b.canonical)).toBe(true);
    } finally {
      chmodSync(builtUnsearchable.repos.a.canonical, 0o755);
      chmodSync(specsDir, 0o755);
    }
  });
});

describe("teardown_task_repo success", () => {
  test("tears down a multi-repo workspace fully: worktrees, branches, known artifacts, directory", async () => {
    const built = await buildMultiRepoWorkspace("happy");
    // Recognized task artifacts are removed with the workspace.
    writeFileSync(join(built.workspace, "SPEC.md"), "spec\n");
    writeFileSync(join(built.workspace, "RESEARCH.md"), "research\n");
    writeFileSync(join(built.workspace, "ADR-0001.md"), "adr\n");
    writeFileSync(join(built.workspace, "build.log"), "ok\n");
    mkdirSync(join(built.workspace, "specs"), { recursive: true });
    writeFileSync(join(built.workspace, "specs", "repo-a.md"), "sub-spec\n");

    const r = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
      taskRoot: built.taskRoot,
    });

    expect(r.status).toBe("torn_down");
    const done = r as {
      task: string;
      workspace: string;
      workspaceRemoved: boolean;
      artifacts: string[];
      preserved: string[];
      repos: {
        repo: string;
        branches: string[];
        worktrees: { name: string; branch: string }[];
      }[];
    };
    expect(done.task).toBe("task/multi");
    expect(done.workspaceRemoved).toBe(true);
    expect(done.artifacts).toEqual([
      "ADR-0001.md",
      "RESEARCH.md",
      "SPEC.md",
      "build.log",
      "specs/repo-a.md",
    ]);
    expect(done.preserved).toEqual([]);
    expect(done.repos).toHaveLength(2);
    // The result's `repo` is the git common dir (the source repo's .git),
    // stated in real-path space.
    const commonDirOf = (source: string) => realpathSync(join(realpathSync(source), ".git"));
    const repoA = done.repos.find((x) => x.repo === commonDirOf(built.repos.a.source))!;
    expect(repoA.branches.sort()).toEqual(["feat/lane", "task/multi"]);
    expect(repoA.worktrees.map((w) => w.name).sort()).toEqual(["src", "src__backport"]);
    const repoB = done.repos.find((x) => x.repo === commonDirOf(built.repos.b.source))!;
    expect(repoB.branches).toEqual(["task/multi"]);
    expect(repoB.worktrees.map((w) => w.name)).toEqual(["src-b"]);

    // The workspace directory is gone and the task root is clean.
    expect(existsSync(built.workspace)).toBe(false);
    expect(readdirSync(built.taskRoot)).toEqual([]);

    // Branches are deleted (non-force) from each source repository.
    expect(sh(built.repos.a.source, "git", "branch", "--list", "task/multi")).toBe("");
    expect(sh(built.repos.a.source, "git", "branch", "--list", "feat/lane")).toBe("");
    expect(sh(built.repos.b.source, "git", "branch", "--list", "task/multi")).toBe("");

    // No worktree registrations remain in either repository.
    const listA = sh(built.repos.a.source, "git", "worktree", "list", "--porcelain");
    expect(listA).not.toContain(built.workspace);
    const listB = sh(built.repos.b.source, "git", "worktree", "list", "--porcelain");
    expect(listB).not.toContain(built.workspace);

    // The primary checkouts and their own branches are untouched.
    expect(sh(built.repos.a.source, "git", "branch", "--show-current")).toBe("main");
  });

  test("a rerun after a partial teardown finishes the job", async () => {
    const built = await buildMultiRepoWorkspace("rerun");
    // Simulate the documented partial state honestly: a manual git-side
    // worktree removal leaves repoB's branch behind with no worktree; the
    // rerun tears down what is still visible (repoA) and cleans the
    // workspace. A branch without a worktree is not discovered by design.
    sh(built.repos.b.source, "git", "worktree", "remove", built.repos.b.canonical);

    const r = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
      taskRoot: built.taskRoot,
    });

    expect(r.status).toBe("torn_down");
    expect(existsSync(built.workspace)).toBe(false);
    expect(readdirSync(built.taskRoot)).toEqual([]);
    // repoA (still visible) is fully torn down...
    expect(sh(built.repos.a.source, "git", "branch", "--list", "task/multi")).toBe("");
    // ...while repoB's orphaned branch is left alone (reported by the caller
    // via task_status, removable with a plain non-force branch -d).
    expect(sh(built.repos.b.source, "git", "branch", "--list", "task/multi")).not.toBe("");
  });

  test("removes managed worktrees and known artifacts while preserving unmanaged files, symlinks, dirs, and standalone nested repos", async () => {
    const built = await buildMultiRepoWorkspace("preserve-unmanaged");
    const externalDir = tempDir("preserve-external");
    const externalTarget = join(externalDir, "external.md");
    writeFileSync(externalTarget, "keep external target\n");

    // Known task artifacts that MUST be cleaned up.
    writeFileSync(join(built.workspace, "SPEC.md"), "spec\n");
    writeFileSync(join(built.workspace, "RESEARCH.md"), "research\n");
    writeFileSync(join(built.workspace, "ADR-0002-choice.md"), "decision\n");
    writeFileSync(join(built.workspace, "run.log"), "trace\n");
    mkdirSync(join(built.workspace, "specs"), { recursive: true });
    writeFileSync(join(built.workspace, "specs", "service.md"), "service spec\n");

    // Unmanaged files, symlinks, directories, non-.md inside specs/, and a standalone nested repo that MUST stay untouched.
    writeFileSync(join(built.workspace, "report.md"), "user report\n");
    writeFileSync(join(built.workspace, "notes.txt"), "notes\n");
    writeFileSync(join(built.workspace, ".hidden.log"), "dotfile\n");
    writeFileSync(join(built.workspace, "specs", "raw.txt"), "keep raw\n");
    mkdirSync(join(built.workspace, "dev"), { recursive: true });
    writeFileSync(join(built.workspace, "dev", "data.db"), "db-bytes\n");
    mkdirSync(join(built.workspace, "ui-probe"), { recursive: true });
    writeFileSync(join(built.workspace, "ui-probe", "shot.png"), "png-bytes\n");
    const nested = join(built.workspace, "someone-elses-clone");
    mkdirSync(nested, { recursive: true });
    sh(nested, "git", "init", "-q", "-b", "main");
    writeFileSync(join(nested, "keep.txt"), "clone-data\n");
    // Symlinks — even named like known artifacts — must NEVER be followed or deleted.
    symlinkSync(externalTarget, join(built.workspace, "ADR-link.md"));
    symlinkSync(externalDir, join(built.workspace, "ext-link"));

    const r = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
      taskRoot: built.taskRoot,
    });
    expect(r.status).toBe("torn_down");
    const done = r as {
      workspaceRemoved: boolean;
      artifacts: string[];
      preserved: string[];
      repos: { repo: string; branches: string[] }[];
    };
    expect(done.workspaceRemoved).toBe(false);
    expect(done.repos).toHaveLength(2);
    expect(done.artifacts).toEqual([
      "ADR-0002-choice.md",
      "RESEARCH.md",
      "SPEC.md",
      "run.log",
      "specs/service.md",
    ]);
    expect(done.preserved).toEqual([
      ".hidden.log",
      "ADR-link.md",
      "dev",
      "ext-link",
      "notes.txt",
      "report.md",
      "someone-elses-clone",
      "specs/raw.txt",
      "ui-probe",
    ]);

    // Managed worktrees and branches are completely removed.
    expect(existsSync(built.repos.a.canonical)).toBe(false);
    expect(existsSync(built.repos.a.lane)).toBe(false);
    expect(existsSync(built.repos.b.canonical)).toBe(false);
    expect(sh(built.repos.a.source, "git", "branch", "--list", "task/multi")).toBe("");
    expect(sh(built.repos.a.source, "git", "branch", "--list", "feat/lane")).toBe("");
    expect(sh(built.repos.b.source, "git", "branch", "--list", "task/multi")).toBe("");

    // Known artifacts are gone.
    for (const rel of done.artifacts) {
      expect(existsSync(join(built.workspace, rel))).toBe(false);
    }

    // Workspace and every unmanaged entry remain intact.
    expect(existsSync(built.workspace)).toBe(true);
    expect(readFileSync(join(built.workspace, "report.md"), "utf8")).toBe("user report\n");
    expect(readFileSync(join(built.workspace, "notes.txt"), "utf8")).toBe("notes\n");
    expect(readFileSync(join(built.workspace, ".hidden.log"), "utf8")).toBe("dotfile\n");
    expect(readFileSync(join(built.workspace, "specs", "raw.txt"), "utf8")).toBe("keep raw\n");
    expect(readFileSync(join(built.workspace, "dev", "data.db"), "utf8")).toBe("db-bytes\n");
    expect(readFileSync(join(built.workspace, "ui-probe", "shot.png"), "utf8")).toBe("png-bytes\n");
    expect(readFileSync(join(nested, "keep.txt"), "utf8")).toBe("clone-data\n");
    expect(lstatSync(join(built.workspace, "ADR-link.md")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(built.workspace, "ext-link")).isSymbolicLink()).toBe(true);
    expect(readFileSync(externalTarget, "utf8")).toBe("keep external target\n");

    // Rerun is cleanly idempotent and still preserves every unmanaged entry.
    const rerun = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
      taskRoot: built.taskRoot,
    });
    expect(rerun.status).toBe("torn_down");
    expect((rerun as { workspaceRemoved: boolean }).workspaceRemoved).toBe(false);
    expect((rerun as { repos: unknown[] }).repos).toEqual([]);
    expect((rerun as { artifacts: string[] }).artifacts).toEqual([]);
    expect((rerun as { preserved: string[] }).preserved).toEqual(done.preserved);
  });

  test("removes empty specs/ directory when all its .md artifacts are cleaned while keeping sibling unmanaged dir", async () => {
    const taskRoot = tempDir("specs-rmdir-tasks");
    const source = makeSourceRepo("specs-rmdir", []);
    const ensured = await ensureTaskRepo(
      { branch: "feat/specs_clean", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    expect(ensured.status).toBe("created");
    const ws = taskWorkspacePath("feat/specs_clean", taskRoot);
    mkdirSync(join(ws, "specs"), { recursive: true });
    writeFileSync(join(ws, "specs", "api.md"), "api spec\n");
    mkdirSync(join(ws, "dev"), { recursive: true });
    writeFileSync(join(ws, "dev", "state.json"), "{}\n");

    const r = await teardownTaskRepo({ task: "feat/specs_clean" }, source, { taskRoot });
    expect(r.status).toBe("torn_down");
    const done = r as { workspaceRemoved: boolean; artifacts: string[]; preserved: string[] };
    expect(done.workspaceRemoved).toBe(false);
    expect(done.artifacts).toEqual(["specs/api.md"]);
    expect(done.preserved).toEqual(["dev"]);
    expect(existsSync(join(ws, "specs"))).toBe(false);
    expect(existsSync(join(ws, "dev", "state.json"))).toBe(true);
  });

  test("never follows symlinks for specs or specs/*.md and preserves a git repo named specs", async () => {
    // 1. `specs` as a symlink to an external dir containing `.md` files must stay untouched.
    const taskRoot1 = tempDir("specs-symlink-dir-tasks");
    const source1 = makeSourceRepo("specs-symlink-dir", []);
    const ensured1 = await ensureTaskRepo(
      { branch: "feat/specs_symdir", source_path: source1, base_ref: "main" },
      source1,
      { taskRoot: taskRoot1 },
    );
    expect(ensured1.status).toBe("created");
    const ws1 = taskWorkspacePath("feat/specs_symdir", taskRoot1);
    const externalDir = tempDir("specs-symlink-external");
    const externalSpec = join(externalDir, "api.md");
    writeFileSync(externalSpec, "do not delete\n");
    symlinkSync(externalDir, join(ws1, "specs"));

    const r1 = await teardownTaskRepo({ task: "feat/specs_symdir" }, source1, { taskRoot: taskRoot1 });
    expect(r1.status).toBe("torn_down");
    expect((r1 as { workspaceRemoved: boolean; artifacts: string[]; preserved: string[] })).toMatchObject({
      workspaceRemoved: false,
      artifacts: [],
      preserved: ["specs"],
    });
    expect(lstatSync(join(ws1, "specs")).isSymbolicLink()).toBe(true);
    expect(readFileSync(externalSpec, "utf8")).toBe("do not delete\n");

    // 2. Symlink `specs/link.md` inside a real `specs/` dir is preserved while regular `specs/ok.md` is removed.
    const taskRoot2 = tempDir("specs-symlink-leaf-tasks");
    const source2 = makeSourceRepo("specs-symlink-leaf", []);
    const ensured2 = await ensureTaskRepo(
      { branch: "feat/specs_symleaf", source_path: source2, base_ref: "main" },
      source2,
      { taskRoot: taskRoot2 },
    );
    expect(ensured2.status).toBe("created");
    const ws2 = taskWorkspacePath("feat/specs_symleaf", taskRoot2);
    mkdirSync(join(ws2, "specs"), { recursive: true });
    writeFileSync(join(ws2, "specs", "ok.md"), "remove me\n");
    symlinkSync(externalSpec, join(ws2, "specs", "link.md"));

    const r2 = await teardownTaskRepo({ task: "feat/specs_symleaf" }, source2, { taskRoot: taskRoot2 });
    expect(r2.status).toBe("torn_down");
    expect((r2 as { workspaceRemoved: boolean; artifacts: string[]; preserved: string[] })).toMatchObject({
      workspaceRemoved: false,
      artifacts: ["specs/ok.md"],
      preserved: ["specs/link.md"],
    });
    expect(existsSync(join(ws2, "specs", "ok.md"))).toBe(false);
    expect(lstatSync(join(ws2, "specs", "link.md")).isSymbolicLink()).toBe(true);
    expect(readFileSync(externalSpec, "utf8")).toBe("do not delete\n");

    // 3. Standalone nested git repository named `specs` must be preserved whole (including its `.md` files).
    const taskRoot3 = tempDir("specs-nested-repo-tasks");
    const source3 = makeSourceRepo("specs-nested-repo", []);
    const ensured3 = await ensureTaskRepo(
      { branch: "feat/specs_repo", source_path: source3, base_ref: "main" },
      source3,
      { taskRoot: taskRoot3 },
    );
    expect(ensured3.status).toBe("created");
    const ws3 = taskWorkspacePath("feat/specs_repo", taskRoot3);
    const specsRepo = join(ws3, "specs");
    mkdirSync(specsRepo, { recursive: true });
    sh(specsRepo, "git", "init", "-q", "-b", "main");
    writeFileSync(join(specsRepo, "README.md"), "repo readme\n");

    const r3 = await teardownTaskRepo({ task: "feat/specs_repo" }, source3, { taskRoot: taskRoot3 });
    expect(r3.status).toBe("torn_down");
    expect((r3 as { workspaceRemoved: boolean; artifacts: string[]; preserved: string[] })).toMatchObject({
      workspaceRemoved: false,
      artifacts: [],
      preserved: ["specs"],
    });
    expect(readFileSync(join(specsRepo, "README.md"), "utf8")).toBe("repo readme\n");
  });
});

function makeRemoteRepo(name: string): { remote: string; source: string; clone: string } {
  const base = tempDir(name);
  const remote = join(base, "origin.git");
  const source = join(base, "src");
  const clone = join(base, "forge");
  sh(base, "git", "init", "-q", "--bare", "-b", "main", remote);
  sh(base, "git", "init", "-q", "-b", "main", source);
  sh(source, "git", "config", "user.email", "test@example.invalid");
  sh(source, "git", "config", "user.name", "Test");
  writeFileSync(join(source, "README.md"), "init\n");
  sh(source, "git", "add", "-A");
  sh(source, "git", "commit", "-qm", "init");
  sh(source, "git", "remote", "add", "origin", remote);
  sh(source, "git", "push", "-q", "-u", "origin", "main");
  sh(source, "git", "remote", "set-head", "origin", "main");
  sh(base, "git", "clone", "-q", remote, clone);
  sh(clone, "git", "config", "user.email", "forge@example.invalid");
  sh(clone, "git", "config", "user.name", "Forge");
  return { remote, source, clone };
}

describe("teardown_task_repo squash and cherry-pick detection", () => {
  test("tears down a multi-commit squash-merged branch even with stale primary HEAD and gone upstream", async () => {
    const taskRoot = tempDir("squash-tasks");
    const { source, clone } = makeRemoteRepo("squash");
    const ensured = await ensureTaskRepo(
      { branch: "feat/squashed", source_path: source, base_ref: "origin/main" },
      source,
      { taskRoot },
    );
    expect(ensured.status).toBe("created");
    const wt = (ensured as { worktree: string }).worktree;

    writeFileSync(join(wt, "part1.txt"), "one\n");
    sh(wt, "git", "add", "part1.txt");
    sh(wt, "git", "commit", "-qm", "part 1");
    writeFileSync(join(wt, "part2.txt"), "two\n");
    sh(wt, "git", "add", "part2.txt");
    sh(wt, "git", "commit", "-qm", "part 2");
    sh(wt, "git", "push", "-q", "-u", "origin", "feat/squashed");

    // Simulate GitHub/GitLab squash-merge on the remote + remote branch deletion,
    // while another unrelated commit also landed on main first, and primary checkout
    // HEAD was never pulled (remains on the old init commit).
    sh(clone, "git", "fetch", "-q", "origin");
    writeFileSync(join(clone, "other.txt"), "other\n");
    sh(clone, "git", "add", "other.txt");
    sh(clone, "git", "commit", "-qm", "other pr");
    sh(clone, "git", "merge", "--squash", "-q", "origin/feat/squashed");
    sh(clone, "git", "commit", "-qm", "feat: squashed (#1)");
    sh(clone, "git", "push", "-q", "origin", "main");
    sh(clone, "git", "push", "-q", "origin", "--delete", "feat/squashed");

    sh(source, "git", "fetch", "-q", "--prune", "origin");

    const r = await teardownTaskRepo({ task: "feat/squashed" }, source, { taskRoot });
    expect(r.status).toBe("torn_down");
    const repos = (r as { repos: { worktrees: { mergedBy: string; mergedInto: string }[] }[] }).repos;
    expect(repos[0]!.worktrees[0]!.mergedBy).toBe("squash");
    expect(repos[0]!.worktrees[0]!.mergedInto).toBe("origin/main");
    expect(existsSync(wt)).toBe(false);
    expect(sh(source, "git", "branch", "--list", "feat/squashed")).toBe("");
  });

  test("tears down a binary-only squash-merged branch", async () => {
    const taskRoot = tempDir("squash-bin-tasks");
    const source = makeSourceRepo("squash-bin", []);
    const ensured = await ensureTaskRepo(
      { branch: "feat/bin", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    const wt = (ensured as { worktree: string }).worktree;
    writeFileSync(join(wt, "blob.dat"), Buffer.from([0, 1, 2, 255, 0, 42]));
    sh(wt, "git", "add", "blob.dat");
    sh(wt, "git", "commit", "-qm", "add binary");

    sh(source, "git", "merge", "--squash", "-q", "feat/bin");
    sh(source, "git", "commit", "-qm", "squash binary");

    const r = await teardownTaskRepo({ task: "feat/bin" }, source, { taskRoot });
    expect(r.status).toBe("torn_down");
    const repos = (r as { repos: { worktrees: { mergedBy: string }[] }[] }).repos;
    expect(repos[0]!.worktrees[0]!.mergedBy).toBe("squash");
  });

  test("tears down a rebased/cherry-picked multi-commit branch", async () => {
    const taskRoot = tempDir("cherry-tasks");
    const source = makeSourceRepo("cherry", []);
    const ensured = await ensureTaskRepo(
      { branch: "feat/rebased", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    const wt = (ensured as { worktree: string }).worktree;
    writeFileSync(join(wt, "a.txt"), "a\n");
    sh(wt, "git", "add", "a.txt");
    sh(wt, "git", "commit", "-qm", "c1");
    const c1 = sh(wt, "git", "rev-parse", "HEAD");
    writeFileSync(join(wt, "b.txt"), "b\n");
    sh(wt, "git", "add", "b.txt");
    sh(wt, "git", "commit", "-qm", "c2");
    const c2 = sh(wt, "git", "rev-parse", "HEAD");

    writeFileSync(join(source, "unrelated.txt"), "u\n");
    sh(source, "git", "add", "unrelated.txt");
    sh(source, "git", "commit", "-qm", "unrelated");
    sh(source, "git", "cherry-pick", c1, c2);

    const r = await teardownTaskRepo({ task: "feat/rebased" }, source, { taskRoot });
    expect(r.status).toBe("torn_down");
    const repos = (r as { repos: { worktrees: { mergedBy: string }[] }[] }).repos;
    expect(repos[0]!.worktrees[0]!.mergedBy).toBe("cherry");
  });

  test("refuses empty-tree commits, extra post-squash commits, and modified squash merges", async () => {
    const taskRoot = tempDir("squash-refuse-tasks");
    const source = makeSourceRepo("squash-refuse", []);

    // 1. Empty commit on unmerged branch must not falsely match squash/cherry.
    const emptyEnsured = await ensureTaskRepo(
      { branch: "feat/empty", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    const emptyWt = (emptyEnsured as { worktree: string }).worktree;
    sh(emptyWt, "git", "commit", "-q", "--allow-empty", "-m", "empty");
    writeFileSync(join(source, "m1.txt"), "m1\n");
    sh(source, "git", "add", "m1.txt");
    sh(source, "git", "commit", "-qm", "m1");
    const emptyRes = await teardownTaskRepo({ task: "feat/empty" }, source, { taskRoot });
    expect(emptyRes.status).toBe("branch_unmerged");

    // 2. Squash-merged branch with an extra local commit added afterwards must refuse.
    const extraEnsured = await ensureTaskRepo(
      { branch: "feat/extra", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    const extraWt = (extraEnsured as { worktree: string }).worktree;
    writeFileSync(join(extraWt, "f.txt"), "v1\n");
    sh(extraWt, "git", "add", "f.txt");
    sh(extraWt, "git", "commit", "-qm", "v1");
    sh(source, "git", "merge", "--squash", "-q", "feat/extra");
    sh(source, "git", "commit", "-qm", "squash v1");
    writeFileSync(join(extraWt, "f2.txt"), "unmerged followup\n");
    sh(extraWt, "git", "add", "f2.txt");
    sh(extraWt, "git", "commit", "-qm", "v2 local");
    const extraRes = await teardownTaskRepo({ task: "feat/extra" }, source, { taskRoot });
    expect(extraRes.status).toBe("branch_unmerged");

    // 3. Conflict-edited squash merge (different diff on main) must refuse conservatively.
    const conflictEnsured = await ensureTaskRepo(
      { branch: "feat/conflict", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    const conflictWt = (conflictEnsured as { worktree: string }).worktree;
    writeFileSync(join(conflictWt, "c.txt"), "branch version\n");
    sh(conflictWt, "git", "add", "c.txt");
    sh(conflictWt, "git", "commit", "-qm", "branch c");
    writeFileSync(join(source, "c.txt"), "edited version during conflict\n");
    sh(source, "git", "add", "c.txt");
    sh(source, "git", "commit", "-qm", "squash c edited");
    const conflictRes = await teardownTaskRepo({ task: "feat/conflict" }, source, { taskRoot });
    expect(conflictRes.status).toBe("branch_unmerged");

    // 4. Multi-commit branch with two cherry-picked commits + one --allow-empty commit must refuse.
    const halfEmptyEnsured = await ensureTaskRepo(
      { branch: "feat/cherry-plus-empty", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    const halfEmptyWt = (halfEmptyEnsured as { worktree: string }).worktree;
    writeFileSync(join(halfEmptyWt, "he1.txt"), "he1\n");
    sh(halfEmptyWt, "git", "add", "he1.txt");
    sh(halfEmptyWt, "git", "commit", "-qm", "he real 1");
    const he1 = sh(halfEmptyWt, "git", "rev-parse", "HEAD");
    writeFileSync(join(halfEmptyWt, "he2.txt"), "he2\n");
    sh(halfEmptyWt, "git", "add", "he2.txt");
    sh(halfEmptyWt, "git", "commit", "-qm", "he real 2");
    const he2 = sh(halfEmptyWt, "git", "rev-parse", "HEAD");
    sh(halfEmptyWt, "git", "commit", "-q", "--allow-empty", "-m", "he empty");
    writeFileSync(join(source, "he-diverge.txt"), "diverge\n");
    sh(source, "git", "add", "he-diverge.txt");
    sh(source, "git", "commit", "-qm", "diverge main");
    sh(source, "git", "cherry-pick", he1, he2);
    const halfEmptyRes = await teardownTaskRepo({ task: "feat/cherry-plus-empty" }, source, { taskRoot });
    expect(halfEmptyRes.status).toBe("branch_unmerged");

    // 5. Branch containing a merge commit with an unmerged edit must refuse cherry matching.
    const mergeEditEnsured = await ensureTaskRepo(
      { branch: "feat/merge-edit", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    const mergeEditWt = (mergeEditEnsured as { worktree: string }).worktree;
    writeFileSync(join(mergeEditWt, "me1.txt"), "me1\n");
    sh(mergeEditWt, "git", "add", "me1.txt");
    sh(mergeEditWt, "git", "commit", "-qm", "me1");
    const me1 = sh(mergeEditWt, "git", "rev-parse", "HEAD");
    writeFileSync(join(source, "main-side.txt"), "side\n");
    sh(source, "git", "add", "main-side.txt");
    sh(source, "git", "commit", "-qm", "main side");
    sh(source, "git", "cherry-pick", me1);
    sh(mergeEditWt, "git", "merge", "--no-commit", "--no-ff", "main");
    writeFileSync(join(mergeEditWt, "evil.txt"), "only inside merge commit\n");
    sh(mergeEditWt, "git", "add", "evil.txt");
    sh(mergeEditWt, "git", "commit", "-qm", "merge with extra edit");
    const mergeEditRes = await teardownTaskRepo({ task: "feat/merge-edit" }, source, { taskRoot });
    expect(mergeEditRes.status).toBe("branch_unmerged");

    // 6. Duplicate patch-id commits where only ONE was cherry-picked must refuse (multiplicity check).
    const dupBaseLines = [
      "sec1",
      "ctx1",
      "ctx2",
      "ctx3",
      "OLD",
      "post1",
      "post2",
      "post3",
      "pad1",
      "pad2",
      "sec2",
      "ctx1",
      "ctx2",
      "ctx3",
      "OLD",
      "post1",
      "post2",
      "post3",
      "",
    ];
    writeFileSync(join(source, "dup.txt"), dupBaseLines.join("\n"));
    sh(source, "git", "add", "dup.txt");
    sh(source, "git", "commit", "-qm", "seed dup");
    const dupEnsured = await ensureTaskRepo(
      { branch: "feat/dup-patch", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    const dupWt = (dupEnsured as { worktree: string }).worktree;
    // Commit 1 edits only the first block (OLD -> NEW).
    const afterC1 = [...dupBaseLines];
    afterC1[4] = "NEW";
    writeFileSync(join(dupWt, "dup.txt"), afterC1.join("\n"));
    sh(dupWt, "git", "add", "dup.txt");
    sh(dupWt, "git", "commit", "-qm", "dup c1");
    const dupC1 = sh(dupWt, "git", "rev-parse", "HEAD");
    // Commit 2 makes an identical hunk edit with identical 3-line context in block 2.
    const afterC2 = [...afterC1];
    afterC2[14] = "NEW";
    writeFileSync(join(dupWt, "dup.txt"), afterC2.join("\n"));
    sh(dupWt, "git", "add", "dup.txt");
    sh(dupWt, "git", "commit", "-qm", "dup c2");
    const dupC2 = sh(dupWt, "git", "rev-parse", "HEAD");
    // Prove the fixture really exercises duplicate patch-ids.
    const pidOf = (sha: string) =>
      execFileSync("git", ["patch-id", "--stable"], {
        input: execFileSync("git", ["-C", dupWt, "show", "-p", sha], { encoding: "utf8" }),
        encoding: "utf8",
      })
        .trim()
        .split(/\s+/)[0];
    expect(pidOf(dupC1)).toBe(pidOf(dupC2));
    // Main diverges and cherry-picks ONLY dupC1, leaving dupC2 unmerged.
    writeFileSync(join(source, "dup-diverge.txt"), "d\n");
    sh(source, "git", "add", "dup-diverge.txt");
    sh(source, "git", "commit", "-qm", "diverge before dup");
    sh(source, "git", "cherry-pick", dupC1);
    const dupRes = await teardownTaskRepo({ task: "feat/dup-patch" }, source, { taskRoot });
    expect(dupRes.status).toBe("branch_unmerged");
  });

  test("ignores color.ui=always and custom format.pretty during squash and cherry detection", async () => {
    const taskRoot = tempDir("git-config-tasks");
    const source = makeSourceRepo("git-config", []);
    sh(source, "git", "config", "color.ui", "always");
    sh(source, "git", "config", "color.diff", "always");
    sh(source, "git", "config", "format.pretty", "tformat:");

    // Squash case under noisy git config.
    const sqEnsured = await ensureTaskRepo(
      { branch: "feat/cfg-squash", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    const sqWt = (sqEnsured as { worktree: string }).worktree;
    writeFileSync(join(sqWt, "s.txt"), "s\n");
    sh(sqWt, "git", "add", "s.txt");
    sh(sqWt, "git", "commit", "-qm", "s");
    sh(source, "git", "merge", "--squash", "-q", "feat/cfg-squash");
    sh(source, "git", "commit", "-qm", "squash s");
    const sqRes = await teardownTaskRepo({ task: "feat/cfg-squash" }, source, { taskRoot });
    expect(sqRes.status).toBe("torn_down");

    // Multi-commit cherry-pick case under noisy git config.
    const chEnsured = await ensureTaskRepo(
      { branch: "feat/cfg-cherry", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    const chWt = (chEnsured as { worktree: string }).worktree;
    writeFileSync(join(chWt, "c1.txt"), "c1\n");
    sh(chWt, "git", "add", "c1.txt");
    sh(chWt, "git", "commit", "-qm", "c1");
    const c1 = sh(chWt, "git", "rev-parse", "HEAD");
    writeFileSync(join(chWt, "c2.txt"), "c2\n");
    sh(chWt, "git", "add", "c2.txt");
    sh(chWt, "git", "commit", "-qm", "c2");
    const c2 = sh(chWt, "git", "rev-parse", "HEAD");
    writeFileSync(join(source, "cfg-other.txt"), "o\n");
    sh(source, "git", "add", "cfg-other.txt");
    sh(source, "git", "commit", "-qm", "other");
    sh(source, "git", "cherry-pick", c1, c2);
    const chRes = await teardownTaskRepo({ task: "feat/cfg-cherry" }, source, { taskRoot });
    expect(chRes.status).toBe("torn_down");
  });

  test("refuses protected branches inside a task workspace and preserves prune mode / expected snapshot guards", async () => {
    const taskRoot = tempDir("protected-and-drift-tasks");
    const { source } = makeRemoteRepo("protected-and-drift");

    // 1. Protected branch (`main`) checked out inside a task workspace while primary is detached.
    const ensured = await ensureTaskRepo(
      { branch: "feat/switch-to-main", source_path: source, base_ref: "origin/main" },
      source,
      { taskRoot },
    );
    const wt = (ensured as { worktree: string }).worktree;
    sh(source, "git", "checkout", "-q", "--detach", "HEAD");
    sh(wt, "git", "checkout", "-q", "main");
    writeFileSync(join(wt, "unpushed-main.txt"), "important\n");
    sh(wt, "git", "add", "unpushed-main.txt");
    sh(wt, "git", "commit", "-qm", "unpushed main commit");
    const mainSha = sh(wt, "git", "rev-parse", "HEAD");

    const protRes = await teardownTaskRepo({ task: "feat/switch-to-main" }, source, { taskRoot });
    expect(protRes.status).toBe("protected_branch");
    expect(existsSync(wt)).toBe(true);
    expect(sh(source, "git", "rev-parse", "refs/heads/main")).toBe(mainSha);

    // Also prove checkBranchMerged itself never matches local `refs/heads/main` against itself.
    const { checkBranchMerged, getRepoCommonDir, resolveRepoMergeContext } = await import("./git.ts");
    const commonDir = (await getRepoCommonDir(source))!;
    const mergeCtx = await resolveRepoMergeContext(commonDir);
    const selfCheck = await checkBranchMerged(commonDir, "main", mainSha, mergeCtx, {
      mode: "teardown",
      upstream: "origin/main",
    });
    expect(selfCheck.merged).toBe(false);

    // 2. mergeMode="prune" and expectedWorktrees prevent open-PR downgrade and HEAD drift.
    const openEnsured = await ensureTaskRepo(
      { branch: "feat/open-drift", source_path: source, base_ref: "origin/main" },
      source,
      { taskRoot },
    );
    const openWt = (openEnsured as { worktree: string }).worktree;
    writeFileSync(join(openWt, "o1.txt"), "o1\n");
    sh(openWt, "git", "add", "o1.txt");
    sh(openWt, "git", "commit", "-qm", "o1");
    sh(openWt, "git", "push", "-q", "-u", "origin", "feat/open-drift");
    const s1 = sh(openWt, "git", "rev-parse", "HEAD");

    const pruneModeRes = await teardownTaskRepo({ task: "feat/open-drift" }, source, {
      taskRoot,
      mergeMode: "prune",
    });
    expect(pruneModeRes.status).toBe("branch_unmerged");

    // Simulate drift between scan (s1) and teardown execution (s2) under allowUpstreamGone.
    writeFileSync(join(openWt, "o2.txt"), "o2\n");
    sh(openWt, "git", "add", "o2.txt");
    sh(openWt, "git", "commit", "-qm", "o2");
    const driftRes = await teardownTaskRepo({ task: "feat/open-drift" }, source, {
      taskRoot,
      mergeMode: "prune",
      allowUpstreamGone: true,
      expectedWorktrees: new Map([[realpathSync(openWt), { branch: "feat/open-drift", headSha: s1 }]]),
    });
    expect(driftRes.status).toBe("workspace_changed");
    expect(existsSync(openWt)).toBe(true);
  });
});

describe("remove_task_lane ownership guard", () => {
  test("refuses a lane with a live owner, removes it after release", async () => {
    const taskRoot = tempDir("lane-owned-tasks");
    const source = makeSourceRepo("lane-owned", ["task/multi", "feat/lane"]);
    const canonical = await ensureTaskRepo(
      { branch: "task/multi", source_path: source },
      source,
      { taskRoot },
    );
    expect(canonical.status).toBe("attached");
    const lane = await ensureTaskRepo(
      { branch: "feat/lane", source_path: source, task: "task/multi", slot: "backport" },
      source,
      { taskRoot },
    );
    expect(lane.status).toBe("attached");
    const lanePath = (lane as { worktree: string }).worktree;

    const lease = await acquireOwnerLease(taskRoot, realpathSync(lanePath));
    expect(lease.ok).toBe(true);
    try {
      const blocked = await removeTaskLane(
        { task: "task/multi", path: lanePath },
        source,
        { taskRoot },
      );
      expect(blocked.status).toBe("owner_active");
      expect(existsSync(lanePath)).toBe(true);
    } finally {
      if (lease.ok) releaseOwnerLease(lease.lease);
    }
    const removed = await removeTaskLane(
      { task: "task/multi", path: lanePath },
      source,
      { taskRoot },
    );
    expect(removed.status).toBe("removed");
    expect(existsSync(lanePath)).toBe(false);
  });
});

describe("pre-flight Git writeability guard", () => {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  test("teardown refuses without deleting worktree files when .git, .git/worktrees, or branch ref dir is unwritable, then succeeds once writable", async (t) => {
    if (isRoot) {
      t.skip("root bypasses 0555 directory permissions");
      return;
    }
    const taskRoot = tempDir("preflight-td-tasks");
    const source = makeSourceRepo("preflight-td", []);
    const ensured = await ensureTaskRepo(
      { branch: "feat/preflight_td", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    expect(ensured.status).toBe("created");
    const wt = (ensured as { worktree: string }).worktree;
    const gitDir = join(source, ".git");
    const worktreesDir = join(gitDir, "worktrees");
    const branchRefDir = join(gitDir, "refs", "heads", "feat");

    // 1. Read-only .git/worktrees (mirrors sandbox EPERM on worktree admin dir).
    chmodSync(worktreesDir, 0o555);
    try {
      const blocked = await teardownTaskRepo({ task: "feat/preflight_td" }, source, { taskRoot });
      expect(blocked.status).toBe("error");
      expect(existsSync(join(wt, "README.md"))).toBe(true);
      expect(existsSync(join(wt, ".git"))).toBe(true);
      expect(sh(source, "git", "branch", "--list", "feat/preflight_td")).not.toBe("");
    } finally {
      chmodSync(worktreesDir, 0o755);
    }

    // 2. Read-only .git root (blocks packed-refs.lock / admin writes).
    chmodSync(gitDir, 0o555);
    try {
      const blocked = await teardownTaskRepo({ task: "feat/preflight_td" }, source, { taskRoot });
      expect(blocked.status).toBe("error");
      expect(existsSync(join(wt, "README.md"))).toBe(true);
      expect(existsSync(join(wt, ".git"))).toBe(true);
    } finally {
      chmodSync(gitDir, 0o755);
    }

    // 3. Read-only loose ref parent dir (.git/refs/heads/feat) stops before removing worktree.
    if (existsSync(branchRefDir)) {
      chmodSync(branchRefDir, 0o555);
      try {
        const blocked = await teardownTaskRepo({ task: "feat/preflight_td" }, source, { taskRoot });
        expect(blocked.status).toBe("error");
        expect(existsSync(join(wt, "README.md"))).toBe(true);
        expect(existsSync(join(wt, ".git"))).toBe(true);
      } finally {
        chmodSync(branchRefDir, 0o755);
      }
    }

    // 4. Read-only logical guards (e.g. task_dirty) still run before writeability preflight.
    writeFileSync(join(wt, "dirty-untracked.txt"), "wip\n");
    chmodSync(gitDir, 0o555);
    try {
      const dirtyRes = await teardownTaskRepo({ task: "feat/preflight_td" }, source, { taskRoot });
      expect(dirtyRes.status).toBe("task_dirty");
    } finally {
      chmodSync(gitDir, 0o755);
      rmSync(join(wt, "dirty-untracked.txt"));
    }

    // 5. Read-only workspace dir stops before deleting any worktree.
    const ws = taskWorkspacePath("feat/preflight_td", taskRoot);
    chmodSync(ws, 0o555);
    try {
      const blockedWs = await teardownTaskRepo({ task: "feat/preflight_td" }, source, { taskRoot });
      expect(blockedWs.status).toBe("error");
      expect(existsSync(join(wt, "README.md"))).toBe(true);
    } finally {
      chmodSync(ws, 0o755);
    }

    // 6. Read-only specs/ dir with removable *.md stops before deleting any worktree.
    const specsDir = join(ws, "specs");
    mkdirSync(specsDir, { recursive: true });
    writeFileSync(join(specsDir, "api.md"), "spec\n");
    chmodSync(specsDir, 0o555);
    try {
      const blockedSpecs = await teardownTaskRepo({ task: "feat/preflight_td" }, source, { taskRoot });
      expect(blockedSpecs.status).toBe("error");
      expect(existsSync(join(wt, "README.md"))).toBe(true);
      expect(existsSync(join(specsDir, "api.md"))).toBe(true);
    } finally {
      chmodSync(specsDir, 0o755);
    }

    // Once writable, rerun cleans worktree, branch, registration, and workspace cleanly with zero leftover probe files.
    const ok = await teardownTaskRepo({ task: "feat/preflight_td" }, source, { taskRoot });
    expect(ok.status).toBe("torn_down");
    expect(existsSync(wt)).toBe(false);
    expect(sh(source, "git", "branch", "--list", "feat/preflight_td")).toBe("");
    expect(sh(source, "git", "worktree", "list", "--porcelain")).not.toContain(wt);
    expect(readdirSync(gitDir).some((f) => f.startsWith(".agent-kit-write-probe-"))).toBe(false);
    expect(readdirSync(taskRoot).some((f) => f.startsWith(".agent-kit-write-probe-"))).toBe(false);
  });

  test("multi-repo teardown leaves repo A untouched when repo B git admin dir is unwritable", async (t) => {
    if (isRoot) {
      t.skip("root bypasses 0555 directory permissions");
      return;
    }
    const built = await buildMultiRepoWorkspace("preflight-multi");
    const repoBWorktrees = join(built.repos.b.source, ".git", "worktrees");
    chmodSync(repoBWorktrees, 0o555);
    try {
      const blocked = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
        taskRoot: built.taskRoot,
      });
      expect(blocked.status).toBe("error");
      // Neither repo A nor repo B lost any files or branches.
      expect(existsSync(join(built.repos.a.canonical, "README.md"))).toBe(true);
      expect(existsSync(join(built.repos.b.canonical, "README.md"))).toBe(true);
      expect(sh(built.repos.a.source, "git", "branch", "--list", "task/multi")).not.toBe("");
      expect(sh(built.repos.b.source, "git", "branch", "--list", "task/multi")).not.toBe("");
    } finally {
      chmodSync(repoBWorktrees, 0o755);
    }
    const ok = await teardownTaskRepo({ task: "task/multi" }, built.taskRoot, {
      taskRoot: built.taskRoot,
    });
    expect(ok.status).toBe("torn_down");
    expect(existsSync(built.workspace)).toBe(false);
  });

  test("remove_task_lane refuses without deleting lane files when .git/worktrees is unwritable, then succeeds once writable", async (t) => {
    if (isRoot) {
      t.skip("root bypasses 0555 directory permissions");
      return;
    }
    const taskRoot = tempDir("preflight-lane-tasks");
    const source = makeSourceRepo("preflight-lane", ["task/preflight", "feat/lane_ro"]);
    const canonical = await ensureTaskRepo(
      { branch: "task/preflight", source_path: source },
      source,
      { taskRoot },
    );
    expect(canonical.status).toBe("attached");
    const lane = await ensureTaskRepo(
      { branch: "feat/lane_ro", source_path: source, task: "task/preflight", slot: "ro" },
      source,
      { taskRoot },
    );
    expect(lane.status).toBe("attached");
    const lanePath = (lane as { worktree: string }).worktree;
    const worktreesDir = join(source, ".git", "worktrees");

    chmodSync(worktreesDir, 0o555);
    try {
      const blocked = await removeTaskLane({ task: "task/preflight", path: lanePath }, source, { taskRoot });
      expect(blocked.status).toBe("error");
      expect(existsSync(join(lanePath, "README.md"))).toBe(true);
      expect(existsSync(join(lanePath, ".git"))).toBe(true);
      expect(sh(source, "git", "branch", "--list", "feat/lane_ro")).not.toBe("");
    } finally {
      chmodSync(worktreesDir, 0o755);
    }

    const ok = await removeTaskLane({ task: "task/preflight", path: lanePath }, source, { taskRoot });
    expect(ok.status).toBe("removed");
    expect(existsSync(lanePath)).toBe(false);
    expect(sh(source, "git", "branch", "--list", "feat/lane_ro")).toBe("");
  });
});
