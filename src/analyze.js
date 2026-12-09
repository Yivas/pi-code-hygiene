// The analysis side of the extension: worker threads running the scorer upstream ships as
// JavaScript. Nothing is started as a process any more.
//
// A worker is created on the first analysis and kept for the next one, so the model is unpacked
// once per worker instead of once per edit. There are at most two workers: an analysis goes to a
// worker that is free, a second worker is created only when the first one is busy, and an analysis
// that arrives with both busy waits inside the one that holds fewer jobs. Two edits of large files
// therefore no longer wait for each other, at the cost of unpacking the model twice. A worker is
// unref'd while it holds nothing, so waiting for the next edit does not keep the process alive.
//
// A job that misses its deadline, a worker that throws and a signal that aborts all end the worker
// that held the job. After a missed deadline the worker is busy rather than idle, and its answer
// would arrive for a note nobody is waiting for any more. Each rejection carries `reason` (timeout,
// worker_error, worker_restart, pack_restart or aborted) and the next call starts a new worker.
// `worker_restart` is for the analyses that waited inside a worker behind one that ran out of time:
// they never started, so they are not a failure of the scorer. `pack_restart` is for jobs that
// waited inside a worker ended because a pack missed its own budget, so they never started either.
// The message of the error is for a developer and is never logged: it can carry a path from the
// install folder.
//
// When the caller asks for the behavioral pack, the worker answers in two messages: the main model
// first, the pack after it. The job is resolved once both are in, or as soon as the pack misses its
// own budget, fails or throws: the findings of the main model are never lost to the pack, and the
// result says which happened in `pack.status` (ok, off, budget, timeout or error).

import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";

const WORKER_URL = new URL("./analyze-worker.js", import.meta.url);
const DEFAULT_TIMEOUT_MS = 3000;
const POOL_SIZE = 2;
// Measured on codehygiene 0.8.0: the pack takes about 0.5 s on a file at the 200 KB cap, so this is
// the budget it gets once the main model has answered. The deadline of the analysis still applies:
// the pack never pushes a job past it.
const PACK_TIMEOUT_MS = 1000;

function failure(reason, message) {
  const error = new Error(message);
  error.reason = reason;
  return error;
}

// The squiggles a caller can place in a file: one line, one kind, one probability, best first.
function findingsOf(squiggles) {
  return squiggles
    .filter((item) => Number.isInteger(item?.line) && typeof item?.probability === "number")
    .map(({ line, kind, probability }) => ({ line, kind, probability }))
    .sort((a, b) => b.probability - a.probability);
}

