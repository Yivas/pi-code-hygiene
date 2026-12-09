import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAnalyzer } from "../src/analyze.js";
import { filterModuleTypeWarning } from "../src/analyze-worker.js";

// A scorer with the shape of the one upstream ships, so the worker, the messages, the deadlines and
// the restarts can be tested without the real model or a real install. Markers in the text ask for
// what each test needs: LOADS reports which worker answered, HANG blocks past any deadline, THROW
// fails inside the scorer and EXIT kills the thread.
const ENGINE = [
  "globalThis.loads = (globalThis.loads ?? 0) + 1;",
  "export async function unpackNpzBuffer(buffer) { return { bytes: buffer.byteLength }; }",
  "export function scoreCode(code, weights, threshold) {",
  '  if (code.includes("EXIT")) process.exit(1);',
  '  if (code.includes("THROW")) throw new Error("scorer failed");',
  '  if (code.includes("HANG")) { const end = Date.now() + 5000; while (Date.now() < end); }',
  "  const squiggles = [];",
  '  code.split("\\n").forEach((line, index) => {',
  '    if (line.includes("TODO")) squiggles.push({ line: index + 1, col_start: 1, col_end: 5, probability: 0.9, kind: "comment_echo", message: "upstream text" });',
  '    if (line.includes("NEST")) squiggles.push({ line: index + 1, col_start: 1, col_end: 5, probability: 0.7, kind: "deep_nesting", message: "upstream text" });',
  '    if (line.includes("LOADS")) squiggles.push({ line: index + 1, col_start: 1, col_end: 5, probability: 0.5, kind: `loads_${globalThis.loads}`, message: "upstream text" });',
  "  });",
  "  return { score: threshold, squiggles };",
  "}",
].join("\n");

// A stand-in for the pack upstream ships: two heads, one of them a name this package does not
// know. Markers in the text ask for what each test needs: PACK gives the known head a finding on
// that line, UNKNOWN gives the other one, SLOWPACK blocks past any budget and PACKFAIL throws.
const WSP = [
  "export async function loadWsp(path) { return { path }; }",
  "export function run(mod, text) {",
  '  if (text.includes("PACKFAIL")) throw new Error("pack failed");',
  '  if (text.includes("SLOWPACK")) { const end = Date.now() + 5000; while (Date.now() < end); }',
  '  const lines = text.split("\\n");',
  "  const known = new Float32Array(lines.length);",
  "  const unknown = new Float32Array(lines.length);",
  "  lines.forEach((line, index) => {",
  '    if (line.includes("PACK")) known[index] = 0.75;',
  '    if (line.includes("UNKNOWN")) unknown[index] = 0.625;',
  "  });",
  "  return { line_probs: { phase_interleaved_monolith: known, future_pack_head: unknown } };",
  "}",
].join("\n");

function install(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-code-hygiene-engine-"));
  const enginePath = join(root, "engine.js");
  writeFileSync(enginePath, ENGINE);
  const weightsPath = join(root, "weights.npz");
  writeFileSync(weightsPath, "weights");
  const wspPath = join(root, "wsp.mjs");
  writeFileSync(wspPath, WSP);
  const packWeightsPath = join(root, "behavioral.wsp");
  writeFileSync(packWeightsPath, "pack");
  return { enginePath, weightsPath, wspPath, packWeightsPath, root };
}

// An analyzer over a synthetic install, closed and cleaned up when the test ends. `withoutPack`
// leaves the pack files out, like an install whose manifest does not pin them.
function analyzerFor(t, options = {}) {
  const { withoutPack = false, ...analyzerOptions } = options;
  const { enginePath, weightsPath, wspPath, packWeightsPath, root } = install(t);
  const analyzer = createAnalyzer({
    enginePath,
    weightsPath,
    ...(withoutPack ? {} : { wspPath, packWeightsPath }),
    ...analyzerOptions,
  });
  t.after(() => {
    analyzer.close();
    rmSync(root, { recursive: true, force: true });
  });
  return analyzer;
}

test("an analysis returns the score and the findings, best first, without upstream text", async (t) => {
  const analyzer = analyzerFor(t);
  const result = await analyzer.analyze("a\nTODO\nNEST\n", { threshold: 0.6, timeoutMs: 5000 });

  assert.equal(result.score, 0.6);
  assert.deepEqual(result.findings, [
    { line: 2, kind: "comment_echo", probability: 0.9 },
    { line: 3, kind: "deep_nesting", probability: 0.7 },
  ]);
  // The message of a squiggle is upstream's text and does not cross the thread boundary.
  assert.deepEqual(result.squiggles[0], { line: 2, kind: "comment_echo", probability: 0.9 });
});

