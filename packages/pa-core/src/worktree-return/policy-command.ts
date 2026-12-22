import type { CliIo } from "../cli/utils.js";
import { getDataDir } from "../paths.js";
import { resolveRepoExecutionPath } from "../repos.js";
import { PolicyLockUnavailable } from "./storage.js";
import { isInstance } from "./read-env.js";
import { renderBlocker } from "./diagnostics.js";
import { confirmOperatorAction } from "./operator.js";
import { canTransition, changePolicy, readPolicy, validRepoKey } from "./policy.js";

export const policyUsage = "worktree-return policy show|enable|pause|revoke --repo K";
const guidance = "Show reads the saved policy. Changes require an operator terminal and the exact registered key. Automatic returns remain disabled.";

function blocked(io: Required<CliIo>, reason: string, correction: string, uncertain = false): number {
  const lines = renderBlocker({
    headline: uncertain ? "The return policy update could not be verified." : "Return policy request blocked.",
    condition: uncertain ? "The audit history or saved policy may have changed." : "No policy update was started.",
    source: "Repository return policy checks.", reason,
    correction: [{ action: correction, actor: "operator", impact: "read-only", approval: "not required", prerequisite: "The original repository selection." }],
    resumeAction: uncertain ? "Have the policy owner reconcile both files before another request. Admission will be checked again."
      : "After resolving the issue, inspect the policy with show. Changes require fresh operator confirmation.",
  });
  for (const line of lines) io.stderr(line);
  return 1;
}

// Trusted fixture dependencies only. The public dispatcher accepts no overrides.
interface PolicyHost {
  data: string;
  resolve(key: string): string;
  terminal?: Parameters<typeof confirmOperatorAction>[2];
}
export async function runPolicyCommand(args: string[], io: Required<CliIo>, host: PolicyHost = {
  data: getDataDir(), resolve: key => resolveRepoExecutionPath(key).repoKey,
}): Promise<number> {
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) {
    io.stdout(policyUsage);
    io.stdout(guidance);
    return 0;
  }
  const [action, flag, key] = args;
  if (args.length !== 3 || flag !== "--repo" || !validRepoKey(key)
    || (action !== "show" && action !== "enable" && action !== "pause" && action !== "revoke"))
    return blocked(io, "Expected one action and one repository key.", `Check usage against ${policyUsage}.`);
  function registered(repo: string): boolean {
    try { return host.resolve(repo) === repo; } catch { return false; }
  }
  if (!registered(key)) {
    return blocked(io, "The registered repository could not be verified.", "Check the exact key in the repository registry.");
  }
  let policy;
  try { policy = readPolicy(key, host.data); }
  catch {
    return blocked(io, "The saved policy and audit history could not be verified.", "Ask the policy owner to inspect both files and their permissions.");
  }
  if (action !== "show") {
    if (!canTransition(policy, action))
      return blocked(io, `Cannot ${action} in ${policy.mode} mode.`, "Check the current mode with policy show.");
    try {
      const paths = action === "enable" ? "\nGenerated paths eligible for Trash after all checks · " +
        (policy.manifest.length ? JSON.stringify(policy.manifest) : "none") : "";
      if (/[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\x7f-\x9f]/u.test(paths) || paths.length > 1600)
        return blocked(io, "The generated path list cannot be shown safely.", "Review the saved manifest before enabling.");
      if (!await confirmOperatorAction(`Confirm policy action ${action} for ${key} (currently ${policy.mode}, revision ${policy.revision}). Automatic returns remain disabled.${paths}`, key, host.terminal))
        return blocked(io, "The typed key did not match.", "Check the selected repository key.");
    } catch {
      return blocked(io, "Confirmation requires an unmanaged operator terminal.", "Check the operator session and interactive terminal.");
    }
    if (!registered(key)) return blocked(io, "Repository registration changed during confirmation.", "Inspect the current registration.");
    try { policy = changePolicy(key, action, policy, host.data); }
    catch (error) {
      if (isInstance(error, PolicyLockUnavailable))
        return blocked(io, "The policy lock was unavailable.", "Check whether another writer is active.");
      return blocked(io, "The locked update did not confirm a consistent revision.", "Inspect the policy, lock ownership and history together. Preserve all records.", true);
    }
  }
  io.stdout(`${action === "show" ? "Return policy" : "Saved return policy"} for ${key}: ${policy.mode}, revision ${policy.revision}. Automatic returns remain disabled.`);
  return 0;
}
