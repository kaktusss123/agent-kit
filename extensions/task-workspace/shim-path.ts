import {
  accessSync,
  closeSync,
  constants as fsConstants,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/** First line of the marker comment inside `shim/git`. */
const SHIM_MARKER = "# task-workspace git PATH shim";

/** Only the first two lines can carry the shebang and marker comment; reading
 *  a small prefix avoids loading a multi-megabyte real `git` binary. */
const SHIM_PROBE_BYTES = 512;

/** Invariant: a task-workspace shim copy — from any install, reached via
 * any symlink path — is never resolved as real git. The shim script starts
 * with a shebang followed by the marker comment, so both of its first two
 * lines are checked against the marker. Unreadable candidates are simply
 * not excluded by content; the lookup stays fail-open. */
export function isShimScript(candidate: string): boolean {
  let fd: number;
  try {
    fd = openSync(candidate, "r");
  } catch {
    return false;
  }
  try {
    const buf = Buffer.allocUnsafe(SHIM_PROBE_BYTES);
    const bytesRead = readSync(fd, buf, 0, SHIM_PROBE_BYTES, 0);
    // Binary executables (Mach-O, ELF) never begin with `#` (0x23).
    if (bytesRead === 0 || buf[0] !== 0x23) return false;
    const head = buf.toString("utf8", 0, bytesRead);
    const nl1 = head.indexOf("\n");
    const first = nl1 === -1 ? head : head.slice(0, nl1);
    if (first.startsWith(SHIM_MARKER)) return true;
    if (!first.startsWith("#!") || nl1 === -1) return false;
    const nl2 = head.indexOf("\n", nl1 + 1);
    const second = nl2 === -1 ? head.slice(nl1 + 1) : head.slice(nl1 + 1, nl2);
    return second.startsWith(SHIM_MARKER);
  } catch {
    return false;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure on a read-only probe.
    }
  }
}

/** Remove any directory containing a task-workspace git PATH shim so core git
 *  subprocesses always reach real git rather than recursively entering policy. */
export function stripShimFromPath(pathValue: string): string {
  return pathValue
    .split(":")
    .filter((entry) => !entry || !isShimScript(join(entry, "git")))
    .join(":");
}

/** First executable regular file named `git` on PATH that is not a
 * task-workspace shim copy. Relative PATH entries are resolved at arm time
 * so the shim always receives an absolute path. A candidate is skipped when
 * its directory is `excludeDir` (compared by real path, so symlinked install
 * paths still match) or when the candidate file itself starts with the shim
 * marker comment, so a nested process inheriting a PATH that contains any
 * shim copy — its own directory's or a foreign install's — can never select
 * it as real git. Unresolvable `excludeDir` or entries, and unreadable
 * candidate files, exclude nothing; the lookup stays fail-open. */
export function resolveGitOnPath(
  pathValue: string,
  cwd: string = process.cwd(),
  excludeDir?: string,
): string | null {
  let excluded: string | null = null;
  if (excludeDir) {
    try {
      excluded = realpathSync(excludeDir);
    } catch {
      excluded = null;
    }
  }
  for (const entry of pathValue.split(":")) {
    if (!entry) continue;
    const base = isAbsolute(entry) ? entry : resolve(cwd, entry);
    const candidate = join(base, "git");
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, fsConstants.X_OK);
      if (excluded) {
        try {
          if (realpathSync(base) === excluded) continue;
        } catch {
          // Non-existent entries never match; fall through to content check.
        }
      }
      if (isShimScript(candidate)) continue;
      return realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return null;
}
