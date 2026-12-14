/**
 * task-workspace — CLI binding for hosts without pi extensions (Claude Code).
 *
 * Second consumer of the host-independent core: the same flows the pi
 * binding (index.ts) registers as tools, exposed as `agent-kit task <op>`
 * with JSON in and JSON out. Parameters are the pi tool parameters verbatim
 * (snake_case keys), so the operating contracts in skills/git-task and
 * skills/git-commit describe both bindings.
 *
 *   agent-kit task status        ['{"path": …}']
 *   agent-kit task ensure        '{"branch": …, "source_path": …, …}'
 *   agent-kit task remove-lane   '{"task": …, "path": …}'
 *   agent-kit task teardown      '{"task": …}'
 *   agent-kit task prune         [--dry-run | --apply] [--fetch] [--include-gone] [--path <dir>] | ['{"apply": …}']
 *   agent-kit task commit        '{"repo": …, "paths": […], "message": …, …}'
 *   agent-kit task current       '{"cwd": "<abs>", "selections": [{"task": …, "worktree": …}, …]}'
 *                                read-only, harness-neutral: the `task_current` projection (same as the
 *                                public task source's) for the given cwd and the session's successful
 *                                ensure results (in order, last wins); no owner matching. `cwd` is a
 *                                parameter here, not the process cwd. The answer is versioned:
 *                                `{ "version": 1, "state": …, "identity": …, … }` — see
 *                                docs/read-only-state.md, "Claude CLI task source".
 *   agent-kit task hook session-start | pre-tool-use   (Claude Code hooks)
 *
 * The params argument may be `-` (read JSON from stdin). The session cwd is
 * the process cwd. Exit codes: 0 — the flow returned a result with a
 * meaningful status (including refusals such as base_selection_required);
 * 1 — tool error (`status: "error"`); 2 — usage error. Output is always one
 * JSON object on stdout.
 *
 * Hooks fail open: any internal error or missing input leaves the tool call
 * and the session environment untouched (the guard is routing protection,
 * not a sandbox).
 */
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveGitOnPath, stripShimFromPath } from "./shim-path.ts";
import { resolveTaskRoot } from "./task-root.ts";

export { stripShimFromPath } from "./shim-path.ts";

const SHIM_DIR = join(dirname(fileURLToPath(import.meta.url)), "shim");
const POLICY_PATH = join(SHIM_DIR, "policy.mjs");
const DISPATCH_SYMBOL = Symbol.for("agent-kit.in-process-task-dispatch");

type Params = Record<string, unknown>;

/** Version of the read-only `current` answer. Exact match on the consumer side:
 *  an unknown version makes only this projection unavailable, never the
 *  session. For an additive answer keep the version; a changed meaning bumps it. */
export const CURRENT_CLI_VERSION = 1;

/** Required string parameters per op: checked before the flow runs, so a
 *  malformed call is a usage error instead of a half-run flow. */
const REQUIRED: Record<string, string[]> = {
  status: [],
  current: ["cwd"],
  ensure: ["branch", "source_path"],
  "remove-lane": ["task", "path"],
  teardown: ["task"],
  prune: [],
  commit: ["repo", "message"],
};

