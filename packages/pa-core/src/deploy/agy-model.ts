import type { DeployMode, TeamConfig } from "../types.js";
import { families } from "./agy-inventory.js";
import { agyModelDefault, trackedModelConfig, trackedPairDefaults } from "./tracked-model.js";
import { isReasoningEffort, REASONING_EFFORTS, type ReasoningEffort } from "./tracked-effort.js";

interface Choice { model?: string; effort?: string }
interface Intent { requested: string; family: string; level: ReasoningEffort; literal: boolean }

export function agyIntent(request: Choice, team?: TeamConfig, mode?: DeployMode, config = trackedModelConfig()): Intent | undefined {
  const defaults = trackedPairDefaults(config, "agy");
  const setting = request.model ?? mode?.agy_model ?? team?.agy_model ?? agyModelDefault(config);
  const requested = setting === undefined ? "neon" : setting;
  if (typeof requested !== "string") return;
  const effort = request.effort ?? mode?.agy_reasoning_effort ?? mode?.reasoning_effort ??
    team?.agy_reasoning_effort ?? team?.reasoning_effort ?? defaults.effort;
  for (const [name, family] of Object.entries(families)) {
    if (requested === name || requested === family) {
      const level = effort === undefined ? "medium" : effort;
      if (isReasoningEffort(level)) return { requested, family, level, literal: false };
    }
    for (const level of REASONING_EFFORTS) {
      if (requested !== `${family}-${level}`) continue;
      if (request.effort !== undefined && request.effort !== level) return;
      return { requested, family, level, literal: true };
    }
  }
}

export function selectAgyModel(intent: Intent, ids: ReadonlySet<string>) {
  const levels = intent.literal ? [intent.level] : REASONING_EFFORTS.slice(0, REASONING_EFFORTS.indexOf(intent.level) + 1).reverse();
  for (const level of levels) {
    const model = `${intent.family}-${level}`;
    if (ids.has(model)) return { model, level };
  }
}
