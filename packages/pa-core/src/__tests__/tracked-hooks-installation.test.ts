import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readProcessFingerprint } from "../deploy/process-fingerprint.js";
import { closureFiles, identityOf, installedRelease, pidNamespace, sha256, trustedDirectory, type Ledger, type ReleaseRecord } from "../tracked-hooks/installation.js";
import { bindingDigest, type HookBinding } from "../tracked-hooks/release.js";

const launch = "01234567-89ab-4def-8123-456789abcdef";
const route = "claudecode.headless";
const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));

/** A disposable authority. These files are never real hook code. */
function setup(t: TestContext, purpose: Ledger["purpose"] = "isolated-trial") {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pa-authority-")));
  t.after(() => rmSync(base, { recursive: true }));
  const authority = join(base, "authority"), packages = join(base, "packages"), leases = join(authority, "leases", String(process.getuid!()));
  for (const dir of [join(authority, "releases"), leases, join(packages, "pa-core")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(packages, "pa-core/entry.js"), "export {};\n");
  const ledger: Ledger = { schema: "pa-hook-ledger/v1", purpose, revision: 1, current: null, releases: {}, reviewed: [], withdrawn: [] };
  const save = () => json(join(authority, "ledger.json"), ledger);
  function release(generation: string, body = generation) {
    const files = Object.fromEntries(closureFiles.map(name => [name, sha256(body + name)]));
    const record: ReleaseRecord = { schema: "pa-hook-release/v1", generation, origin: "unit test", files,
      capabilities: { api: "pa-tool-check/v1", catalog: files[closureFiles[0]!]!, routes: [route], modules: {} },
      dispatchers: [{ root: packages, files: { "pa-core/entry.js": sha256(readFileSync(join(packages, "pa-core/entry.js"))) } }] };
    const root = join(authority, "closures", identityOf(files));
    for (const name of closureFiles) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), body + name); }
    const bytes = JSON.stringify(record);
    writeFileSync(join(authority, "releases", generation + ".json"), bytes);
    ledger.releases[generation] = sha256(bytes);
    ledger.reviewed.push(identityOf(record.capabilities));
    return record;
  }
  release("a");
  ledger.current = "a";
  save();
  const location = join(base, "installation.json");
  json(location, { schema: "pa-hook-location/v1", authority, purpose: "isolated-trial" });
  const open = () => installedRelease(location, packages)!;
  const held = () => readdirSync(leases);
  return { base, authority, packages, leases, ledger, save, release, location, open, held };
}
const binding = (generation: string, root: string) => ({ generation, root: { path: root } }) as unknown as HookBinding;

test("an installation without a location file has no release owner", t => {
  const { base, location, open } = setup(t);
  assert.equal(installedRelease(join(base, "absent.json")), undefined);
  assert.ok(open()(route, true));
  for (const text of ["", "{", '{"schema":"other"}']) {
    writeFileSync(location, text);
    assert.throws(() => open()(route, true), /unavailable/);
  }
  json(location, { schema: "pa-hook-location/v1", authority: join(base, "elsewhere"), purpose: "isolated-trial" });
  assert.throws(() => open()(route, true));
});

test("environment values cannot select an authority or release", t => {
  const { base, authority, open } = setup(t);
  const saved = { ...process.env };
  t.after(() => { process.env = saved; });
  for (const name of ["PA_HOOK_AUTHORITY", "PA_HOOK_RELEASE", "PA_PLATFORM_CONFIG", "PA_PLATFORM_HOME"]) process.env[name] = join(base, "other");
  assert.equal(open()(route, true)!.root.startsWith(authority + "/"), true);
});

test("preview reads the selection without holding it", t => {
  const { open, held } = setup(t);
  const lease = open()(route, true)!;
  assert.equal(lease.eligible(), true);
  assert.deepEqual(held(), []);
  const active = open()(route, false)!;
  assert.equal(held().length, 1);
  active.dispose();
  active.dispose();
  assert.deepEqual(held(), []);
});

test("an unselected release or an unsupported route supplies nothing", t => {
  const { open, ledger, save, held } = setup(t);
  assert.equal(open()("codex.headless", false), undefined);
  ledger.current = null;
  save();
  assert.equal(open()(route, false), undefined);
  assert.deepEqual(held(), []);
});

test("purpose, review and withdrawal decide eligibility", t => {
  const { ledger, save, open, held, release } = setup(t);
  ledger.purpose = "installation";
  save();
  assert.throws(() => open()(route, false));
  ledger.purpose = "isolated-trial";
  const { reviewed } = ledger;
  ledger.reviewed = [];
  save();
  assert.equal(open()(route, false), undefined);
  ledger.reviewed = reviewed;
  const again = release("renamed", "a");
  ledger.withdrawn = [{ closure: identityOf(again.files) }];
  for (const name of ["a", "renamed"]) { ledger.current = name; save(); assert.equal(open()(route, false), undefined, name); }
  assert.deepEqual(held(), []);
});