function out(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function readStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function usage(message: string): number {
  out({
    status: "usage_error",
    message,
    usage: "agent-kit task <status|current|ensure|remove-lane|teardown|prune|commit> ['<json params>' | -]",
  });
  return 2;
}

/** Single-quote a value for a POSIX shell `export` line. */
function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** SessionStart: arm the git PATH shim for every Bash command of the
 *  session (and its subagents) through CLAUDE_ENV_FILE — the same four
 *  variables the pi binding's spawnHook sets. No env file or no real git →
 *  nothing is written (fail open: Bash stays stock). */
export function sessionStartExports(env: Record<string, string | undefined>, cwd: string): string | null {
  const realGit = env.PATH ? resolveGitOnPath(env.PATH, cwd, SHIM_DIR) : null;
  if (!realGit) return null;
  return [
    `export AGENT_TASK_ROOT=${shq(resolveTaskRoot(env))}`,
    `export AGENT_KIT_REAL_GIT=${shq(realGit)}`,
    `export AGENT_KIT_POLICY_RUNTIME=${shq(process.execPath)}`,
    `export AGENT_KIT_POLICY=${shq(POLICY_PATH)}`,
    `export PATH=${shq(SHIM_DIR)}":$PATH"`,
    "",
  ].join("\n");
}

function hookSessionStart(): number {
  try {
    const envFile = process.env.CLAUDE_ENV_FILE;
    if (!envFile) return 0;
    const lines = sessionStartExports(process.env, process.cwd());
    if (lines) appendFileSync(envFile, lines);
  } catch {
    // Fail open.
  }
  return 0;
}

/** PreToolUse for file-writing tools: the same write/edit verdict the pi
 *  binding's tool_call interceptor returns, as a Claude Code deny. */
export async function preToolUseDecision(input: Params, taskRoot: string): Promise<Params | null> {
  const toolInput = (input.tool_input ?? {}) as Params;
  const target = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path;
  if (typeof target !== "string" || target === "") return null;
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const [{ guardManagedWriteTarget }, { setGitExecutable }] = await Promise.all([
    import("./guard.ts"),
    import("./git.ts"),
  ]);
  const cleanPath = stripShimFromPath(process.env.PATH ?? "");
  process.env.PATH = cleanPath;
  setGitExecutable(resolveGitOnPath(cleanPath, cwd, SHIM_DIR));
  const verdict = guardManagedWriteTarget(target, cwd, { taskRoot });
  if (!verdict) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: verdict.reason,
    },
  };
}

async function hookPreToolUse(): Promise<number> {
  try {
    const decision = await preToolUseDecision(JSON.parse(readStdin()) as Params, resolveTaskRoot());
    if (decision) out(decision);
  } catch {
    // Fail open.
  }
  return 0;
}

async function runFlow(op: string, params: Params, cwd: string, taskRoot: string): Promise<Record<string, unknown>> {
  const { setGitExecutable } = await import("./git.ts");
  setGitExecutable(resolveGitOnPath(process.env.PATH ?? "", cwd, SHIM_DIR));

  if (op === "current") {
    const { buildCurrentTaskProjection, SESSION_SELECTION_ENTRY_TYPE } = await import("./current.ts");
    return {
      // Additive envelope: the projection keeps every existing field and meaning,
      // and `version` identifies the answer for a foreign read-only consumer.
      version: CURRENT_CLI_VERSION,
      ...(await buildCurrentTaskProjection({
        cwd: params.cwd as string,
        taskRoot,
        branchEntries: ((params.selections as { task: string; worktree: string }[] | undefined) ?? []).map((data) => ({
          type: "custom",
          customType: SESSION_SELECTION_ENTRY_TYPE,
          data: { task: data.task, worktree: data.worktree },
        })),
      })),
    };
  }

  const flows = await import("./flows.ts");
  switch (op) {
    case "status":
      return flows.taskStatus(params as { path?: string }, cwd, { taskRoot });
    case "ensure": {
      const { BOOTSTRAP_CONFIG } = await import("./bootstrap-config.ts");
      return flows.ensureTaskRepo(params as unknown as Parameters<typeof flows.ensureTaskRepo>[0], cwd, {
        taskRoot,
        bootstrap: { config: BOOTSTRAP_CONFIG, env: process.env },
      });
    }
    case "remove-lane":
      return flows.removeTaskLane(params as unknown as Parameters<typeof flows.removeTaskLane>[0], cwd, { taskRoot });
    case "teardown":
      return flows.teardownTaskRepo(params as unknown as Parameters<typeof flows.teardownTaskRepo>[0], cwd, { taskRoot });
    case "prune":
      return flows.pruneTaskWorkspaces(params as unknown as Parameters<typeof flows.pruneTaskWorkspaces>[0], cwd, { taskRoot });
    case "commit":
      return flows.checkpointCommit(params as unknown as Parameters<typeof flows.checkpointCommit>[0], cwd, { taskRoot });
    default:
      throw new Error(`unknown operation '${op}'`);
  }
}

