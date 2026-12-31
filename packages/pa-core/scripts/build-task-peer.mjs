import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function buildNativeModule(name, feature) {
  const output = join(root, "dist", name + ".node");
  const temp = output + "." + process.pid;
  try {
    const include = [process.env.PA_NODE_INCLUDE, ...(process.env.PATH ?? "").split(delimiter)
      .filter(dir => dir && existsSync(join(dir, "node"))).map(dir => resolve(dir, "../include/node"))]
      .find(dir => dir && existsSync(join(dir, "node_api.h")));
    if (!include) throw Error("Node headers unavailable");
    execFileSync(process.env.CC || "cc", ["-O2", "-fPIC", "-shared", "-Wall", "-Werror",
      "-I", include, join(root, "native", name + ".c"), "-o", temp], { stdio: "inherit" });
    renameSync(temp, output);
  } catch (error) {
    rmSync(output, { force: true });
    throw new Error("PA build stopped. " + feature + " requires its native module. Check the Node.js headers and C compiler before rebuilding.", { cause: error });
  } finally {
    rmSync(temp, { force: true });
  }
}

if (process.platform === "linux") {
  mkdirSync(join(root, "dist"), { recursive: true });
  buildNativeModule("pi-task-peer", "Tracked sessions");
  buildNativeModule("daily-facts", "Private Daily Facts publication");
}
