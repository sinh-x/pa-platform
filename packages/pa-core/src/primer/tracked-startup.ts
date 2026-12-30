import type { CompactSelection } from "../deploy/tracked-selection/index.js";
import { immutable, TrackedSelectionError } from "../deploy/tracked-selection/source.js";

export interface TrackedPrimerProjection {
  readonly root: string;
  readonly role: (path: string) => string;
  readonly opening: readonly { path: string; body: string }[];
  readonly inline: readonly { path: string; body: string }[];
  readonly index: CompactSelection["record"]["index"];
}

export function renderTrackedStartup(projection: TrackedPrimerProjection, adapt: (source: string) => string, adaptGuide = adapt): string {
  const index = projection.index;
  const refs = {
    guides: index.guides.filter(r => !r.embedded).map(({ path, firstUse, projectionSha256 }) => ({ path, firstUse, projectionSha256 })),
    workflows: index.workflows.map(({ path, firstUse, section, sha256 }) => ({ path, firstUse, section, sha256 })),
    skills: index.skills,
  };
  const opening = [
    ...projection.inline.map(({ path, body }) => `Shared instructions (${path})\n\n${adapt(body)}`),
    ...projection.opening.map(({ path, body }) => `Opening guidance (${path})\n\n${adaptGuide(body)}`),
  ];
  return ["## Tracked startup guidance", `Resolve relative links from the original configuration source under ${JSON.stringify(projection.root)}.`,
    ...opening, "### Startup reference index", "Open later guidance through the bound reader at its named trigger, before the dependent step. If a required read is unavailable, stop that step. A reference is not a tool permission.",
    "```json", JSON.stringify(refs), "```"].join("\n\n");
}

export function measureTrackedStartup(delivered: readonly { id: string; text: string }[], originalPayload?: string, excludeFrom?: number, offset = 0) {
  const originalBytes = Buffer.byteLength(originalPayload ?? "");
  const occurrences = delivered.map(({ id, text }, index) => {
    const bytes = Buffer.byteLength(text);
    const excluded = index === excludeFrom && originalPayload && offset >= 0 && text.startsWith(originalPayload, offset) ? originalBytes : 0;
    return { id, bytes, excluded, counted: bytes - excluded };
  });
  const bytes = occurrences.reduce((n, item) => n + item.counted, 0);
  return immutable({ bytes, originalBytes, excess: Math.max(0, bytes - 16384), overCeiling: bytes > 32768, occurrences });
}
export type TrackedStartupLedger = ReturnType<typeof measureTrackedStartup>;
export function enforceTrackedStartup(ledger: TrackedStartupLedger) {
  if (ledger.overCeiling) throw new TrackedSelectionError("budget", ledger.bytes);
}
