import { posix } from "node:path";

/** Inputs belong to the future native caller. A well-formed profile is not proof
 * of registration, physical cwd identity, or executable custody. */
export interface ProjectTestInvocationProfile {
  readonly worktreeRoot: string;
  readonly allowedCwds: readonly string[]; // Worktree-relative; "." names the root.
  readonly testEntry: string; // Exact worktree-relative script.
}

export type ProjectTestInvocation =
  | { kind: "candidate"; cwd: string; envPath: string; testEntry: string }
  | { kind: "unsupported"; reason: "profile" | "cwd" | "invocation" | "operand" };

const maxPathLength = 4096;
const maxCwds = 32;
const safeComponent = /^[a-zA-Z0-9_.-]+$/;

function relativePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxPathLength
    && value.split("/").every(part => safeComponent.test(part) && !part.startsWith("-")
      && part !== "." && part !== ".." && part !== ".git" && part !== ".pa");
}

function absoluteWorktreePath(value: string): boolean {
  return value.startsWith("/") && relativePath(value.slice(1));
}

/** Finite lexical recognition only (Linux). No shell evaluation, filesystem IO,
 * policy decision, rewriting to a descriptor, or child start. A future native
 * consumer must separately authenticate the route and bind all physical inputs. */
export function parseProjectTestInvocation(
  profile: ProjectTestInvocationProfile,
  effectiveCwd: string,
  argv: readonly unknown[],
): ProjectTestInvocation {
  if (!absoluteWorktreePath(profile.worktreeRoot) || !relativePath(profile.testEntry)
      || profile.allowedCwds.length === 0 || profile.allowedCwds.length > maxCwds
      || !profile.allowedCwds.every(cwd => cwd === "." || relativePath(cwd))) {
    return { kind: "unsupported", reason: "profile" };
  }
  if (!absoluteWorktreePath(effectiveCwd)) return { kind: "unsupported", reason: "cwd" };
  const cwd = posix.relative(profile.worktreeRoot, effectiveCwd) || ".";
  if (!profile.allowedCwds.includes(cwd)) return { kind: "unsupported", reason: "cwd" };

  const flag = argv[1];
  const equals = typeof flag === "string" && flag.startsWith("--env-file=");
  const space = flag === "--env-file";
  const testAt = equals ? 2 : 3;
  if (argv[0] !== "node" || (!equals && !space) || argv.length !== testAt + 2 || argv[testAt] !== "--test") {
    return { kind: "unsupported", reason: "invocation" };
  }
  const testFile = argv[testAt + 1];
  if (!relativePath(testFile) || posix.join(cwd, testFile) !== profile.testEntry) {
    return { kind: "unsupported", reason: "invocation" };
  }
  const envFile = equals ? flag.slice("--env-file=".length) : argv[2];
  if (!relativePath(envFile)) return { kind: "unsupported", reason: "operand" };
  const envPath = posix.join(cwd, envFile);
  if (envPath.length > maxPathLength) return { kind: "unsupported", reason: "operand" };
  return { kind: "candidate", cwd, envPath, testEntry: profile.testEntry };
}
