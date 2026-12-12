import bundled from "./claude-prices.json" with { type: "json" };

export interface ModelRates {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
}

export interface ModelPrice extends ModelRates {
  /** Higher rates for a call whose prompt (input + cache read + cache write) is over `overTokens`. */
  longPrompt?: ModelRates & { overTokens: number };
}

export interface PriceTable {
  schemaVersion: number;
  effectiveDate: string;
  source: string;
  currency: string;
  unit: string;
  models: Record<string, ModelPrice>;
}

export const BUNDLED_CLAUDE_PRICES: PriceTable = bundled;

export const PRICE_AGE_WARNING_DAYS = 90;

export interface ClaudeCall {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
  speed: unknown;
  serviceTier: unknown;
  inferenceGeo: unknown;
}

export const UNPRICED = {
  unknownModel: "model not in the price table",
  speed: "non-standard speed",
  tier: "non-standard service tier or region",
  cacheSplit: "cache write without a 5-minute/1-hour split",
  piNoCost: "no cost stored by Pi",
} as const;

function lookup(table: PriceTable, model: string): ModelPrice | undefined {
  const own = (name: string): ModelPrice | undefined => Object.prototype.hasOwnProperty.call(table.models, name) ? table.models[name] : undefined;
  // Dated snapshots ("-20251001") and context suffixes ("[1m]") share the base model's price.
  const base = model.replace(/\[[^\]]*\]$/, "");
  return own(model) ?? own(base) ?? own(base.replace(/-\d{8}$/, ""));
}

/** USD at list price for one Claude Code call, or the reason it cannot be priced. */
export function priceClaudeCall(call: ClaudeCall, table: PriceTable): { usd: number } | { reason: string } {
  const price = lookup(table, call.model);
  if (!price) return { reason: UNPRICED.unknownModel };
  if (call.speed !== undefined && call.speed !== null && call.speed !== "standard") return { reason: UNPRICED.speed };
  if (call.serviceTier !== undefined && call.serviceTier !== null && call.serviceTier !== "standard") return { reason: UNPRICED.tier };
  if (call.inferenceGeo !== undefined && call.inferenceGeo !== null && call.inferenceGeo !== "" && call.inferenceGeo !== "global" && call.inferenceGeo !== "not_available") return { reason: UNPRICED.tier };
  let write5m = 0;
  let write1h = 0;
  if (call.cacheCreate > 0) {
    if (call.cacheWrite5m === null || call.cacheWrite1h === null || call.cacheWrite5m + call.cacheWrite1h !== call.cacheCreate) return { reason: UNPRICED.cacheSplit };
    write5m = call.cacheWrite5m;
    write1h = call.cacheWrite1h;
  }
  const prompt = call.input + call.cacheRead + call.cacheCreate;
  const rates: ModelRates = price.longPrompt && prompt > price.longPrompt.overTokens ? price.longPrompt : price;
  const usd = (call.input * rates.input + call.output * rates.output + write5m * rates.cacheWrite5m + write1h * rates.cacheWrite1h + call.cacheRead * rates.cacheRead) / 1_000_000;
  return { usd };
}

/** Whole days from the table's effective date to `now` (UTC dates). */
export function priceTableAgeDays(table: PriceTable, now: Date): number {
  const effective = Date.parse(`${table.effectiveDate}T00:00:00Z`);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.floor((today - effective) / 86_400_000);
}

/** Schema problems in a price table; empty when valid. */
export function validatePriceTable(table: unknown): string[] {
  const problems: string[] = [];
  const rateKeys = ["input", "cacheWrite5m", "cacheWrite1h", "cacheRead", "output"] as const;
  const isRate = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (!table || typeof table !== "object") return ["price table is not an object"];
  const t = table as Record<string, unknown>;
  if (t["schemaVersion"] !== 1) problems.push("schemaVersion must be 1");
  if (typeof t["effectiveDate"] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(t["effectiveDate"]) || Number.isNaN(Date.parse(`${t["effectiveDate"]}T00:00:00Z`))) problems.push("effectiveDate must be YYYY-MM-DD");
  if (typeof t["source"] !== "string" || t["source"].length === 0) problems.push("source note is required");
  const models = t["models"];
  if (!models || typeof models !== "object" || Object.keys(models).length === 0) return [...problems, "models must be a non-empty object"];
  for (const [name, entry] of Object.entries(models as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") { problems.push(`${name}: not an object`); continue; }
    const e = entry as Record<string, unknown>;
    for (const key of rateKeys) if (!isRate(e[key])) problems.push(`${name}: ${key} must be a non-negative number`);
    if (e["longPrompt"] !== undefined) {
      const long = e["longPrompt"] as Record<string, unknown> | null;
      if (!long || typeof long !== "object" || !Number.isSafeInteger(long["overTokens"]) || (long["overTokens"] as number) <= 0) problems.push(`${name}: longPrompt.overTokens must be a positive integer`);
      else for (const key of rateKeys) if (!isRate(long[key])) problems.push(`${name}: longPrompt.${key} must be a non-negative number`);
    }
  }
  return problems;
}
