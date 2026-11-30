import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireLocalSourceFile, appendRegistryEvent, closeDb, verifyRegistryNativeAddon } from "@pa-platform/pa-core";
import registerPiPaExtension, {
  MAX_TOOL_BYTES,
  MAX_TOOL_LINES,
  boundJson,
  createPaTools,
  createPiSessionLifecycle,
  registerPiSessionModules,
  PI_PA_MODULES,
  interceptToolCall,
  type PiToolDefinition,
} from "./pi-extension/index.js";
import { BUNDLED_EDITOR_FACTORIES } from "./pi-extension/bundled-editors.js";
import { bindLocalReadTool } from "./pi-extension/bound-local-read.js";
import { resolveSelectedPiLaunch } from "./selected-pi-launch.js";
import { createQuestionTool } from "./pi-extension/question.js";
import { createTodoTool, reconstructTodoState, TodoStore } from "./pi-extension/todo.js";

const MANAGED_TOOLS = ["read", "bash", "question", "todo", "pa_ticket", "pa_bulletin", "pa_registry", "pa_status"] as const;
const INVARIANT_EXTENSION_COMMANDS = ["pa-context", "pa-git-context"] as const;

type ManagedToolName = (typeof MANAGED_TOOLS)[number];
interface ToolSmokeResult { name: ManagedToolName; status: "passed" }
interface ExtensionSmokeEvidence {
  factories: string[];
  commands: string[];
  shortcuts: string[];
  handlers: string[];
  guards: { destructiveCommand: "passed"; sensitivePath: "passed" };
  outputBounds: { maxBytes: number; maxLines: number; status: "passed" };
  todo: { registrations: 1; add: "passed"; list: "passed"; activeBranchRestore: "passed" };
}

export async function runHostNativeSmoke(addonPath: string): Promise<ReturnType<typeof verifyRegistryNativeAddon> & { registryQuery: "PRAGMA user_version"; close: "explicit" }> {
  return { ...verifyRegistryNativeAddon(addonPath), registryQuery: "PRAGMA user_version", close: "explicit" };
}

export function expectedManagedExtensionCommands(factories: readonly string[]): string[] {
  const editorCommands = factories.flatMap((factory) => {
    if (factory.startsWith("pi-vimmode@")) return ["vimmode"];
    if (factory.startsWith("proper-base@")) return ["fast-global", "__proper-restore-model", "clear", "__proper-cancel-prompt"];
    throw new Error(`unknown bundled editor factory: ${factory}`);
  });
  return [...editorCommands, ...INVARIANT_EXTENSION_COMMANDS];
}

