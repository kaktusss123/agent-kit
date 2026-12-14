import { realpathSync } from "node:fs";

/** Non-throwing realpath: resolves symlinks for existing paths and falls back
 *  to resolving the longest existing prefix for targets that do not exist yet. */
export function realpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parts = p.split("/");
    let existing = "";
    for (const part of parts) {
      if (!part) {
        existing = "/";
        continue;
      }
      const candidate = existing + part;
      try {
        existing = realpathSync(candidate);
      } catch {
        existing = candidate;
      }
      existing += "/";
    }
    return existing.length > 1 ? existing.slice(0, -1) : "/";
  }
}
