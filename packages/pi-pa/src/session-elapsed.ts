import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import type { ProcessFingerprint } from "@pa-platform/pa-core";

export interface SessionElapsedClock {
  readonly bootId: string;
  readonly ticksPerSecond: bigint;
  readonly uptimeCentiseconds: bigint;
  compatibleProcess(pid: number): boolean;
}

/** Linux /proc stat field 22 uses USER_HZ, not milliseconds or Node's uptime.
 * Use the same unshifted boot clock as procfs; withhold in unsupported namespaces. */
export function readSessionElapsedClock(): SessionElapsedClock | null {
  if (process.platform !== "linux") return null;
  try {
    const boot = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const namespace = readlinkSync("/proc/self/ns/time"), bootId = boot();
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(bootId)
      || !/^time:\[\d+\]$/.test(namespace)
      || readFileSync("/proc/self/stat", "utf8").split(" ", 1)[0] !== String(process.pid)
      || !/^monotonic\s+0\s+0\s+boottime\s+0\s+0\s*$/.test(readFileSync("/proc/self/timens_offsets", "utf8"))) return null;
    const ticks = execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8", timeout: 250, maxBuffer: 64, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const uptime = /^(\d{1,16})\.(\d{2}) \d{1,30}\.\d{2}\s*$/.exec(readFileSync("/proc/uptime", "utf8"));
    if (!/^[1-9]\d{0,5}$/.test(ticks) || !uptime || boot() !== bootId || readlinkSync("/proc/self/ns/time") !== namespace) return null;
    return { bootId, ticksPerSecond: BigInt(ticks), uptimeCentiseconds: BigInt(uptime[1]! + uptime[2]!),
      compatibleProcess: pid => readlinkSync(`/proc/${pid}/ns/time`) === namespace };
  } catch { return null; }
}

/** The caller must still prove the same live incarnation before and after
 * taking the boot-clock sample. Zero means less than one minute, not unknown. */
export function sessionElapsedMinutes(anchor: ProcessFingerprint, clock: SessionElapsedClock | null): number | null {
  if (!clock || anchor.bootId !== clock.bootId || clock.ticksPerSecond <= 0n || !/^\d{1,30}$/.test(anchor.startTimeTicks)) return null;
  const delta = clock.uptimeCentiseconds * clock.ticksPerSecond - BigInt(anchor.startTimeTicks) * 100n;
  if (delta < 0n) return null;
  const minutes = delta / (6000n * clock.ticksPerSecond);
  if (minutes > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  try { return clock.compatibleProcess(anchor.pid) ? Number(minutes) : null; } catch { return null; }
}
