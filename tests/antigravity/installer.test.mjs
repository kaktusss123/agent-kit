import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';
import { stripShimFromPath } from '../../extensions/task-workspace/cli.ts';
import { resolveStableNodePath } from '../../bin/lib/antigravity.mjs';

const repo = resolve(import.meta.dirname, '../..');
let sandbox;
afterEach(() => { if (sandbox) rmSync(sandbox, { recursive: true, force: true }); });

function fresh() {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'agent-kit-antigravity-')));
  const home = join(sandbox, 'home');
  const kit = join(sandbox, 'kit');
  const state = join(home, '.local/state/agent-kit');
  const config = join(home, '.gemini/config');
  const shared = join(home, '.agents');
  mkdirSync(home, { recursive: true });
  mkdirSync(kit, { recursive: true });
  for (const dir of ['bin', 'rules', 'skills', 'agent-skills', 'codex', 'antigravity']) {
    cpSync(join(repo, dir), join(kit, dir), { recursive: true });
  }
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: join(home, '.local/state'), PATH: stripShimFromPath(process.env.PATH ?? '') };
  for (const key of ['AGENT_KIT_ROOT', 'CODEX_HOME', 'PI_AGENT_DIR', 'CLAUDE_CONFIG_DIR', 'AGENT_TASK_ROOT']) {
    delete env[key];
  }
  function cli(args, checkout = kit) {
    return spawnSync(process.execPath, [join(checkout, 'bin/agent-kit'), ...args], { env, cwd: home, encoding: 'utf8' });
  }
  return { home, kit, env, cli, state, config, shared };
}

function ok(proc) { assert.equal(proc.status, 0, proc.stdout + proc.stderr); }
function text(path) { return readFileSync(path, 'utf8'); }
function entryExists(path) {
  try { lstatSync(path); return true; } catch { return false; }
}

