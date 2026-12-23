import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { loadSensitivePatterns } from "../sensitive-patterns.js";
import { tmpdir } from "node:os";
import type { TrackedRuntimeName } from "../types.js";
import { decisionBudget } from "./supervisor.js";
import { selectHooks } from "./selection.js";

const entry = "hooks/shared/tool-check/index.mjs";
const modules = [entry, ...["paths", "patch", "rules", "shell"].map(name => `hooks/shared/tool-check/${name}.mjs`)];
const selection = "hooks/default-selection.json";
export const closureFiles: readonly string[] = [selection, ...modules];

/** Supplied by the installation owner independently of the profile and package.
 * The owner holds the immutable closure until dispose and checks withdrawals
 * independently of which generation is currently selected. */
export interface ReleaseLease {
  readonly timing?: { windowMs: number; setupMs: number; marginMs: number };
  readonly root: string;
  readonly generation: string;
  readonly pins: Readonly<Record<string, string>>;
  readonly unavailable: ReadonlySet<string>;
  eligible(): boolean;
  /** Reads the current withdrawals for one active call without blocking. */
  refresh?(): Promise<void>;
  dispose(): void;
}
export type ReleaseOwner = (route: string, preview: boolean) => ReleaseLease | undefined;

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || realpathSync(path) !== path) throw Error();
  return { path, device: String(stat.dev), inode: String(stat.ino) };
}
function checkedFile(root: string, name: string, pins: ReleaseLease["pins"]) {
  const path = join(root, name);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 1024 * 1024 || realpathSync(path) !== path) throw Error();
  const data = readFileSync(path);
  if (createHash("sha256").update(data).digest("hex") !== pins[name]) throw Error();
  return data;
}

export function verifyClosure(root: string, pins: ReleaseLease["pins"]) {
  // An unlisted sibling was never reviewed, even if nothing imports it yet.
  const present = readdirSync(root, { recursive: true, withFileTypes: true }).filter(item => !item.isDirectory());
  if (present.length !== closureFiles.length || Object.keys(pins).length !== closureFiles.length) throw Error();
  for (const file of modules) checkedFile(root, file, pins);
  return join(root, entry);
}

function capturePolicy() {
  const { patterns } = loadSensitivePatterns();
  const local = (kind: string) => patterns.filter(p => p.source === "local-config" && p.inputClass === kind).map(p => p.regex.source);
  return { temp: identity(realpathSync(tmpdir())), additions: { filenames: local("filename"), paths: local("path") } };
}

export function bindHooks(runtime: TrackedRuntimeName, headless: boolean, env: NodeJS.ProcessEnv, preview: boolean, owner?: ReleaseOwner) {
  let lease: ReleaseLease | undefined;
  let acquiring = true;
  try {
    lease = owner?.(runtime + (headless ? ".headless" : ".interactive"), preview);
    acquiring = false;
    if (!lease?.eligible() || !lease.generation) throw Error();
    const root = identity(lease.root);
    const pins = { ...lease.pins };
    const catalog = checkedFile(root.path, selection, pins);
    const unavailable = new Set(lease.unavailable);
    let policy;
    try {
      verifyClosure(root.path, pins);
      policy = capturePolicy();
    } catch { unavailable.add("shared.tool-check"); }
    const hooks = selectHooks(runtime, headless, env, { catalog, unavailable });
    if (!hooks.valid || !lease.eligible()) throw Error();
    const timing = lease.timing;
    // Missing measurements retain only the provisional ceiling, never qualification.
    const budget = timing ? Math.floor(decisionBudget(timing.windowMs, timing.setupMs, timing.marginMs)) : 2000;
    const binding = { budget, generation: lease.generation, root, pins, policy, runtime, mode: headless ? "headless" : "interactive" };
    return { hooks, binding, lease };
  } catch {
    lease?.dispose();
    return { hooks: selectHooks(runtime, headless, env, undefined, acquiring ? "unknown" : "package") };
  }
}

export type HookBinding = NonNullable<ReturnType<typeof bindHooks>["binding"]>;

/** Worker only. Never consult the current profile or substitute a new root. */
export function checkedContext(binding: HookBinding) {
  const { policy, root, pins, runtime, mode } = binding;
  if (!policy || JSON.stringify(identity(root.path)) !== JSON.stringify(root) ||
      JSON.stringify(identity(policy.temp.path)) !== JSON.stringify(policy.temp)) throw Error();
  checkedFile(root.path, selection, pins);
  return { entry: verifyClosure(root.path, pins), options: { runtime, mode, tmpdir: policy.temp.path, additions: policy.additions } };
}

/** The installation service, outside the project and the selected package,
 * owns these references. An offer holds an additional store reference until
 * claimed or explicitly cancelled. An uncertain handoff stays held. */
export interface InstallationAuthority {
  acquire(route: string, preview: boolean): ReleaseLease | undefined;
  offer(launch: string, lease: ReleaseLease, binding: HookBinding): void;
  cancel(launch: string): void;
  claim(launch: string): { binding: HookBinding; lease: ReleaseLease } | undefined;
}

export function installationOwner(authority: InstallationAuthority) {
  return Object.assign((route: string, preview: boolean) => authority.acquire(route, preview), {
    offer(launch: string, lease: ReleaseLease, binding: HookBinding) {
      if (!lease.eligible() || lease.generation !== binding.generation) throw Error();
      authority.offer(launch, lease, structuredClone(binding));
    },
    cancel: (launch: string) => authority.cancel(launch),
    claim(launch: string, digest: string) {
      const held = authority.claim(launch);
      if (!held) throw Error();
      try {
        const { lease, binding } = held;
        if (bindingDigest(binding) !== digest || lease.generation !== binding.generation ||
            lease.root !== binding.root.path || !lease.eligible()) throw Error();
        return held;
      } catch (error) { held.lease.dispose(); throw error; }
    },
  });
}

export function bindingDigest(binding: HookBinding) {
  return createHash("sha256").update(JSON.stringify(binding)).digest("hex");
}
