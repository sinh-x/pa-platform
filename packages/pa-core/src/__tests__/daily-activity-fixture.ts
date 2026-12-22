import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { appendRegistryEvent, closeDb } from "../registry/index.js";
import type { RegistryEvent } from "../types.js";

export const ZONE = "Asia/Ho_Chi_Minh";

/** A disposable PA home with its own registry, configuration and repositories.
 * Nothing here can reach the operator's registry: every path that PA resolves
 * is redirected under one temporary folder, which is removed after the test. */
export function activityFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "daily-activity-")));
  const registry = join(root, "usage", "deployments", "registry.db");
  const config = join(root, "config");
  const env: Record<string, string> = {
    PA_AI_USAGE_HOME: join(root, "usage"),
    PA_REGISTRY_DB: registry,
    PA_PLATFORM_CONFIG: config,
    PA_PLATFORM_HOME: config,
    XDG_CONFIG_HOME: join(root, "xdg"),
  };
  const before = new Map(Object.keys(env).map(name => [name, process.env[name]]));
  closeDb();
  Object.assign(process.env, env);
  t.after(() => {
    closeDb();
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(dirname(registry), { recursive: true });
  mkdirSync(config, { recursive: true });

  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env["PATH"], HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  return {
    root, registry, git,
    /** Replace the registered projects. JSON is valid YAML. */
    register(repos: Record<string, { path: string; prefix?: string }>) {
      writeFileSync(join(config, "config.yaml"), JSON.stringify({ repos }));
    },
    repository(name: string): string {
      const path = join(root, "repos", name);
      mkdirSync(path, { recursive: true });
      git(path, "init", "-q", "-b", "develop");
      git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "start");
      return path;
    },
    event(deploymentId: string, event: RegistryEvent["event"], timestamp: string, fields: Partial<RegistryEvent> = {}) {
      appendRegistryEvent({ team: "builder", ...fields, deployment_id: deploymentId, event, timestamp });
    },
  };
}