export function assertManagedExtensionCommands(actual: readonly string[], factories: readonly string[]): void {
  const expected = expectedManagedExtensionCommands(factories);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`registered extension commands mismatch: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
  }
}

export async function runHostManagedToolSmoke(addonPath: string): Promise<{ node: string; modules: string; tools: ToolSmokeResult[]; extension: ExtensionSmokeEvidence }> {
  const root = mkdtempSync(join(tmpdir(), "pap-156-tools-"));
  const previous = {
    aiUsage: process.env["PA_AI_USAGE_HOME"],
    registry: process.env["PA_REGISTRY_DB"],
    binding: process.env["PA_SQLITE_NATIVE_BINDING"],
    team: process.env["PA_TEAM"],
    mode: process.env["PA_MODE"],
  };
  process.env["PA_AI_USAGE_HOME"] = root;
  process.env["PA_REGISTRY_DB"] = join(root, "deployments", "registry.db");
  process.env["PA_SQLITE_NATIVE_BINDING"] = addonPath;
  // Frozen eight-tool native smoke is a legacy fixture, not an admission or
  // optional automation test in the invoking deployment's mode.
  process.env["PA_TEAM"] = "fixture";
  process.env["PA_MODE"] = "fixture";

  try {
    const fixtureText = "pap-156 managed read fixture\n";
    const fixturePath = join(root, "fixture.txt");
    writeFileSync(fixturePath, fixtureText);
    seedTicketFixture(root);
    appendRegistryEvent({
      deployment_id: "d-pap156",
      team: "builder",
      event: "started",
      timestamp: "2026-08-29T00:00:00.000Z",
      mode: "implement",
      runtime: "pi",
      binary: "ppa",
    });

    const registered: string[] = [];
    const registeredTools = new Map<string, PiToolDefinition>();
    const commands: string[] = [];
    const shortcuts: string[] = [];
    const handlers: string[] = [];
    const runtime: Parameters<typeof registerPiPaExtension>[0] = {
      registerTool: (tool) => { registered.push(tool.name); registeredTools.set(tool.name, tool as unknown as PiToolDefinition); },
      registerCommand: (name) => commands.push(name),
      registerShortcut: (shortcut) => shortcuts.push(shortcut),
      on: (event) => { handlers.push(event); },
    };
    const selected = resolveSelectedPiLaunch();
    if (selected) {
      const host = await import(pathToFileURL(join(selected.packageRoot, "dist/bundle/index.js")).href);
      if (host.VERSION !== selected.piVersion || process.versions.node !== selected.nodeVersion || addonPath !== selected.addonFile
        || host.PA_READ_PUBLICATION_VERSION !== "pa-read-publication/v1") throw new Error("selected Pi probe host mismatch");
      // A probe checks the selected API/Node/addon but receives no production
      // source binding or hard-link permission for the actual agent session.
      registerPiSessionModules(runtime, createPiSessionLifecycle(), PI_PA_MODULES, bindLocalReadTool(host.createReadToolDefinition, acquireLocalSourceFile));
    } else registerPiPaExtension(runtime);
    const expectedRegistered = ["read", "bash", "pa_ticket", "pa_bulletin", "pa_registry", "pa_status", "pa_template", "pa_workflow", "pa_decision", "question", "todo"];
    assertEqual(registered, expectedRegistered, "registered PA tools");
    if (registered.filter((name) => name === "todo").length !== 1) throw new Error("managed extension smoke did not register Todo exactly once");
    assertManagedExtensionCommands(commands, BUNDLED_EDITOR_FACTORIES);
    assertEqual(shortcuts, ["alt+i", "alt+g"], "registered panel shortcuts");
    for (const handler of ["tool_call", "agent_end", "session_shutdown"]) {
      if (!handlers.includes(handler)) throw new Error(`managed extension smoke did not register ${handler}`);
    }

    const context = { cwd: root, mode: "print", sessionManager: { getSessionId: () => "managed-tools-fixture", getSessionFile: () => undefined } };
    const read = registeredTools.get("read")!;
    const readResult = await read.execute("pap156-read", { path: fixturePath }, undefined, undefined, context);
    assertIncludes(toolText(readResult), "pap-156 managed read fixture", "read result");

    const bash = registeredTools.get("bash")!;
    const bashResult = await bash.execute("pap156-bash", { command: "printf pap-156-managed-bash" }, undefined, undefined, context);
    assertIncludes(toolText(bashResult), "pap-156-managed-bash", "bash result");

    const questionResult = await createQuestionTool().execute(
      "pap156-question",
      { question: "Select fixture", options: [{ label: "fixture" }] },
      undefined,
      undefined,
      { mode: "print" },
    );
    assertIncludes(toolText(questionResult), "Question unavailable in print mode", "question result");

    const todoStore = new TodoStore();
    const todoTool = createTodoTool(todoStore);
    const todoResult = await todoTool.execute("pap156-todo-add", { action: "add", text: "fixture task" }, undefined, undefined, undefined);
    assertIncludes(toolText(todoResult), "Task added", "todo add result");
    const todoList = await todoTool.execute("pap156-todo-list", { action: "list" }, undefined, undefined, undefined);
    assertIncludes(toolText(todoList), "fixture task", "todo list result");
    todoStore.apply({ action: "add", text: "discarded branch task" });
    reconstructTodoState(todoStore, [{ type: "message", message: { role: "toolResult", toolName: "todo", details: todoResult.details } }]);
    const restoredTodoList = await todoTool.execute("pap156-todo-restore", { action: "list" }, undefined, undefined, undefined);
    assertIncludes(toolText(restoredTodoList), "fixture task", "todo active-branch restore result");
    if (toolText(restoredTodoList).includes("discarded branch task")) throw new Error("todo active-branch restore retained an inactive branch task");

    const paTools = new Map(createPaTools().map((tool) => [tool.name, tool]));
    const paInputs: Array<[string, Record<string, unknown>, string]> = [
      ["pa_ticket", { action: "show", id: "PAP-900" }, "PAP-900"],
      ["pa_bulletin", { action: "list" }, "[]"],
      ["pa_registry", { action: "show", id: "d-pap156" }, "d-pap156"],
      ["pa_status", { id: "d-pap156" }, "d-pap156"],
    ];
    for (const [name, input, expected] of paInputs) {
      const tool = paTools.get(name);
      if (!tool) throw new Error(`managed tool smoke did not register ${name}`);
      const result = await tool.execute(`pap156-${name}`, input, undefined, undefined, undefined);
      assertIncludes(toolText(result), expected, `${name} result`);
    }

    const destructiveGuard = interceptToolCall({ name: "bash", input: { command: "rm -rf build" } });
    const sensitivePathGuard = interceptToolCall({ name: "read", input: { path: ".env" } });
    if (destructiveGuard.allowed || sensitivePathGuard.allowed) throw new Error("managed extension safety guard smoke failed");
    const bounded = boundJson({ output: Array.from({ length: 2_500 }, () => "🔥".repeat(30)).join("\n") });
    if (Buffer.byteLength(bounded, "utf8") > MAX_TOOL_BYTES || bounded.split("\n").length > MAX_TOOL_LINES) {
      throw new Error("managed extension output bounds smoke failed");
    }

    return {
      node: process.version,
      modules: process.versions.modules ?? "unknown",
      tools: MANAGED_TOOLS.map((name) => ({ name, status: "passed" as const })),
      extension: {
        factories: [...BUNDLED_EDITOR_FACTORIES],
        commands,
        shortcuts,
        handlers: [...new Set(handlers)],
        guards: { destructiveCommand: "passed", sensitivePath: "passed" },
        outputBounds: { maxBytes: MAX_TOOL_BYTES, maxLines: MAX_TOOL_LINES, status: "passed" },
        todo: { registrations: 1, add: "passed", list: "passed", activeBranchRestore: "passed" },
      },
    };
  } finally {
    closeDb();
    restoreEnv("PA_AI_USAGE_HOME", previous.aiUsage);
    restoreEnv("PA_REGISTRY_DB", previous.registry);
    restoreEnv("PA_SQLITE_NATIVE_BINDING", previous.binding);
    restoreEnv("PA_TEAM", previous.team);
    restoreEnv("PA_MODE", previous.mode);
    rmSync(root, { recursive: true, force: true });
  }
}

function seedTicketFixture(root: string): void {
  const tickets = join(root, "tickets");
  mkdirSync(tickets, { recursive: true });
  writeFileSync(join(tickets, "PAP-900.json"), JSON.stringify({
    id: "PAP-900",
    project: "pa-platform",
    title: "PAP-156 bounded tool fixture",
    summary: "Synthetic package smoke fixture",
    status: "implementing",
    priority: "low",
    type: "task",
    assignee: "builder/team-manager",
    estimate: "XS",
    tags: ["fixture"],
    createdAt: "2026-08-29T00:00:00.000Z",
    updatedAt: "2026-08-29T00:00:00.000Z",
  }, null, 2));
}

function toolText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((item) => item.text ?? "").join("\n");
}

function assertIncludes(actual: string, expected: string, label: string): void {
  if (!actual.includes(expected)) throw new Error(`${label} did not contain expected fixture evidence`);
}

function assertEqual(actual: string[], expected: string[], label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label} mismatch: ${JSON.stringify(actual)}`);
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const addonPath = process.argv[3];
  if (!addonPath || (mode !== "native" && mode !== "tools")) throw new Error("native-load: expected native|tools and an addon path");
  const result = mode === "native" ? await runHostNativeSmoke(addonPath) : await runHostManagedToolSmoke(addonPath);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
