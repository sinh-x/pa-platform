import { spawn } from "node:child_process";

/** A stand-in Pi process. It loads the built session utilities, so Todo and
 * the context status run in the same process as they do in Pi. An instance
 * given another launch's environment presents copied IDs. */
export function piHost(cwd: string, env: NodeJS.ProcessEnv) {
  const root = new URL("../../", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { spawn } from "node:child_process";
    import { readFileSync } from "node:fs";
    import { registerHooks } from "node:module";
    // The build writes the installed manifest beside its output. Selected
    // plugins resolve through that manifest, not the workspace one.
    const root = ${JSON.stringify(root)};
    const { imports = {} } = JSON.parse(readFileSync(new URL("dist/pi-pa-package.json", root), "utf8"));
    registerHooks({ resolve: (name, context, next) => next(imports[name] ? new URL(imports[name], root).href : name, context) });
    const { default: register } = await import(new URL("dist/session-utilities-extension.js", root).href);
    const plain = { fg: (_, text) => text, bg: (_, text) => text, bold: text => text };
    const instances = new Map();
    function load(name, env) {
      const handlers = new Map(), tools = new Map();
      const screen = { status: undefined, draws: 0, frames: [] };
      const pi = new Proxy({
        on(event, handler) { handlers.set(event, [...handlers.get(event) ?? [], handler]); },
        registerTool(tool) { tools.set(tool.name, tool); },
        getThinkingLevel: () => "off", getActiveTools: () => [], getAllTools: () => [],
      }, { get: (target, key) => target[key] ?? (() => undefined) });
      const ui = new Proxy({ theme: plain, setStatus(id, text) {
        if (id === "pa-context") { screen.status = text; screen.draws++; screen.frames.push(text); }
      } }, { get: (target, key) => target[key] ?? (() => undefined) });
      const context = { cwd: process.cwd(), hasUI: true, mode: "rpc", ui, model: { provider: "demo", id: "test" },
        sessionManager: { getBranch: () => [], getEntries: () => [], getSessionId: () => "session" } };
      register(pi, env);
      instances.set(name, { handlers, tools, screen, context });
    }
    const actions = {
      load: ({ name, env }) => load(name, env),
      async event({ name, event }) {
        const { handlers, context } = instances.get(name);
        for (const handler of handlers.get(event) ?? []) await handler({}, context);
      },
      async tool({ name, operation, input }) {
        const result = await instances.get(name).tools.get("todo").execute(operation, input);
        return { details: result.details, text: result.content[0].text };
      },
      screen: ({ name }) => instances.get(name).screen,
      run: ({ argv, input, env }) => new Promise(resolve => {
        const p = spawn(process.execPath, argv, { env, stdio: ["pipe", "pipe", "pipe"], timeout: 15000 });
        let out = "", err = "";
        p.stdout.on("data", chunk => { out += chunk; });
        p.stderr.on("data", chunk => { err += chunk; });
        p.stdin.on("error", () => {});
        p.stdin.end(input);
        p.on("close", status => resolve({ status, out, err }));
      }),
    };
    process.on("message", async ({ id, action, ...request }) => {
      try { process.send({ id, value: await actions[action](request) }); }
      catch (error) { process.send({ id, error: String(error?.message ?? error) }); }
    });
    process.send({ id: 0 });
  `], { cwd, env, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let errors = "";
  child.stderr!.on("data", chunk => { errors += chunk; });
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let id = 0;
  const ready = new Promise<void>((resolve, reject) => { waiting.set(0, { resolve: () => resolve(), reject }); });
  child.on("message", ({ id, value, error }: { id: number; value?: unknown; error?: string }) => {
    const call = waiting.get(id);
    waiting.delete(id);
    if (error === undefined) call?.resolve(value);
    else call?.reject(Error(error));
  });
  child.once("exit", () => { for (const { reject } of waiting.values()) reject(Error("Pi host ended. " + errors.slice(0, 600))); });
  async function send<T>(action: string, request: object): Promise<T> {
    await ready;
    return new Promise<T>((resolve, reject) => {
      waiting.set(++id, { resolve: value => resolve(value as T), reject });
      child.send({ id, action, ...request });
    });
  }
  return {
    pid: child.pid!,
    load: (name: string, selected = env) => send<void>("load", { name, env: selected }),
    event: (name: string, event: string) => send<void>("event", { name, event }),
    todo: (name: string, operation: string, input: object) =>
      send<{ details: { tasks: Record<string, unknown>[]; nextId: number }; text: string }>("tool", { name, operation, input }),
    screen: (name: string) => send<{ status?: string; draws: number; frames: string[] }>("screen", { name }),
    run: (argv: string[], input = "", selected = env) => send<{ status: number | null; out: string; err: string }>("run", { argv, input, env: selected }),
    kill() { child.kill(); },
  };
}
