import type { DeploymentInvocationChannel, RuntimeName } from "../types.js";

export type { DeploymentInvocationChannel } from "../types.js";

export function rogueOneAuditNotice(channel: DeploymentInvocationChannel, runtime: RuntimeName): string {
  const runtimeLimits = runtime === "claudecode"
    ? " The CPA in-session gate checks worktree changes and session identity. It does not apply general command or file-path blocking; Claude Code's own restrictions still apply."
    : " Pi safety hooks and host/tool constraints remain active.";
  return `GENERAL SESSION ACTIVE: this session intentionally does not use PA ticket, Git-status, repository-lease, workflow-approval, or final-review admission. It does not grant checkout custody or execution authority. Canonical repository identity, sensitive-input checks, runtime/provider validation, activity logging, and registry lifecycle remain active.${runtimeLimits} Invocation channel: ${channel}. This evidence does not assert direct human approval.`;
}