test('Antigravity install links skills into ~/.agents/skills and plugin into ~/.gemini/config without touching foreign config', () => {
  const f = fresh();
  const alternateConfig = join(f.home, 'alternate-config');
  f.env.ANTIGRAVITY_CONFIG_DIR = alternateConfig;
  mkdirSync(join(f.config, 'skills'), { recursive: true });
  writeFileSync(join(f.config, 'hooks.json'), '{"user-hook": {}}\n');
  symlinkSync('/foreign/orchestration', join(f.config, 'skills/orchestration'));

  ok(f.cli(['install', 'antigravity']));
  assert.equal(text(join(f.state, 'hosts')), 'antigravity\n');
  assert.ok(!existsSync(alternateConfig));

  // Foreign files remain untouched, and no agent-kit skills are linked into ~/.gemini/config/skills.
  assert.equal(text(join(f.config, 'hooks.json')), '{"user-hook": {}}\n');
  assert.equal(readlinkSync(join(f.config, 'skills/orchestration')), '/foreign/orchestration');
  assert.ok(!existsSync(join(f.config, 'skills/git-task')));
  assert.ok(!existsSync(join(f.config, 'skills/spec')));
  assert.ok(!existsSync(join(f.config, 'skills/dev')));

  // Shared and entrypoint skills are linked in ~/.agents/skills.
  assert.equal(readlinkSync(join(f.shared, 'skills/git-task')), join(f.kit, 'skills/git-task'));
  assert.equal(readlinkSync(join(f.shared, 'skills/spec')), join(f.kit, 'agent-skills/spec'));
  assert.equal(readlinkSync(join(f.shared, 'skills/dev')), join(f.kit, 'agent-skills/dev'));
  assert.match(text(join(f.state, 'links-agents-skills.tsv')), /^skills\/git-task\t/m);
  assert.doesNotMatch(text(join(f.state, 'links-antigravity.tsv')), /^skills\//m);

  // All installed-addressable references inside spec/dev/workflow/rules resolve under ~/.agents/skills.
  const pluginDir = join(f.config, 'plugins/agent-kit');
  for (const [label, filePath] of [
    ['skills/spec/SKILL.md', join(f.shared, 'skills/spec/SKILL.md')],
    ['skills/dev/SKILL.md', join(f.shared, 'skills/dev/SKILL.md')],
    ['skills/git-task/references/antigravity/workflow.md', join(f.shared, 'skills/git-task/references/antigravity/workflow.md')],
    ['plugins/agent-kit/rules/AGENTS.md', join(pluginDir, 'rules/AGENTS.md')],
  ]) {
    const content = text(filePath);
    assert.doesNotMatch(content, /\$HOME\/\.gemini\/config\/skills\//, `${label} must not cite ~/.gemini/config/skills`);
    const refs = [...content.matchAll(/\$HOME\/\.agents\/skills\/[A-Za-z0-9._/-]+\.md/g)];
    assert.ok(refs.length, `missing installed-addressable references in ${label}`);
    for (const [ref] of refs) {
      assert.ok(existsSync(ref.replace('$HOME', f.home)), `${label}: ${ref}`);
    }
  }

  // Plugin manifest, merged rules, and hooks.json exist and are valid.
  assert.equal(JSON.parse(text(join(pluginDir, 'plugin.json'))).name, 'agent-kit');
  const rules = text(join(pluginDir, 'rules/AGENTS.md'));
  assert.match(rules, /^# Antigravity host binding/);
  assert.ok(rules.includes(text(join(f.kit, 'rules/AGENTS.md'))));
  assert.ok(Buffer.byteLength(rules, 'utf8') < 24000, 'merged rules must stay under Antigravity 24 KB per-file cap');

  const hooks = JSON.parse(text(join(pluginDir, 'hooks.json')));
  assert.ok(hooks['agent-kit-routing-guard']?.PreToolUse?.[0]?.hooks?.[0]?.command.includes('antigravity/hook.ts'));

  // Repeat install is idempotent.
  const beforeRules = readlinkSync(join(pluginDir, 'rules/AGENTS.md'));
  ok(f.cli(['install']));
  assert.equal(readlinkSync(join(pluginDir, 'rules/AGENTS.md')), beforeRules);

  // Uninstall removes owned plugin and shared skill links and leaves foreign config intact.
  ok(f.cli(['uninstall', 'antigravity']));
  assert.ok(!existsSync(join(f.shared, 'skills/spec')));
  assert.ok(!existsSync(join(f.shared, 'skills/git-task')));
  assert.ok(!existsSync(join(pluginDir, 'hooks.json')));
  assert.ok(!existsSync(join(pluginDir, 'rules/AGENTS.md')));
  assert.equal(text(join(f.config, 'hooks.json')), '{"user-hook": {}}\n');
  assert.equal(readlinkSync(join(f.config, 'skills/orchestration')), '/foreign/orchestration');
});

test('Codex and Antigravity share ~/.agents/skills without conflict and preserve it until the last consumer uninstalls', () => {
  const f = fresh();
  ok(f.cli(['install', 'codex']));
  ok(f.cli(['install', 'antigravity']));
  assert.equal(text(join(f.state, 'hosts')), 'codex\nantigravity\n');
  assert.equal(readlinkSync(join(f.shared, 'skills/git-task')), join(f.kit, 'skills/git-task'));
  assert.equal(readlinkSync(join(f.shared, 'skills/spec')), join(f.kit, 'agent-skills/spec'));
  assert.ok(!existsSync(join(f.config, 'skills/git-task')));

  // Uninstalling antigravity keeps shared ~/.agents/skills intact for codex.
  ok(f.cli(['uninstall', 'antigravity']));
  assert.ok(!existsSync(join(f.config, 'plugins/agent-kit/rules/AGENTS.md')));
  assert.equal(readlinkSync(join(f.shared, 'skills/git-task')), join(f.kit, 'skills/git-task'));
  assert.equal(readlinkSync(join(f.shared, 'skills/spec')), join(f.kit, 'agent-skills/spec'));

  // Uninstalling codex removes shared ~/.agents/skills now that no consumer remains.
  ok(f.cli(['uninstall', 'codex']));
  assert.ok(!existsSync(join(f.shared, 'skills/git-task')));
  assert.ok(!existsSync(join(f.shared, 'skills/spec')));
});

test('upgrade prunes legacy ~/.gemini/config/skills links and migrates links-codex-skills.tsv cleanly', () => {
  const f = fresh();
  mkdirSync(join(f.config, 'skills'), { recursive: true });
  mkdirSync(join(f.shared, 'skills'), { recursive: true });
  mkdirSync(f.state, { recursive: true });

  // Simulate an older install with Antigravity skills in ~/.gemini/config/skills and Codex skills in links-codex-skills.tsv.
  const oldAgyGitTask = join(f.kit, 'skills/git-task');
  const oldAgySpec = join(f.kit, 'antigravity/skills/spec');
  const oldCodexSpec = join(f.kit, 'codex/skills/spec');
  const oldCodexDev = join(f.kit, 'codex/skills/dev');
  symlinkSync(oldAgyGitTask, join(f.config, 'skills/git-task'));
  symlinkSync(oldAgySpec, join(f.config, 'skills/spec'));
  symlinkSync('/foreign/custom', join(f.config, 'skills/custom'));
  symlinkSync(oldAgyGitTask, join(f.shared, 'skills/git-task'));
  symlinkSync(oldCodexSpec, join(f.shared, 'skills/spec'));
  symlinkSync(oldCodexDev, join(f.shared, 'skills/dev'));

  writeFileSync(join(f.state, 'hosts'), 'codex\nantigravity\n');
  writeFileSync(
    join(f.state, 'links-antigravity.tsv'),
    `skills/git-task\t${oldAgyGitTask}\nskills/spec\t${oldAgySpec}\n`,
  );
  writeFileSync(
    join(f.state, 'links-codex-skills.tsv'),
    `skills/git-task\t${oldAgyGitTask}\nskills/spec\t${oldCodexSpec}\nskills/dev\t${oldCodexDev}\n`,
  );

  // Read-only status inspects legacy state without mutating disk.
  const statusBefore = f.cli(['status']);
  ok(statusBefore);
  assert.ok(existsSync(join(f.state, 'links-codex-skills.tsv')));
  assert.ok(!existsSync(join(f.state, 'links-agents-skills.tsv')));
  assert.match(statusBefore.stdout, /links-codex-skills\.tsv/);

  // Reconcile migrates links-codex-skills.tsv -> links-agents-skills.tsv, relinks spec/dev, and prunes ~/.gemini/config/skills.
  ok(f.cli(['install']));
  assert.ok(!existsSync(join(f.state, 'links-codex-skills.tsv')));
  assert.ok(existsSync(join(f.state, 'links-agents-skills.tsv')));
  assert.ok(!entryExists(join(f.config, 'skills/git-task')));
  assert.ok(!entryExists(join(f.config, 'skills/spec')));
  assert.equal(readlinkSync(join(f.config, 'skills/custom')), '/foreign/custom');
  assert.equal(readlinkSync(join(f.shared, 'skills/spec')), join(f.kit, 'agent-skills/spec'));
  assert.equal(readlinkSync(join(f.shared, 'skills/dev')), join(f.kit, 'agent-skills/dev'));
  assert.equal(readlinkSync(join(f.shared, 'skills/git-task')), join(f.kit, 'skills/git-task'));
});

test('uninstalling codex from a legacy codex+antigravity state migrates links-codex-skills.tsv while keeping shared skills', () => {
  const f = fresh();
  mkdirSync(join(f.shared, 'skills'), { recursive: true });
  mkdirSync(f.state, { recursive: true });
  const gitTask = join(f.kit, 'skills/git-task');
  symlinkSync(gitTask, join(f.shared, 'skills/git-task'));
  writeFileSync(join(f.state, 'hosts'), 'codex\nantigravity\n');
  writeFileSync(join(f.state, 'links-codex-skills.tsv'), `skills/git-task\t${gitTask}\n`);

  ok(f.cli(['uninstall', 'codex']));
  assert.ok(!existsSync(join(f.state, 'links-codex-skills.tsv')));
  assert.ok(existsSync(join(f.state, 'links-agents-skills.tsv')));
  assert.equal(readlinkSync(join(f.shared, 'skills/git-task')), gitTask);
});

test('resolveStableNodePath prefers Homebrew bin symlink over versioned Cellar path', () => {
  const f = fresh();
  const prefix = join(f.home, 'homebrew');
  const cellarNode = join(prefix, 'Cellar/node/26.0.0/bin/node');
  const stableNode = join(prefix, 'bin/node');
  mkdirSync(join(prefix, 'Cellar/node/26.0.0/bin'), { recursive: true });
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  writeFileSync(cellarNode, '');

  assert.equal(resolveStableNodePath(cellarNode), cellarNode);
  symlinkSync(cellarNode, stableNode);
  assert.equal(resolveStableNodePath(cellarNode), stableNode);
  assert.equal(resolveStableNodePath('/usr/local/bin/node'), '/usr/local/bin/node');
});