function parsePruneFlags(flagArgs: string[]): { ok: true; params: Params } | { ok: false; message: string } {
  const params: Params = {};
  let sawDryRun = false;
  let sawApply = false;
  for (let i = 0; i < flagArgs.length; i++) {
    const token = flagArgs[i]!;
    if (token === "--dry-run") {
      sawDryRun = true;
      params.apply = false;
    } else if (token === "--apply") {
      sawApply = true;
      params.apply = true;
    } else if (token === "--fetch") {
      params.fetch = true;
    } else if (token === "--include-gone") {
      params.include_gone = true;
    } else if (token === "--path") {
      const value = flagArgs[++i];
      if (!value || value.startsWith("--")) {
        return { ok: false, message: "--path requires a directory argument" };
      }
      params.path = value;
    } else if (token.startsWith("--path=")) {
      const value = token.slice("--path=".length);
      if (!value) return { ok: false, message: "--path requires a non-empty directory argument" };
      params.path = value;
    } else {
      return { ok: false, message: `unknown prune option '${token}'` };
    }
  }
  if (sawDryRun && sawApply) {
    return { ok: false, message: "--dry-run and --apply cannot be combined" };
  }
  return { ok: true, params };
}

export async function main(argv: string[]): Promise<number> {
  const [op, arg, ...extra] = argv;
  if (op === "hook") {
    if (arg === "session-start") return hookSessionStart();
    if (arg === "pre-tool-use") return await hookPreToolUse();
    return usage(`unknown hook '${arg ?? ""}'`);
  }
  if (!op || !(op in REQUIRED)) return usage(op ? `unknown operation '${op}'` : "missing operation");

  let params: Params = {};
  if (op === "prune" && arg !== undefined && arg.startsWith("--")) {
    const parsed = parsePruneFlags([arg, ...extra]);
    if (!parsed.ok) return usage(parsed.message);
    params = parsed.params;
  } else {
    if (extra.length > 0) return usage("expected a single JSON params argument");
    const raw = arg === "-" ? readStdin() : arg;
    if (raw !== undefined && raw.trim() !== "") {
      try {
        params = JSON.parse(raw) as Params;
      } catch (e) {
        return usage(`params are not valid JSON: ${(e as Error).message}`);
      }
      if (params === null || typeof params !== "object" || Array.isArray(params)) {
        return usage("params must be a JSON object");
      }
    }
  }
  const missing = REQUIRED[op]!.filter((k) => typeof params[k] !== "string" || params[k] === "");
  if (op === "commit" && !Array.isArray(params.paths)) missing.push("paths");
  if (missing.length > 0) return usage(`missing required parameter(s): ${missing.join(", ")}`);

  if (op === "prune") {
    for (const key of ["apply", "fetch", "include_gone"] as const) {
      if (params[key] !== undefined && typeof params[key] !== "boolean") {
        return usage(`${key} must be a boolean`);
      }
    }
    if (params.path !== undefined && (typeof params.path !== "string" || params.path === "")) {
      return usage("path must be a non-empty string");
    }
  }

  if (op === "current") {
    if (!isAbsolute(params.cwd as string)) return usage("cwd must be an absolute path");
    const sel = params.selections;
    if (sel !== undefined) {
      const ok =
        Array.isArray(sel) &&
        sel.every((s) => {
          const r = s as Record<string, unknown> | null;
          return !!r && typeof r === "object" && typeof r.task === "string" && r.task !== "" && typeof r.worktree === "string" && r.worktree !== "";
        });
      if (!ok) return usage("selections must be an array of {task, worktree} strings");
    }
  }

  process.env.PATH = stripShimFromPath(process.env.PATH ?? "");
  try {
    const result = await runFlow(op, params, process.cwd(), resolveTaskRoot());
    out(result);
    return result.status === "error" ? 1 : 0;
  } catch (e) {
    out({ status: "error", message: (e as Error).message });
    return 1;
  }
}

// `import.meta.main` needs Node >= 24.2; on 24.0/24.1 it is always falsy and
// the CLI would silently do nothing (exit 0, empty stdout). Fall back to an
// entry-file comparison so the declared `>= 24` floor keeps working.
const thisFile = fileURLToPath(import.meta.url);
const entryFile = process.argv[1]
  ? (() => {
      try {
        return realpathSync(process.argv[1]);
      } catch {
        return process.argv[1];
      }
    })()
  : "";
const dispatchedInProcess = Boolean((globalThis as Record<symbol, unknown>)[DISPATCH_SYMBOL]);
if (!dispatchedInProcess && (import.meta.main || (entryFile !== "" && entryFile === thisFile))) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