// `createWorker` and `poolSize` are seams for the tests, not part of the public API: the first lets
// a double stand in for the thread so that what happens around its end can be provoked on demand,
// the second forces the queueing that two workers normally avoid.
export function createAnalyzer({
  enginePath,
  weightsPath,
  wspPath,
  packWeightsPath,
  createWorker,
  poolSize = POOL_SIZE,
} = {}) {
  const workers = []; // { thread, jobs: Set<id> }
  const jobs = new Map(); // id -> { id, resolve, reject, worker, signal, main, pack, deadline, timer, onAbort }
  let nextId = 0;

  function spawn() {
    // No `execArgv`: setting it would replace the flags this process was started with, loaders
    // included. The one warning that loading engine.js produces is filtered inside the worker.
    const thread = createWorker
      ? createWorker()
      : new Worker(WORKER_URL, { workerData: { enginePath, weightsPath, wspPath, packWeightsPath } });
    const entry = { thread, jobs: new Set() };
    thread.on("message", (message) => answer(entry, message));
    thread.on("error", () => stop(entry, "worker_error"));
    thread.on("exit", () => stop(entry, "worker_error"));
    workers.push(entry);
    return entry;
  }

  // A free worker, a new one while the pool is under its size, or the one holding fewer jobs.
  function acquire() {
    const free = workers.find((entry) => entry.jobs.size === 0);
    if (free) return free;
    if (workers.length < poolSize) return spawn();
    return workers.reduce((fewest, entry) => (entry.jobs.size < fewest.jobs.size ? entry : fewest));
  }

  // Frees what a finished job held, without deciding its outcome.
  function settle(job) {
    jobs.delete(job.id);
    job.worker.jobs.delete(job.id);
    clearTimeout(job.timer);
    job.signal?.removeEventListener("abort", job.onAbort);
    // A worker with nothing to answer must not keep the process alive.
    if (job.worker.jobs.size === 0) job.worker.thread.unref();
  }

  function fail(job, reason) {
    if (!jobs.has(job.id)) return;
    settle(job);
    job.reject(failure(reason, `analysis ${reason}`));
  }

  // The main model answered: the job is resolved with what it found, plus whatever the pack adds.
  function resolveJob(job, status, packSquiggles) {
    if (!jobs.has(job.id)) return;
    settle(job);
    job.resolve({ ...job.main, pack: { status, findings: findingsOf(packSquiggles) } });
  }

  // Ends one worker and rejects the jobs it still held. Listeners go first: the exit that
  // terminate() causes is not a crash of the worker.
  function stop(entry, reason) {
    if (!workers.includes(entry)) return;
    workers.splice(workers.indexOf(entry), 1);
    entry.thread.removeAllListeners();
    // Removing every listener also removed the one for `error`, and an error that arrives after
    // this point would be an uncaught exception in the host. It is not a crash of this job either
    // way: whatever it was doing is already rejected below.
    entry.thread.on("error", () => {});
    entry.thread.terminate().catch(() => {});
    for (const id of [...entry.jobs]) {
      const job = jobs.get(id);
      if (!job) continue;
      // A job that already holds the result of the main model keeps it: only its pack is lost.
      if (job.main) resolveJob(job, "error", []);
      else fail(job, reason);
    }
  }

  function answer(entry, message) {
    const job = jobs.get(message?.id);
    if (!job) return; // an answer to a job that timed out, was aborted or was already resolved

    // The second message of a job that asked for the pack.
    if (message.pack !== undefined || message.pack_error !== undefined) {
      resolveJob(job, message.pack_error !== undefined ? "error" : "ok", message.pack?.squiggles ?? []);
      return;
    }

    const { score, squiggles } = message.result ?? {};
    if (message.error !== undefined) {
      // The worker remembers a failed load, so keeping it would make every later analysis fail the
      // same way until the host restarts. It is ended here, and the next call starts a fresh one.
      settle(job);
      job.reject(failure("worker_error", String(message.error)));
      stop(entry, "worker_error");
      return;
    }
    if (typeof score !== "number" || !Array.isArray(squiggles)) {
      settle(job);
      job.reject(failure("worker_error", "unexpected result"));
      stop(entry, "worker_error");
      return;
    }

    job.main = { score, squiggles, findings: findingsOf(squiggles) };
    clearTimeout(job.timer);
    if (!job.pack) {
      resolveJob(job, "off", []);
      return;
    }
    const left = job.deadline - performance.now();
    if (left <= 0) {
      resolveJob(job, "budget", []);
      return;
    }
    job.timer = setTimeout(
      () => {
        // Only the pack missed its budget, and the main result is kept. The worker is busy with
        // the pack, so it is ended and the next analysis starts a new one.
        resolveJob(job, "timeout", []);
        stop(entry, "pack_restart");
      },
      Math.min(job.packTimeoutMs, Math.round(left)),
    );
  }

  return {
    analyze(
      text,
      { threshold = 0.55, signal, timeoutMs = DEFAULT_TIMEOUT_MS, pack = false, packTimeoutMs = PACK_TIMEOUT_MS } = {},
    ) {
      if (signal?.aborted) return Promise.reject(failure("aborted", "analysis aborted"));
      const id = ++nextId;
      // A pack asked for without its files in the install cannot run: the request is dropped here
      // instead of failing inside the worker.
      const wantsPack = pack === true && Boolean(wspPath && packWeightsPath);
      return new Promise((resolve, reject) => {
        // The worker is created here, so a worker that cannot start rejects the call instead of
        // throwing at it. ref() undoes the unref() of an idle worker: the answer it is about to
        // give has to keep the process alive.
        const entry = acquire();
        entry.thread.ref();
        // Sent before the job is registered: the answer cannot arrive before this block ends, and
        // a send that throws leaves nothing to clean up.
        entry.thread.postMessage({ id, text, threshold, pack: wantsPack });
        const timeout = Math.max(1, Math.round(timeoutMs));
        const job = {
          id,
          resolve,
          reject,
          worker: entry,
          signal,
          main: undefined,
          pack: wantsPack,
          packTimeoutMs: Math.max(1, Math.round(packTimeoutMs)),
          deadline: performance.now() + timeout,
          timer: undefined,
          onAbort: undefined,
        };
        jobs.set(id, job);
        entry.jobs.add(id);
        job.timer = setTimeout(() => {
          // The job that ran out of time is told exactly that. The ones still waiting inside that
          // worker never started, so they are not a scorer failure: they are told the worker
          // restarted, which is what a later call does anyway.
          fail(job, "timeout");
          stop(entry, "worker_restart");
        }, timeout);
        if (signal) {
          job.onAbort = () => {
            fail(job, "aborted");
            stop(entry, "aborted");
          };
          signal.addEventListener("abort", job.onAbort);
        }
      });
    },

    // Ends every worker and rejects what they held as aborted. The analyzer stays usable: the next
    // analysis starts a new worker, which is what a session that begins after a shutdown needs.
    close() {
      for (const entry of [...workers]) stop(entry, "aborted");
    },
  };
}
