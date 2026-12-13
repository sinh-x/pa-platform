#!/usr/bin/env node
// Private Fish protocol. No launcher/adapters, registry, account or runtime probe.
import { loadConfig } from "../config.js";
import { runRuntime } from "../deploy/run-runtime.js";
import { modelCandidates, trackedModelConfig } from "../deploy/tracked-model.js";

const [query, selector, provider] = process.argv.slice(2);
try {
  const config = trackedModelConfig();
  // Use the launcher's config reader for implicit dispatch. If config is
  // unusable, stay quiet rather than suggesting a model for the wrong adapter.
  const runtime = runRuntime(selector || undefined, selector ? undefined : loadConfig().defaults?.runtime);
  if (!runtime || provider && runtime !== "pi") process.exitCode = 1;
  else if (query === "is-pi") process.exitCode = Number(runtime !== "pi");
  else if (query === "models") {
    for (const line of modelCandidates(config, runtime, provider)) console.log(line);
  } else process.exitCode = 1;
} catch { process.exitCode = 1; }
