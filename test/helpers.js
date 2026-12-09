import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetConfigCache } from "../src/config.js";
import codeHygiene from "../src/index.js";

const ACTIVATION = Symbol.for("pi-code-hygiene.activation");

export const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// What src/analyze.js resolves for a set of squiggles: the score, the squiggles as the worker sends
// them, and the findings a caller can place in a file, best first.
export function analysis(squiggles = [], score = 0.29) {
  const findings = squiggles
    .filter((item) => Number.isInteger(item?.line) && typeof item?.probability === "number")
    .map(({ line, kind, probability }) => ({ line, kind, probability }))
    .sort((a, b) => b.probability - a.probability);
  return { score, squiggles, findings };
}

// What src/analyze.js rejects with: the extension reads the reason and never the message.
export function failure(reason) {
  const error = new Error(`analysis ${reason}`);
  error.reason = reason;
  return error;
}

// A fake Pi host and a fake install in a temp folder. Nothing here starts a worker or a process:
// the analysis is answered by `analyzer.impl`, which is what the worker thread would answer.
// `mode: null` leaves PI_CODE_HYGIENE_MODE unset, which is what the configuration tests need: with
// the variable set, the environment outranks the file and the file would never be read.
export function setup(t, { mode = "shadow", install = true, config, pack = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-code-hygiene-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const packageDir = join(home, "src", "codehygiene");
  const enginePath = join(packageDir, "engine.js");
  const weightsPath = join(packageDir, "weights.npz");
  mkdirSync(packageDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  if (install) {
    writeFileSync(enginePath, "engine");
    writeFileSync(weightsPath, "weights");
    // `pack` adds the two files of the behavioral pack to the install and to the manifest, the way
    // an install built from the 0.5.0 README has them.
    let manifest = `${sha256("engine")} *codehygiene/engine.js\n${sha256("weights")} *codehygiene/weights.npz\n`;
    if (pack) {
      writeFileSync(join(packageDir, "wsp.mjs"), "wsp");
      writeFileSync(join(packageDir, "behavioral.wsp"), "pack");
      manifest += `${sha256("wsp")} *codehygiene/wsp.mjs\n${sha256("pack")} *codehygiene/behavioral.wsp\n`;
    }
    writeFileSync(join(home, "manifest.sha256"), manifest);
  }

  const saved = { ...process.env };
  // A shell that exported these would otherwise decide what the test reads.
  for (const key of Object.keys(process.env)) if (key.startsWith("PI_CODE_HYGIENE_")) delete process.env[key];
  process.env.PI_CODE_HYGIENE_HOME = home;
  if (mode !== null && mode !== undefined) process.env.PI_CODE_HYGIENE_MODE = mode;
  if (config !== undefined) writeFileSync(join(home, "config.json"), JSON.stringify(config, null, 2));
  t.after(() => {
    for (const key of Object.keys(process.env)) if (key.startsWith("PI_CODE_HYGIENE_")) delete process.env[key];
    for (const [key, value] of Object.entries(saved)) if (key.startsWith("PI_CODE_HYGIENE_")) process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  });
  resetConfigCache();
  delete globalThis[ACTIVATION];

  const handlers = new Map();
  const commands = new Map();
  const execCalls = [];
  const analyzer = {
    calls: [],
    closed: 0,
    impl: async () => analysis([{ line: 3, kind: "deep_nesting", probability: 0.9 }]),
    analyze(text, options) {
      analyzer.calls.push({ text, ...options });
      return analyzer.impl(text, options);
    },
    close: () => {
      analyzer.closed++;
    },
  };
  const host = {
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (name, definition) => commands.set(name, definition),
    // The extension does not start processes any more; a host that is asked to fails the test that
    // would otherwise pass on a silent regression.
    exec: (...args) => {
      execCalls.push(args);
      throw new Error("pi.exec must not be called");
    },
  };
  codeHygiene(host, { createAnalyzer: () => analyzer });

  const logFile = join(home, "state", "shadow.jsonl");
  return {
    home, project, packageDir, enginePath, weightsPath, analyzer, execCalls, host, commands,
    configPath: join(home, "config.json"),
    // A command context: scripted answers for the dialogs, and a record of every notification.
    ctx: ({ hasUI = true, answers = [] } = {}) => {
      const queue = [...answers];
      const notes = [];
      const ui = {
        select: async () => (queue.length > 0 ? queue.shift() : undefined),
        confirm: async () => (queue.length > 0 ? queue.shift() : false),
        input: async () => (queue.length > 0 ? queue.shift() : undefined),
        notify: (text, level) => notes.push({ text, level }),
      };
      return { hasUI, ui, notes };
    },
    command: (args, context) => commands.get("hygiene").handler(args, context),
    sessionStart: (reason = "startup") => handlers.get("session_start")?.({ reason }),
    readConfigFile: () => {
      try {
        return JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
      } catch {
        return undefined;
      }
    },
    write: (name, text = "x = 1\n") => {
      const file = join(project, name);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, text);
      return file;
    },
    handler: (event, ctx) => handlers.get("tool_result")(event, ctx),
    fire: (toolName, path, extra = {}) =>
      handlers.get("tool_result")({ toolName, input: { path }, content: [{ type: "text", text: "ok" }], ...extra }, { cwd: project }),
    // What Pi does around one edit: tool_call before the file changes, tool_result after.
    before: (file, toolName = "edit") => handlers.get("tool_call")({ toolName, input: { path: file } }, { cwd: project }),
    result: (file, toolName = "edit") =>
      handlers.get("tool_result")(
        { toolName, input: { path: file }, content: [{ type: "text", text: "ok" }] },
        { cwd: project },
      ),
    change: (file, text, toolName = "edit") => {
      handlers.get("tool_call")({ toolName, input: { path: file } }, { cwd: project });
      writeFileSync(file, text);
      return handlers.get("tool_result")(
        { toolName, input: { path: file }, content: [{ type: "text", text: "ok" }] },
        { cwd: project },
      );
    },
    // A run starts: Pi calls this hook with the structured options of the system prompt.
    startRun: (systemPromptOptions) => handlers.get("before_agent_start")({ systemPromptOptions }),
    shutdown: () => handlers.get("session_shutdown")(),
    records: () => {
      try {
        return readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
    logText: () => {
      try {
        return readFileSync(logFile, "utf8");
      } catch {
        return "";
      }
    },
  };
}

export async function until(check, label) {
  for (let i = 0; i < 200; i++) {
    const value = check();
    if (Array.isArray(value) ? value.length > 0 : value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}
