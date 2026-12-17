// Only the Nix base uses this entry. Preserve module paths for import.meta.url,
// worker launches and the immutable selected-host resolver.
import { build } from "esbuild";
import { writeFile } from "node:fs/promises";

const options = { platform: "node", target: "node22", format: "esm", outdir: "dist", outbase: "src" };
const { metafile } = await build({
  ...options,
  entryPoints: ["cli", "run-data-worker", "axi-policy", "axi-browser", "axi-browser-routing",
    "background-runner", "prompt-preload"].map(name => `src/${name}.ts`),
  bundle: true, packages: "external", metafile: true, write: false,
  // The CLI rejects tracked launches before loading run.js. Preparation
  // shares coordinator code with the extension's SDK tool registration.
  external: ["./run.js", "../native-execution-tools.js"],
});
for (const [path, input] of Object.entries(metafile.inputs)) {
  if (path.endsWith("-extension.ts") || input.imports.some(dep => dep.path.startsWith("@earendil-works/"))) {
    throw new Error(`Pi dependency in coordinator graph: ${path}`);
  }
}
await build({ ...options, entryPoints: Object.keys(metafile.inputs) });
await writeFile("dist/native-execution-tools.js", `
import { selectedPiLaunchError } from "./selected-pi-launch.js";
export function registerNativeExecutionBuiltins() { throw selectedPiLaunchError("missing"); }
`);
