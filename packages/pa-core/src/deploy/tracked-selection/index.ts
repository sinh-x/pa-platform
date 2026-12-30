import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { DeployMode, TeamConfig, TrackedRuntimeName } from "../../types.js";
import { bindingDigest, checkedContext, type bindHooks } from "../../tracked-hooks/release.js";
import { parseTeamYamlContent } from "../../yaml-parser.js";
import { readGuidePlan, opening, type GuideTrigger, type LaunchType } from "./guides.js";
import { readResources } from "./resources.js";
import { hex, id, immutable, own, requireSelection, sha, sourceReader, text, TrackedSelectionError } from "./source.js";

export interface SelectionIntent {
  readonly host: TrackedRuntimeName;
  readonly launch: LaunchType;
  readonly team: string;
  readonly mode: string;
  readonly explicitTeam: boolean;
  readonly explicitMode: boolean;
  readonly hasObjective: boolean;
  readonly nativeArguments: boolean;
  readonly ticket?: string;
  readonly ticketSource: "explicit" | "inherited" | "none";
  readonly ticketWorktree: boolean;
  readonly model: { readonly value?: string; readonly provider?: string; readonly origin: string };
  readonly effort?: { readonly level: string; readonly origin: string };
}

/** Internal PA composition/admission owner. No current launcher supplies one.
 * In P2 the seam is used only by offline comparisons and inert adapters. A
 * staged catalog, locator, process environment or operator request is never a
 * source of this authority, nor is it authority for a native tool operation. */
export interface TrackedSelectionOwner {
  readonly root: string;
  readonly generation: string;
  readonly pins: Readonly<Record<string, string>>;
  readonly operatorChanges?: unknown;
  eligible(): boolean;
  admit(gate: string, input: SelectionIntent): boolean;
  delivery(input: SelectionIntent): {
    readonly references: boolean;
    readonly idleRole?: "passive" | "initialization-turn";
  } | undefined;
}