test("the model is loaded once per worker and the worker answers the next analysis too", async (t) => {
  const analyzer = analyzerFor(t);
  const first = await analyzer.analyze("LOADS\n", { timeoutMs: 5000 });
  const second = await analyzer.analyze("LOADS\n", { timeoutMs: 5000 });
  assert.equal(first.findings[0].kind, "loads_1");
  assert.equal(second.findings[0].kind, "loads_1");
});

test("a missed deadline rejects as timeout and the next analysis starts a new worker", async (t) => {
  const analyzer = analyzerFor(t);
  const started = Date.now();
  await assert.rejects(analyzer.analyze("HANG\n", { timeoutMs: 50 }), (error) => error.reason === "timeout");
  assert.ok(Date.now() - started < 2000, "the worker was ended instead of waited for");

  // The counter starts again: this answer comes from a worker that loaded the model once.
  const after = await analyzer.analyze("LOADS\n", { timeoutMs: 5000 });
  assert.equal(after.findings[0].kind, "loads_1");
});

test("a scorer that throws rejects as worker_error and the next analysis still works", async (t) => {
  const analyzer = analyzerFor(t);
  await assert.rejects(analyzer.analyze("THROW\n", { timeoutMs: 5000 }), (error) => error.reason === "worker_error");
  const after = await analyzer.analyze("TODO\n", { timeoutMs: 5000 });
  assert.deepEqual(after.findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);
});

test("a worker that dies rejects as worker_error and the next analysis still works", async (t) => {
  const analyzer = analyzerFor(t);
  await assert.rejects(analyzer.analyze("EXIT\n", { timeoutMs: 5000 }), (error) => error.reason === "worker_error");
  const after = await analyzer.analyze("TODO\n", { timeoutMs: 5000 });
  assert.deepEqual(after.findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);
});

test("an aborted signal rejects as aborted, and a later analysis is unaffected", async (t) => {
  const analyzer = analyzerFor(t);
  const controller = new AbortController();
  const running = analyzer.analyze("HANG\n", { signal: controller.signal, timeoutMs: 5000 });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(running, (error) => error.reason === "aborted");

  // The controller of a session that ended does not reach the next analysis.
  const after = await analyzer.analyze("TODO\n", { timeoutMs: 5000 });
  assert.deepEqual(after.findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);
});

test("the warning filter drops the module-type one and passes every other warning", () => {
  const seen = [];
  const original = process.emitWarning;
  process.emitWarning = (warning, ...rest) => seen.push([warning, ...rest]);
  try {
    const restore = filterModuleTypeWarning();
    process.emitWarning("reparsing", { code: "MODULE_TYPELESS_PACKAGE_JSON" });
    process.emitWarning("engine says something", { code: "CUSTOM_ENGINE_WARNING" });
    restore();
    process.emitWarning("after restore", { code: "MODULE_TYPELESS_PACKAGE_JSON" });
  } finally {
    process.emitWarning = original;
  }
  // Only the custom one during the filter, and the filter is gone after restoring it.
  assert.deepEqual(
    seen.map(([, options]) => options?.code),
    ["CUSTOM_ENGINE_WARNING", "MODULE_TYPELESS_PACKAGE_JSON"],
  );
});

test("a job queued behind one that ran out of time is told the worker restarted", async (t) => {
  // One worker only, so the second analysis has to wait inside it instead of getting a second one.
  const analyzer = analyzerFor(t, { poolSize: 1 });
  const hanging = analyzer.analyze("HANG\n", { timeoutMs: 50 });
  const waiting = analyzer.analyze("TODO\n", { timeoutMs: 5000 });
  await assert.rejects(hanging, (error) => error.reason === "timeout");
  // The second one never got its turn: the scorer did not fail it, the worker was restarted.
  await assert.rejects(waiting, (error) => error.reason === "worker_restart");
  const after = await analyzer.analyze("TODO\n", { timeoutMs: 5000 });
  assert.deepEqual(after.findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);
});

test("close() ends the worker and leaves the analyzer able to start another one", async (t) => {
  const analyzer = analyzerFor(t);
  await analyzer.analyze("LOADS\n", { timeoutMs: 5000 });
  analyzer.close();
  const after = await analyzer.analyze("LOADS\n", { timeoutMs: 5000 });
  assert.equal(after.findings[0].kind, "loads_1");
});

test("a second analysis does not wait behind one that is busy", async (t) => {
  const analyzer = analyzerFor(t);
  const hanging = analyzer.analyze("HANG\n", { timeoutMs: 50 });
  const alongside = analyzer.analyze("TODO\n", { timeoutMs: 5000 });
  // With two workers the second analysis runs on its own and answers while the first one hangs.
  await assert.rejects(hanging, (error) => error.reason === "timeout");
  assert.deepEqual((await alongside).findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);
});

