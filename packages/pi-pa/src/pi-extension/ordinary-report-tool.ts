import { reportFail } from "@pa-platform/pa-core";
import { authenticatePiOrdinaryReportCaller, ordinaryPiReportDeployment, type PiTicketContext } from "../ticket-session.js";
import type { PiExtensionModule } from "./index.js";
import { createNativeTicketReportTool } from "./ticket-report-tool.js";

export const registerOrdinaryReportModule: PiExtensionModule = (pi, lifecycle) => {
  const deploymentId = ordinaryPiReportDeployment();
  if (!deploymentId || !pi.on || !pi.registerTool) return;
  const lifetime = new AbortController();
  if (lifecycle) lifecycle.addShutdownStep(() => { lifetime.abort(); });
  else pi.on("session_shutdown", () => { lifetime.abort(); });

  let sessionSha256: string | undefined;
  pi.on("session_start", (_event, context) => {
    if (sessionSha256 || lifetime.signal.aborted) return;
    try {
      const session = authenticatePiOrdinaryReportCaller(context as PiTicketContext);
      if (session.caller.deploymentId === deploymentId) sessionSha256 = session.sessionSha256;
    } catch { /* No session binding, no report access. */ }
  });
  // Register during extension loading, not from a session event. Pi owns
  // activation, including explicit omissions; never force an active tool set.
  pi.registerTool(createNativeTicketReportTool(lifetime.signal, context => {
    if (!sessionSha256) return reportFail("REPORT_DENIED");
    const session = authenticatePiOrdinaryReportCaller(context as PiTicketContext);
    if (session.caller.deploymentId !== deploymentId || session.sessionSha256 !== sessionSha256) return reportFail("REPORT_DENIED");
    return session.caller;
  }));
};
