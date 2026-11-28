// Worker entry for one analysis: load the scorer upstream ships, unpack the model once, and answer
// each message with a result or an error. The parent decides when the worker stops.
//
// The engine is imported by the absolute URL the parent passes in `workerData`: it lives in the
// install folder, not in this package, and that folder usually has no package.json declaring its
// module type. The weights are read with `fs` instead of `loadWeights()`, which goes through
// `fetch` and cannot read a `file://` URL in Node.

import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";

// Loading engine.js makes Node re-read it as an ES module and warn about the module type, because
// the install folder has no package.json. A worker forwards its warnings to the process that
// started it, where that line lands on the host's own screen, so the warning is dropped while the
// engine loads and every other warning is passed through untouched.
export function filterModuleTypeWarning() {
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    const code = typeof warning === "object" ? warning?.code : rest.find((item) => typeof item === "object")?.code;
    if (code === "MODULE_TYPELESS_PACKAGE_JSON") return;
    emit.call(process, warning, ...rest);
  };
  return () => {
    process.emitWarning = emit;
  };
}

let model;

function load() {
  // One promise per worker: a failure is remembered instead of retried for every message, because
  // the parent ends the worker after the first one and the next call starts a new worker.
  model ??= (async () => {
    const restore = filterModuleTypeWarning();
    try {
      const engine = await import(pathToFileURL(workerData.enginePath).href);
      const archive = await readFile(workerData.weightsPath);
      // unpackNpzBuffer wants an ArrayBuffer it owns, and a Buffer is a view into a shared pool.
      const weights = await engine.unpackNpzBuffer(
        archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength),
      );
      return { engine, weights };
    } finally {
      restore();
    }
  })().catch((error) => {
    // The parent ends this worker on the first failure, so the promise is cleared here to leave the
    // module usable if a message ever arrives again.
    model = undefined;
    throw error;
  });
  return model;
}

// Imported as a module by a test, `parentPort` is null and only the helpers are used.
parentPort?.on("message", async ({ id, text, threshold }) => {
  try {
    const { engine, weights } = await load();
    const result = engine.scoreCode(text, weights, threshold);
    parentPort.postMessage({
      id,
      // Only what the extension logs or shows. The forward pass returns arrays of a few megabytes
      // for a large file, and a squiggle carries a message that is upstream's text, not ours.
      result: {
        score: result.score,
        squiggles: result.squiggles.map(({ line, kind, probability }) => ({ line, kind, probability })),
      },
    });
  } catch (error) {
    // The text is for the parent to name the failure, never to log: it can carry a path.
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : "unknown" });
  }
});