export function openTrackedSelection(owner: TrackedSelectionOwner) {
  requireSelection(typeof owner.generation === "string" && /^[\w.-]{1,128}$/.test(owner.generation) && owner.eligible(), "owner");
  const { generation, root } = owner;
  const pins = Object.freeze({ ...owner.pins });
  const read = sourceReader(root, () => owner.root === root && owner.generation === generation && owner.eligible());
  const physical = lstatSync(root, { bigint: true });
  const rootIdentity = sha(JSON.stringify([root, String(physical.dev), String(physical.ino), String(physical.birthtimeNs)]));
  function pin(path: string) {
    requireSelection(own(pins, path) && hex(pins[path]), "owner");
    return pins[path]!;
  }
  function teamConfig(name: string): TeamConfig {
    requireSelection(id(name));
    const path = `teams/${name}.yaml`;
    return parseTeamYamlContent(text(read(path, pin(path))), "tracked");
  }
  return {
    teamConfig,
    resolve(team: TeamConfig, mode: DeployMode, input: SelectionIntent) {
      requireSelection(input.team === team.name && input.mode === mode.id && mode.session_kind !== "managed" && !mode.document_profile && !mode.capability_policy, "route");
      if (mode.require_ticket) requireSelection(input.ticket?.trim(), "ticket");
      if (input.launch === "headless") requireSelection(input.hasObjective, "work");
      const route = readGuidePlan(read, pin("launch-guide-pairs.yaml"), team, mode, input.host, input.launch, pins);
      requireSelection(route.state !== "excluded", "route");
      requireSelection(route.state !== "held-owner", "owner");
      const intent = immutable(input);
      requireSelection(owner.admit(route.gate, intent), "owner");
      const delivery = owner.delivery(intent);
      requireSelection(delivery?.references, "delivery");
      // The Codex adapter validates its narrow display/model arguments before selection.
      const bareCodex = input.host === "codex" && input.launch === "interactive" && !input.explicitTeam && !input.hasObjective;
      requireSelection(!bareCodex || delivery.idleRole === "passive" || delivery.idleRole === "initialization-turn", "delivery");
      const resources = readResources(read, pin("launch-selection.yaml"), team, mode, input.host, input.launch, owner.operatorChanges);
      function projectInline(path: string, body: string, phase: "startup" | "later") {
        for (const item of resources.inline.filter(item => item.path === path)) {
          requireSelection(body.split(item.source).length === 2, "conflict");
          body = body.replace(item.source, () => phase === "startup" ? item.adapted : "");
        }
        return body;
      }
      // Detect ambiguous overlaps during the existing verified capture, before dispatch.
      const guides = route.capture(resources.blockedGuidePaths, (path, body) => projectInline(path, body, "later"));
      const openingRefs = guides.index.filter(item => !item.embedded && opening.has(item.firstUse));
      return {
        intent, generation, gate: route.gate, idleRole: bareCodex ? delivery.idleRole : undefined,
        role: (path: string) => projectInline(path, guides.readRole(path), "startup"), root,
        opening: openingRefs.map(ref => ({ path: ref.path, body: projectInline(ref.path, guides.readGuide(ref.path, ref.firstUse), "startup") })),
        bind(release: ReturnType<typeof bindHooks>, renderGuide: (raw: string) => string) {
          const installed = release.binding;
          // Do not read the staged catalog as a release or bind it again. A
          // mismatching *existing* release cannot satisfy this admitted pair.
          requireSelection(!installed || installed.pins["hooks/default-selection.json"] === resources.policyPin, "owner");
          const retained = resources.dispositions.some(item => item.reason === "override-denied");
          const protection = () => {
            const check = release.hooks.selected.get(`${input.host}.tool-check`);
            return !!(installed?.policy && release.hooks.valid && check?.provider === "shared.tool-check" &&
              (!check.dependency || release.hooks.selected.has(check.dependency)) && release.lease?.eligible());
          };
          // Denying a layer is not sufficient to retain it: the prior selection
          // needs an independently bound, still eligible mandatory evaluator.
          // This does not attest a native callback or authorize a tool operation.
          const protectedLaunch = protection();
          if (retained) requireSelection(protectedLaunch, "override-policy");
          const { omissions, unavailable } = resources.bindDependencies(protectedLaunch);
          const entries = resources.entries.filter(entry => entry.kind !== "instruction" || !unavailable.has(entry.id));
          for (const item of resources.inline) {
            // A full document would reintroduce an omitted instruction.
            if (unavailable.has(item.id)) requireSelection(!guides.index.some(ref => ref.path === item.path), "conflict");
          }
          const inline = resources.inline.filter(r => !unavailable.has(r.id) && !openingRefs.some(ref => ref.path === r.path) &&
            !guides.index.some(ref => ref.embedded && ref.path === r.path)).map(({ path, adapted }) => ({ path, body: adapted }));
          const duties = [...release.hooks.selected.keys()];
          const registrations = [...new Set([...release.hooks.selected.values()].map(duty => duty.adapter))].map(adapter => ({
            adapter, duties: [...release.hooks.selected].flatMap(([id, duty]) => duty.adapter === adapter
              ? [{ id, provider: duty.provider, ...(duty.dependency ? { dependency: duty.dependency } : {}) }] : []),
          }));
          const index = immutable({
            guides: guides.index, workflows: resources.workflow,
            skills: resources.skills.map(skill => ({ name: skill.name, intent: skill["inject-as"], path: `skills/global/${skill.name}/SKILL.md` })),
          });
          const requiredPins = new Map<string, string>([
            [`teams/${team.name}.yaml`, pin(`teams/${team.name}.yaml`)],
            ["launch-selection.yaml", pin("launch-selection.yaml")],
            ["launch-guide-pairs.yaml", pin("launch-guide-pairs.yaml")],
            ...guides.index.filter(ref => ref.embedded || opening.has(ref.firstUse)).map(ref => [ref.path, ref.sha256] as const),
            ...resources.entries.filter(entry => entry.required && entry.kind === "instruction").map(entry => [entry.path, entry.sha256] as const),
          ]);
          const record = immutable({ generation, rootIdentity, intent, gate: route.gate, idleRole: bareCodex ? delivery.idleRole : undefined, index,
            selectionSha256: pin("launch-selection.yaml"), guidePairsSha256: pin("launch-guide-pairs.yaml"), teamSha256: pin(`teams/${team.name}.yaml`),
            resources: entries, dispositions: [...resources.dispositions, ...omissions],
            release: { generation: installed?.generation ?? null, closure: installed ? bindingDigest(installed) : null, duties, registrations, lost: [...release.hooks.lost], omissions: [...release.hooks.causes], nativeEffectsVerified: false as const },
          });
          return Object.freeze({
            record, inline: immutable(inline),
            verify() {
              requireSelection(owner.admit(route.gate, intent) && (!installed || release.lease?.eligible()), "owner");
              if (protectedLaunch) requireSelection(protection(), "owner");
              if (installed && duties.includes(`${input.host}.tool-check`)) {
                try { checkedContext(installed); }
                catch { throw new TrackedSelectionError("drift"); }
              }
              for (const [path, hash] of requiredPins) read(path, hash);
            },
            skillPath(name: string) {
              const selected = index.skills.find(item => item.name === name);
              requireSelection(selected, "missing");
              read.check(selected.path);
              return join(root, selected.path);
            },
            readGuide(path: string, trigger: GuideTrigger) {
              // Verify the complete source before removing a duty already delivered at startup.
              return renderGuide(projectInline(path, guides.readGuide(path, trigger), "later"));
            },
            readWorkflow(path: string, trigger: "explicit-ticket-guidance") {
              const selected = index.workflows.find(item => item.path === path && item.firstUse === trigger);
              requireSelection(selected && protection(), "owner");
              return resources.readWorkflow(selected.path, selected.sha256);
            },
            readSkill(name: string) {
              const selected = index.skills.find(item => item.name === name);
              requireSelection(selected, "missing");
              return text(read(selected.path));
            },
          });
        },
      };
    },
  };
}

export type CompactSelection = ReturnType<ReturnType<ReturnType<typeof openTrackedSelection>["resolve"]>["bind"]>;
export { selectionDiagnostic, TrackedSelectionError } from "./source.js";
export type { GuideTrigger };
