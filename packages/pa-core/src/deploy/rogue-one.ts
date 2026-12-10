import type { DeploymentInvocationChannel } from "../types.js";

export type { DeploymentInvocationChannel } from "../types.js";

export function rogueOneAuditNotice(channel: DeploymentInvocationChannel): string {
  return `GENERAL SESSION ACTIVE: this session intentionally does not use PA ticket, Git-status, repository-lease, workflow-approval, and final-review admission. It does not grant checkout custody or execution authority. Canonical repository identity, sensitive-input validation, runtime/provider validation, adapter safety hooks, host/tool constraints, activity logging, and registry lifecycle remain active. Invocation channel: ${channel}. This evidence does not assert direct human approval.`;
}
