// `agent-kit task`: the task-workspace CLI for hosts without Pi extensions.
//
// The TypeScript core under extensions/task-workspace owns its JSON contract,
// so this command only locates it and hands it the arguments verbatim: stdout
// must stay exactly one JSON object, and the exit code of the runtime is the
// exit code of the command.
//
// The runtime is the Node.js process that runs this dispatcher: no PATH
// lookup, no second interpreter, no build step. `extensions/task-workspace`
// is written in the erasure-only subset of TypeScript and imports its
// siblings with explicit `.ts` extensions, so Node executes the sources
// directly.
//
// Hooks fail open: a checkout without the CLI must never disturb the host
// session, so a hook succeeds silently, while an explicit operation reports
// the missing CLI as JSON on stdout.

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { statOrNull, writeStdout } from "./io.mjs";

const DISPATCH_SYMBOL = Symbol.for("agent-kit.in-process-task-dispatch");

function taskError(message) {
	writeStdout(`${JSON.stringify({ status: "error", message })}\n`);
}

export async function task(repo, args) {
	const cli = join(repo, "extensions", "task-workspace", "cli.ts");
	if (statOrNull(cli)?.isFile() !== true) {
		if (args[0] === "hook") return 0;
		taskError(`task-workspace CLI missing: ${cli}`);
		return 1;
	}
	// Run cli.ts in this Node.js process instead of spawning a second runtime.
	// Rewriting process.argv preserves the exact `[execPath, cli, ...args]` view
	// for both the real CLI and synthetic top-level scripts used in tests.
	process.argv = [process.execPath, cli, ...args];
	globalThis[DISPATCH_SYMBOL] = true;
	let mod;
	try {
		mod = await import(pathToFileURL(cli).href);
	} finally {
		delete globalThis[DISPATCH_SYMBOL];
	}
	if (typeof mod.main === "function") {
		return await mod.main(args);
	}
	return 0;
}
