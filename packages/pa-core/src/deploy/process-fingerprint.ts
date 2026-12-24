import { readFileSync } from "node:fs";

export interface ProcessFingerprint {
  readonly pid: number;
  readonly startTimeTicks: string;
  readonly bootId: string;
}

export function readProcessFingerprint(pid: number): ProcessFingerprint | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closingParenthesis = stat.lastIndexOf(")");
    if (closingParenthesis < 0) return undefined;
    const fieldsFromState = stat.slice(closingParenthesis + 2).trim().split(/\s+/);
    const startTimeTicks = fieldsFromState[19];
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (!startTimeTicks || !bootId) return undefined;
    return Object.freeze({ pid, startTimeTicks, bootId });
  } catch {
    return undefined;
  }
}