test("a release record or PA file that changed is refused before a lease remains", t => {
  const { authority, packages, open, held } = setup(t);
  const entry = join(packages, "pa-core/entry.js"), record = join(authority, "releases/a.json"), bytes = readFileSync(record);
  writeFileSync(entry, "changed");
  assert.throws(() => open()(route, false));
  rmSync(entry);
  assert.throws(() => open()(route, false));
  writeFileSync(join(packages, "real.js"), "export {};\n");
  symlinkSync("../real.js", entry);
  assert.throws(() => open()(route, false));
  rmSync(entry);
  writeFileSync(entry, "export {};\n");
  writeFileSync(record, Buffer.concat([bytes, Buffer.from("\n")]));
  assert.equal(open()(route, false), undefined);
  writeFileSync(record, bytes);
  open()(route, false)!.dispose();
  assert.deepEqual(held(), []);
});

test("another account must not be able to replace authority files", t => {
  const { base, authority, open } = setup(t);
  const paths: [string, number, number][] = [[authority, 0o777, 0o755], [base, 0o777, 0o700], [join(authority, "ledger.json"), 0o666, 0o600], [join(authority, "releases/a.json"), 0o622, 0o600]];
  for (const [path, open_, closed] of paths) {
    chmodSync(path, open_);
    assert.throws(() => open()(route, true));
    chmodSync(path, closed);
    assert.ok(open()(route, true));
  }
  symlinkSync(authority, join(base, "link"));
  assert.throws(() => trustedDirectory(join(base, "link")));
  assert.throws(() => trustedDirectory("relative"));
});

test("a running session keeps its release until that release is withdrawn", async t => {
  const { open, ledger, save, release, authority } = setup(t);
  const first = open()(route, false)!;
  release("b");
  ledger.current = "b";
  save();
  await first.refresh!();
  assert.equal(first.eligible(), true);
  assert.equal(open()(route, true)!.generation, "b");
  ledger.withdrawn = [{ generation: "a", closure: identityOf(first.pins) }];
  save();
  // The earlier snapshot serves its own call. The next call reads again.
  assert.equal(first.eligible(), true);
  await first.refresh!();
  assert.equal(first.eligible(), false);
  ledger.withdrawn = [];
  save();
  await first.refresh!();
  assert.equal(first.eligible(), true);
  renameSync(join(authority, "ledger.json"), join(authority, "moved.json"));
  await first.refresh!();
  assert.equal(first.eligible(), false);
  first.dispose();
});

test("a background handoff is claimed once and keeps the exact release", t => {
  const { open, ledger, save, release, held } = setup(t);
  const owner = open(), lease = owner(route, false)!;
  const bound = binding("a", lease.root);
  owner.offer(launch, lease, bound);
  lease.dispose();
  assert.deepEqual(held(), [launch + ".offer"]);
  // A new selection between the launcher and supervisor changes nothing.
  release("b");
  ledger.current = "b";
  save();
  const claimed = open().claim(launch, bindingDigest(bound));
  assert.equal(claimed.lease.generation, "a");
  assert.equal(held().length, 1);
  assert.throws(() => open().claim(launch, bindingDigest(bound)));
  claimed.lease.dispose();
  assert.deepEqual(held(), []);
});

test("a wrong handoff digest, name or withdrawn release cannot start", t => {
  const { open, ledger, save, held } = setup(t);
  const owner = open(), lease = owner(route, false)!, bound = binding("a", lease.root);
  assert.throws(() => owner.offer("../escape", lease, bound));
  assert.throws(() => owner.offer(launch, lease, binding("b", lease.root)));
  owner.offer(launch, lease, bound);
  assert.throws(() => owner.offer(launch, lease, bound));
  assert.throws(() => open().claim(launch, "0".repeat(64)));
  assert.deepEqual(held().filter(name => name.includes(launch)), []);
  owner.offer(launch, lease, bound);
  ledger.withdrawn = [{ closure: identityOf(lease.pins) }];
  save();
  assert.throws(() => open().claim(launch, bindingDigest(bound)));
  // The unresolved claim still holds the release for the owner to inspect.
  assert.ok(held().includes(launch + ".offer.claimed"));
  lease.dispose();
});

test("a session records which process holds its release", t => {
  const { open, leases, held } = setup(t);
  const lease = open()(route, false)!;
  const [name] = held();
  assert.match(pidNamespace()!, /^pid:\[\d+\]$/);
  assert.deepEqual(JSON.parse(readFileSync(join(leases, name!), "utf8")),
    { generation: "a", holder: { ...readProcessFingerprint(process.pid), pidNamespace: pidNamespace() } });
  lease.dispose();
  assert.deepEqual(held(), []);
});

test("cancelling a handoff releases it and may be repeated", t => {
  const { open, held } = setup(t);
  const owner = open(), lease = owner(route, false)!;
  owner.offer(launch, lease, binding("a", lease.root));
  owner.cancel(launch);
  owner.cancel(launch);
  assert.throws(() => owner.claim(launch, "0".repeat(64)));
  lease.dispose();
  assert.deepEqual(held(), []);
  assert.equal(existsSync(lease.root), true);
});
