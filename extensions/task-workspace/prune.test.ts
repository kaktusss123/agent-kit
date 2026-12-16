/**
 * prune_task_workspaces tests: pure-Git classification and safe cleanup of
 * managed task workspaces across dry-run, --apply, --fetch, --include-gone,
 * and --path scopes, preserving all safety invariants.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after as afterAll, describe, test } from "node:test";
import { expect } from "../../tests/support/expect.ts";
import { ensureTaskRepo, pruneTaskWorkspaces } from "./flows.ts";
import { taskWorkspacePath } from "./git.ts";
import { acquireOwnerLease, releaseOwnerLease } from "./owner-lock.ts";

let rootDir: string | null = null;

function tempDir(prefix: string): string {
  rootDir ??= mkdtempSync(join(tmpdir(), "prune-"));
  const dir = join(rootDir, prefix + "-" + Math.random().toString(36).slice(2, 8));
  mkdirSync(dir, { recursive: true });
  return dir;
}

afterAll(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

function sh(cwd: string, ...cmd: string[]): string {
  return execFileSync(cmd[0]!, cmd.slice(1), { cwd, encoding: "utf8" }).trim();
}

function makeRemoteRepo(name: string, dirName = "repo"): { remote: string; source: string; forge: string } {
  const base = tempDir(name);
  const remote = join(base, "origin.git");
  const source = join(base, dirName);
  const forge = join(base, "forge");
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
  sh(base, "git", "clone", "-q", remote, forge);
  sh(forge, "git", "config", "user.email", "forge@example.invalid");
  sh(forge, "git", "config", "user.name", "Forge");
  return { remote, source, forge };
}

async function createCommittedTask(
  taskRoot: string,
  source: string,
  branch: string,
  file: string,
  content: string,
  push = true,
): Promise<string> {
  const ensured = await ensureTaskRepo(
    { branch, source_path: source, base_ref: "origin/main" },
    source,
    { taskRoot },
  );
  expect(ensured.status).toBe("created");
  const wt = (ensured as { worktree: string }).worktree;
  writeFileSync(join(wt, file), content);
  sh(wt, "git", "add", file);
  sh(wt, "git", "commit", "-qm", `work ${branch}`);
  if (push) sh(wt, "git", "push", "-q", "-u", "origin", branch);
  return wt;
}

describe("pruneTaskWorkspaces", () => {
  test("dry-run classifies merged (ancestor/squash/cherry), upstream_gone, and all safety guards without deleting anything", async () => {
    const taskRoot = tempDir("prune-classify-tasks");
    const { source, forge } = makeRemoteRepo("classify");

    // 1. Regular merge commit (ancestor).
    const wtAnc = await createCommittedTask(taskRoot, source, "feat/ancestor", "anc.txt", "anc\n");
    sh(forge, "git", "fetch", "-q", "origin");
    sh(forge, "git", "merge", "--no-ff", "-q", "origin/feat/ancestor", "-m", "merge anc");
    sh(forge, "git", "push", "-q", "origin", "main");
    sh(forge, "git", "push", "-q", "origin", "--delete", "feat/ancestor");

    // 2. Squash merge.
    const wtSquash = await createCommittedTask(taskRoot, source, "feat/squash", "sq.txt", "sq\n");
    sh(forge, "git", "fetch", "-q", "origin");
    sh(forge, "git", "merge", "--squash", "-q", "origin/feat/squash");
    sh(forge, "git", "commit", "-qm", "squash sq");
    sh(forge, "git", "push", "-q", "origin", "main");
    sh(forge, "git", "push", "-q", "origin", "--delete", "feat/squash");

    // 3. Rebase / cherry-pick multi-commit merge.
    const wtCherry = await createCommittedTask(taskRoot, source, "feat/cherry", "ch1.txt", "ch1\n", false);
    const ch1 = sh(wtCherry, "git", "rev-parse", "HEAD");
    writeFileSync(join(wtCherry, "ch2.txt"), "ch2\n");
    sh(wtCherry, "git", "add", "ch2.txt");
    sh(wtCherry, "git", "commit", "-qm", "work feat/cherry 2");
    const ch2 = sh(wtCherry, "git", "rev-parse", "HEAD");
    sh(wtCherry, "git", "push", "-q", "-u", "origin", "feat/cherry");
    sh(forge, "git", "fetch", "-q", "origin");
    sh(forge, "git", "cherry-pick", ch1, ch2);
    sh(forge, "git", "push", "-q", "origin", "main");
    sh(forge, "git", "push", "-q", "origin", "--delete", "feat/cherry");

    // 4. Upstream gone without matching patch (e.g. closed PR or conflict-edited squash).
    const wtGone = await createCommittedTask(taskRoot, source, "feat/gone", "gone.txt", "gone\n");
    sh(forge, "git", "push", "-q", "origin", "--delete", "feat/gone");

    // 5. Open PR branch: pushed to live upstream, NOT merged into main -> MUST stay kept!
    const wtOpenPr = await createCommittedTask(taskRoot, source, "feat/open-pr", "open.txt", "open\n");

    // 6. Dirty squash-merged worktree -> MUST stay kept!
    const wtDirty = await createCommittedTask(taskRoot, source, "feat/dirty-merged", "dm.txt", "dm\n");
    sh(forge, "git", "fetch", "-q", "origin");
    sh(forge, "git", "merge", "--squash", "-q", "origin/feat/dirty-merged");
    sh(forge, "git", "commit", "-qm", "squash dm");
    sh(forge, "git", "push", "-q", "origin", "main");
    writeFileSync(join(wtDirty, "wip.txt"), "uncommitted\n");

    // 7. Owned squash-merged worktree -> MUST stay kept!
    const wtOwned = await createCommittedTask(taskRoot, source, "feat/owned-merged", "om.txt", "om\n");
    sh(forge, "git", "fetch", "-q", "origin");
    sh(forge, "git", "merge", "--squash", "-q", "origin/feat/owned-merged");
    sh(forge, "git", "commit", "-qm", "squash om");
    sh(forge, "git", "push", "-q", "origin", "main");

    // 8. Merged worktree that is caller's current cwd -> MUST stay kept!
    const wtCwd = await createCommittedTask(taskRoot, source, "feat/cwd-merged", "cwd.txt", "cwd\n");
    sh(forge, "git", "fetch", "-q", "origin");
    sh(forge, "git", "merge", "--squash", "-q", "origin/feat/cwd-merged");
    sh(forge, "git", "commit", "-qm", "squash cwd");
    sh(forge, "git", "push", "-q", "origin", "main");

    // Refresh local refs once.
    sh(source, "git", "fetch", "-q", "--prune", "origin");

    const lease = await acquireOwnerLease(taskRoot, realpathSync(wtOwned));
    expect(lease.ok).toBe(true);
    try {
      const dry = await pruneTaskWorkspaces({}, wtCwd, { taskRoot });
      expect(dry.status).toBe("dry_run");
      expect(dry.apply).toBe(false);
      expect(dry.removed).toEqual([]);
      const mergedList = dry.merged as { identity: string; worktrees: { mergedBy: string }[] }[];
      expect(mergedList.map((x) => x.identity).sort()).toEqual([
        "feat/ancestor",
        "feat/cherry",
        "feat/squash",
      ]);
      const methodById = new Map(mergedList.map((x) => [x.identity, x.worktrees[0]!.mergedBy]));
      expect(methodById.get("feat/ancestor")).toBe("ancestor");
      expect(methodById.get("feat/squash")).toBe("squash");
      expect(methodById.get("feat/cherry")).toBe("cherry");
      expect((dry.upstream_gone as { identity: string }[]).map((x) => x.identity)).toEqual([
        "feat/gone",
      ]);

      const keptById = new Map(
        (dry.kept as { identity: string; reason: string }[]).map((k) => [k.identity, k.reason]),
      );
      expect(keptById.get("feat/open-pr")).toBe("unmerged");
      expect(keptById.get("feat/dirty-merged")).toBe("dirty");
      expect(keptById.get("feat/owned-merged")).toBe("owner_active");
      expect(keptById.get("feat/cwd-merged")).toBe("current_cwd");

      // Nothing removed on dry-run.
      for (const p of [wtAnc, wtSquash, wtCherry, wtGone, wtOpenPr, wtDirty, wtOwned, wtCwd]) {
        expect(existsSync(p)).toBe(true);
      }

      // Apply without --include-gone removes ONLY the 3 proven merged workspaces.
      const applied = await pruneTaskWorkspaces({ apply: true }, wtCwd, { taskRoot });
      expect(applied.status).toBe("pruned");
      expect((applied.removed as { identity: string }[]).map((x) => x.identity).sort()).toEqual([
        "feat/ancestor",
        "feat/cherry",
        "feat/squash",
      ]);
      expect(applied.failed).toEqual([]);
      expect(existsSync(wtAnc)).toBe(false);
      expect(existsSync(wtSquash)).toBe(false);
      expect(existsSync(wtCherry)).toBe(false);
      // Gone + all kept stay untouched.
      for (const p of [wtGone, wtOpenPr, wtDirty, wtOwned, wtCwd]) {
        expect(existsSync(p)).toBe(true);
      }

      // Apply WITH --include-gone now removes feat/gone and still protects open-pr/dirty/owned/cwd.
      const withGone = await pruneTaskWorkspaces({ apply: true, include_gone: true }, wtCwd, { taskRoot });
      expect((withGone.removed as { identity: string }[]).map((x) => x.identity)).toEqual(["feat/gone"]);
      expect(existsSync(wtGone)).toBe(false);
      expect(sh(source, "git", "branch", "--list", "feat/gone")).toBe("");
      for (const p of [wtOpenPr, wtDirty, wtOwned, wtCwd]) {
        expect(existsSync(p)).toBe(true);
      }
    } finally {
      if (lease.ok) releaseOwnerLease(lease.lease);
    }
  });

  test("--fetch refreshes remote refs before classifying and handles local-only repos cleanly", async () => {
    const taskRoot = tempDir("prune-fetch-tasks");
    const { source, forge } = makeRemoteRepo("fetch");

    const wt = await createCommittedTask(taskRoot, source, "feat/remote-squash", "rf.txt", "rf\n");
    sh(forge, "git", "fetch", "-q", "origin");
    sh(forge, "git", "merge", "--squash", "-q", "origin/feat/remote-squash");
    sh(forge, "git", "commit", "-qm", "remote squash");
    sh(forge, "git", "push", "-q", "origin", "main");
    sh(forge, "git", "push", "-q", "origin", "--delete", "feat/remote-squash");

    // Without --fetch, local origin/main is stale so branch looks unmerged.
    const stale = await pruneTaskWorkspaces({}, source, { taskRoot });
    expect(stale.merged).toEqual([]);

    // With --fetch + --apply, prune fetches --prune --all and detects + deletes it.
    const fresh = await pruneTaskWorkspaces({ fetch: true, apply: true }, source, { taskRoot });
    expect(fresh.fetch_errors).toEqual([]);
    expect((fresh.removed as { identity: string }[]).map((x) => x.identity)).toEqual([
      "feat/remote-squash",
    ]);
    expect(existsSync(wt)).toBe(false);
  });

  test("--path scopes prune to one repo and multi-repo workspaces require all repos eligible", async () => {
    const taskRoot = tempDir("prune-scope-tasks");
    const repoA = makeRemoteRepo("scope-a", "repo-a");
    const repoB = makeRemoteRepo("scope-b", "repo-b");

    // RepoA-only merged task.
    const wtA = await createCommittedTask(taskRoot, repoA.source, "feat/only-a", "a.txt", "a\n");
    sh(repoA.forge, "git", "fetch", "-q", "origin");
    sh(repoA.forge, "git", "merge", "--squash", "-q", "origin/feat/only-a");
    sh(repoA.forge, "git", "commit", "-qm", "squash a");
    sh(repoA.forge, "git", "push", "-q", "origin", "main");
    sh(repoA.source, "git", "fetch", "-q", "--prune", "origin");

    // RepoB-only merged task.
    const wtB = await createCommittedTask(taskRoot, repoB.source, "feat/only-b", "b.txt", "b\n");
    sh(repoB.forge, "git", "fetch", "-q", "origin");
    sh(repoB.forge, "git", "merge", "--squash", "-q", "origin/feat/only-b");
    sh(repoB.forge, "git", "commit", "-qm", "squash b");
    sh(repoB.forge, "git", "push", "-q", "origin", "main");
    sh(repoB.source, "git", "fetch", "-q", "--prune", "origin");

    // Multi-repo workspace: repoA merged, repoB still unmerged -> MUST NOT be pruned!
    await createCommittedTask(taskRoot, repoA.source, "feat/multi-half", "ma.txt", "ma\n");
    await createCommittedTask(taskRoot, repoB.source, "feat/multi-half", "mb.txt", "mb\n");
    sh(repoA.forge, "git", "fetch", "-q", "origin");
    sh(repoA.forge, "git", "merge", "--squash", "-q", "origin/feat/multi-half");
    sh(repoA.forge, "git", "commit", "-qm", "squash ma");
    sh(repoA.forge, "git", "push", "-q", "origin", "main");
    sh(repoA.source, "git", "fetch", "-q", "--prune", "origin");

    const scoped = await pruneTaskWorkspaces({ apply: true, path: repoA.source }, repoA.source, {
      taskRoot,
    });
    expect((scoped.removed as { identity: string }[]).map((x) => x.identity)).toEqual(["feat/only-a"]);
    expect(existsSync(wtA)).toBe(false);
    // RepoB-only task was out of scope -> untouched!
    expect(existsSync(wtB)).toBe(true);
    // Half-merged multi-repo workspace was kept as unmerged!
    expect(existsSync(taskWorkspacePath("feat/multi-half", taskRoot))).toBe(true);
    const keptMulti = scoped.kept as { identity: string; reason: string }[];
    expect(keptMulti).toHaveLength(1);
    expect(keptMulti[0]).toMatchObject({ identity: "feat/multi-half", reason: "unmerged" });
  });

  test("protects protected branches, local-only feature HEADs, tag-shadowed gone upstreams, branch_in_use, and in-scope layout_rejected", async () => {
    const taskRoot = tempDir("prune-hardening-tasks");
    const base = tempDir("prune-local-only");
    const localRepo = join(base, "local-repo");
    mkdirSync(localRepo, { recursive: true });
    sh(localRepo, "git", "init", "-q", "-b", "main");
    sh(localRepo, "git", "config", "user.email", "test@example.invalid");
    sh(localRepo, "git", "config", "user.name", "Test");
    writeFileSync(join(localRepo, "README.md"), "init\n");
    sh(localRepo, "git", "add", "-A");
    sh(localRepo, "git", "commit", "-qm", "init");

    // 1. Local-only repo: primary HEAD on unrelated feature branch `feat/other` must NOT mark `feat/child` merged.
    const childEnsured = await ensureTaskRepo(
      { branch: "feat/child", source_path: localRepo, base_ref: "main" },
      localRepo,
      { taskRoot },
    );
    const childWt = (childEnsured as { worktree: string }).worktree;
    writeFileSync(join(childWt, "child.txt"), "c\n");
    sh(childWt, "git", "add", "child.txt");
    sh(childWt, "git", "commit", "-qm", "child work");
    sh(localRepo, "git", "checkout", "-q", "-b", "feat/other", "feat/child");

    // 2. Branch tracking a deleted local branch `base-local` shadowed by tag `refs/tags/base-local` -> upstream_gone.
    sh(localRepo, "git", "branch", "base-local", "main");
    const tagShadowEnsured = await ensureTaskRepo(
      { branch: "feat/tag-shadow", source_path: localRepo, base_ref: "base-local" },
      localRepo,
      { taskRoot },
    );
    const tagShadowWt = (tagShadowEnsured as { worktree: string }).worktree;
    writeFileSync(join(tagShadowWt, "ts.txt"), "ts\n");
    sh(tagShadowWt, "git", "add", "ts.txt");
    sh(tagShadowWt, "git", "commit", "-qm", "ts");
    sh(tagShadowWt, "git", "branch", "--set-upstream-to=base-local");
    sh(localRepo, "git", "tag", "base-local", "main");
    sh(localRepo, "git", "branch", "-D", "base-local");

    // 3. Worktree checked out on protected branch `main` (primary is on `feat/other`) -> protected_branch.
    const protEnsured = await ensureTaskRepo(
      { branch: "feat/holds-main", source_path: localRepo, base_ref: "main" },
      localRepo,
      { taskRoot },
    );
    const protWt = (protEnsured as { worktree: string }).worktree;
    sh(protWt, "git", "checkout", "-q", "main");

    // 4. Definite in-scope workspace with a detached/broken linked worktree -> kept as layout_rejected even with --path!
    const badLayoutEnsured = await ensureTaskRepo(
      { branch: "feat/bad-layout", source_path: localRepo, base_ref: "main" },
      localRepo,
      { taskRoot },
    );
    expect(badLayoutEnsured.status).toBe("created");
    sh((badLayoutEnsured as { worktree: string }).worktree, "git", "checkout", "-q", "--detach");

    // 5. Merged branch also checked out in an external worktree -> kept as branch_in_use.
    const inUseEnsured = await ensureTaskRepo(
      { branch: "feat/in-use", source_path: localRepo, base_ref: "main" },
      localRepo,
      { taskRoot },
    );
    expect(inUseEnsured.status).toBe("created");
    const externalWt = join(base, "external-wt");
    sh(localRepo, "git", "worktree", "add", "-q", "--force", externalWt, "feat/in-use");

    const res = await pruneTaskWorkspaces({ apply: true, include_gone: false, path: localRepo }, localRepo, {
      taskRoot,
    });
    expect(res.removed).toEqual([]);
    expect((res.upstream_gone as { identity: string }[]).map((x) => x.identity)).toEqual(["feat/tag-shadow"]);

    const keptById = new Map(
      (res.kept as { identity: string; reason: string }[]).map((k) => [k.identity, k.reason]),
    );
    expect(keptById.get("feat/child")).toBe("unmerged");
    expect(keptById.get("feat/holds-main")).toBe("protected_branch");
    expect(keptById.get("feat/bad-layout")).toBe("layout_rejected");
    expect(keptById.get("feat/in-use")).toBe("branch_in_use");

    // Protected branch `main` and all kept workspaces remain untouched.
    expect(existsSync(protWt)).toBe(true);
    expect(sh(localRepo, "git", "branch", "--list", "main")).not.toBe("");
  });

  test("prunes merged worktree and known artifacts while preserving unmanaged files and dirs, then skips empty workspace on rerun", async () => {
    const taskRoot = tempDir("prune-preserve-tasks");
    const { source, forge } = makeRemoteRepo("prune-preserve");

    const wt = await createCommittedTask(taskRoot, source, "feat/with-extras", "x.txt", "x\n");
    sh(forge, "git", "fetch", "-q", "origin");
    sh(forge, "git", "merge", "--squash", "-q", "origin/feat/with-extras");
    sh(forge, "git", "commit", "-qm", "squash with-extras");
    sh(forge, "git", "push", "-q", "origin", "main");
    sh(forge, "git", "push", "-q", "origin", "--delete", "feat/with-extras");
    sh(source, "git", "fetch", "-q", "--prune", "origin");

    const ws = taskWorkspacePath("feat/with-extras", taskRoot);
    writeFileSync(join(ws, "SPEC.md"), "spec\n");
    writeFileSync(join(ws, "run.log"), "log\n");
    writeFileSync(join(ws, "notes.txt"), "keep\n");
    mkdirSync(join(ws, "dev"), { recursive: true });
    writeFileSync(join(ws, "dev", "state.db"), "db\n");

    const dry = await pruneTaskWorkspaces({}, source, { taskRoot });
    expect(dry.merged).toHaveLength(1);
    expect((dry.merged as { artifacts: string[]; preserved: string[] }[])[0]).toMatchObject({
      artifacts: ["SPEC.md", "run.log"],
      preserved: ["dev", "notes.txt"],
    });

    const applied = await pruneTaskWorkspaces({ apply: true }, source, { taskRoot });
    expect(applied.failed).toEqual([]);
    expect((applied.removed as { identity: string; workspaceRemoved: boolean; preserved: string[] }[])).toMatchObject([
      {
        identity: "feat/with-extras",
        workspaceRemoved: false,
        preserved: ["dev", "notes.txt"],
      },
    ]);
    expect(existsSync(wt)).toBe(false);
    expect(sh(source, "git", "branch", "--list", "feat/with-extras")).toBe("");
    expect(existsSync(join(ws, "SPEC.md"))).toBe(false);
    expect(existsSync(join(ws, "run.log"))).toBe(false);
    expect(existsSync(join(ws, "notes.txt"))).toBe(true);
    expect(existsSync(join(ws, "dev", "state.db"))).toBe(true);

    // Second prune sees no worktrees left and leaves the remaining directory alone as empty_workspace.
    const rerun = await pruneTaskWorkspaces({ apply: true }, source, { taskRoot });
    expect(rerun.removed).toEqual([]);
    expect((rerun.kept as { identity: string; reason: string }[])).toMatchObject([
      { identity: "feat/with-extras", reason: "empty_workspace" },
    ]);
    expect(existsSync(join(ws, "dev", "state.db"))).toBe(true);

    // A workspace with a corrupted regular `.git` file is kept as layout_rejected (not empty_workspace or torn_down).
    const corruptEnsured = await ensureTaskRepo(
      { branch: "feat/corrupt-git", source_path: source, base_ref: "main" },
      source,
      { taskRoot },
    );
    expect(corruptEnsured.status).toBe("created");
    const corruptWt = (corruptEnsured as { worktree: string }).worktree;
    const corruptWs = taskWorkspacePath("feat/corrupt-git", taskRoot);
    writeFileSync(join(corruptWs, "SPEC.md"), "keep\n");
    writeFileSync(join(corruptWt, ".git"), "");
    const corruptPrune = await pruneTaskWorkspaces({ apply: true }, source, { taskRoot });
    expect(corruptPrune.removed).toEqual([]);
    const corruptKept = (corruptPrune.kept as { identity: string; reason: string }[]).find(
      (k) => k.identity === "feat/corrupt-git",
    );
    expect(corruptKept?.reason).toBe("layout_rejected");
    expect(existsSync(join(corruptWs, "SPEC.md"))).toBe(true);
  });
});
