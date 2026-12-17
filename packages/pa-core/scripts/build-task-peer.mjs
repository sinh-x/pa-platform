import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "dist/pi-task-peer.node");
if (process.platform === "linux") {
  mkdirSync(join(root, "dist"), { recursive: true });
  const temp = output + "." + process.pid;
  try {
    const include = [process.env.PA_NODE_INCLUDE, ...(process.env.PATH ?? "").split(delimiter)
      .filter(dir => dir && existsSync(join(dir, "node"))).map(dir => resolve(dir, "../include/node"))]
      .find(dir => dir && existsSync(join(dir, "node_api.h")));
    if (!include) throw Error("Node headers unavailable");
    execFileSync(process.env.CC || "cc", ["-O2", "-fPIC", "-shared", "-Wall", "-Werror",
      "-I", include, join(root, "native/pi-task-peer.c"), "-o", temp], { stdio: "inherit" });
    renameSync(temp, output);
  } catch (error) {
    rmSync(output, { force: true });
    if (process.env.PA_NODE_INCLUDE) throw error;
    console.warn("Pi peer verification unavailable. External task timers will show saved time.");
  } finally { rmSync(temp, { force: true }); }
}
