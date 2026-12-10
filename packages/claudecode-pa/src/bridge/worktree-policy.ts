import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

export const CPA_SELECTED_CHECKOUT_ENV = "PA_CPA_SELECTED_CHECKOUT";

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** File tools execute outside Claude's Bash sandbox. Bind both the spelled
 * path and its existing destination/parent to a permitted physical root. */
export function selectedFileWriteAllowed(target: string, cwd: string, checkout: string, deployDir: string | undefined): boolean {
  const candidate = resolve(cwd, target);
  const roots = [checkout, deployDir].filter((path): path is string => Boolean(path && isAbsolute(path)));
  const checkoutGitPointer = resolve(checkout, ".git");
  if (within(checkoutGitPointer, candidate)) return false;
  if (!roots.some(root => within(root, candidate))) return false;
  // Only suffixes that do not yet exist can be appended to a real parent.
  const missing: string[] = [];
  let current = candidate;
  while (true) {
    try { lstatSync(current); break; } catch (error) {
      const parent = dirname(current);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === current) return false;
      missing.unshift(basename(current)); current = parent;
    }
  }
  try {
    const actual = resolve(realpathSync(current), ...missing);
    if (within(checkoutGitPointer, actual)) return false;
    // Avoid changing the launch policy from a native file tool.
    if (deployDir && within(resolve(deployDir, "claudecode"), actual)) return false;
    return roots.some(root => realpathSync(root) === root && within(root, candidate) && within(root, actual));
  } catch { return false; }
}