test("with both workers busy a third analysis waits inside one and is told the worker restarted", async (t) => {
  const analyzer = analyzerFor(t);
  // The three rejections arrive together, so each promise gets its outcome before any is awaited.
  const outcomeOf = (promise) => promise.then(() => "ok", (error) => error.reason);
  const first = outcomeOf(analyzer.analyze("HANG\n", { timeoutMs: 50 }));
  const second = outcomeOf(analyzer.analyze("HANG\n", { timeoutMs: 50 }));
  const third = outcomeOf(analyzer.analyze("TODO\n", { timeoutMs: 5000 }));
  assert.equal(await first, "timeout");
  assert.equal(await second, "timeout");
  // It never started: the worker it waited in was ended by the deadline of the job before it.
  assert.equal(await third, "worker_restart");
  const after = await analyzer.analyze("TODO\n", { timeoutMs: 5000 });
  assert.deepEqual(after.findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);
});

test("the pack answers after the main model and its findings arrive with it", async (t) => {
  const analyzer = analyzerFor(t);
  const result = await analyzer.analyze("TODO\nPACK\n", { timeoutMs: 5000, pack: true });
  assert.deepEqual(result.findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);
  assert.equal(result.pack.status, "ok");
  // The head this package knows and the one it does not both arrive named after the head.
  assert.deepEqual(result.pack.findings, [{ line: 2, kind: "phase_interleaved_monolith", probability: 0.75 }]);

  const unknown = await analyzer.analyze("UNKNOWN\n", { timeoutMs: 5000, pack: true });
  assert.deepEqual(unknown.pack.findings, [{ line: 1, kind: "future_pack_head", probability: 0.625 }]);
});

test("an analysis that does not ask for the pack never loads it", async (t) => {
  const analyzer = analyzerFor(t, { withoutPack: true });
  const result = await analyzer.analyze("TODO\nPACK\n", { timeoutMs: 5000, pack: true });
  assert.equal(result.pack.status, "off");
  assert.deepEqual(result.pack.findings, []);
  assert.deepEqual(result.findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);
});

test("a pack that misses its budget leaves the main result, and the next analysis works", async (t) => {
  const analyzer = analyzerFor(t);
  const result = await analyzer.analyze("TODO\nSLOWPACK\n", { timeoutMs: 5000, pack: true, packTimeoutMs: 50 });
  assert.equal(result.pack.status, "timeout");
  assert.deepEqual(result.findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);
  assert.deepEqual(result.pack.findings, []);

  const after = await analyzer.analyze("TODO\n", { timeoutMs: 5000 });
  assert.equal(after.pack.status, "off");
  assert.deepEqual(after.findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);
});

test("a pack that throws leaves the main result, and the worker stays usable", async (t) => {
  const analyzer = analyzerFor(t);
  const result = await analyzer.analyze("TODO\nPACKFAIL\n", { timeoutMs: 5000, pack: true });
  assert.equal(result.pack.status, "error");
  assert.deepEqual(result.findings, [{ line: 1, kind: "comment_echo", probability: 0.9 }]);

  const after = await analyzer.analyze("TODO\nPACK\n", { timeoutMs: 5000, pack: true });
  assert.equal(after.pack.status, "ok");
});

test("an error that arrives after the worker was ended does not become a process exception", async (t) => {
  // A double for the thread: it never answers, so the deadline ends it. The error is emitted
  // afterwards, when the analyzer has already dropped every listener of that thread.
  const threads = [];
  const analyzer = createAnalyzer({
    createWorker: () => {
      const thread = new EventEmitter();
      thread.postMessage = () => {};
      thread.ref = () => {};
      thread.unref = () => {};
      thread.terminate = () => Promise.resolve();
      threads.push(thread);
      return thread;
    },
  });
  t.after(() => analyzer.close());

  await assert.rejects(analyzer.analyze("TODO\n", { timeoutMs: 20 }), (error) => error.reason === "timeout");
  assert.equal(threads.length, 1);

  // An emitter with no listener for `error` throws where it is emitted. The analyzer has to keep
  // one on the thread it ended, or a late failure would take the host process down with it.
  assert.doesNotThrow(() => threads[0].emit("error", new Error("late failure")));
  assert.equal(threads[0].listenerCount("error"), 1);
});

test("an engine that is not there rejects instead of hanging", async (t) => {
  const { weightsPath, root } = install(t);
  const analyzer = createAnalyzer({ enginePath: join(root, "missing.js"), weightsPath });
  t.after(() => {
    analyzer.close();
    rmSync(root, { recursive: true, force: true });
  });
  await assert.rejects(analyzer.analyze("TODO\n", { timeoutMs: 5000 }), (error) => error.reason === "worker_error");
});
