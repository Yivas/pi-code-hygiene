// The analysis side of the extension: one worker thread running the scorer upstream ships as
// JavaScript. Nothing is started as a process any more.
//
// The worker is created on the first analysis and kept for the next one, so the model is unpacked
// once per worker instead of once per edit. Analyses are queued inside it in arrival order: the
// scorer is synchronous, so a second one could not start before the first had finished anyway.
// The worker is unref'd while nothing is pending, so waiting for the next edit does not keep the
// process alive.
//
// A job that misses its deadline, a worker that throws and a signal that aborts all end the worker.
// After a missed deadline the worker is busy rather than idle, and its answer would arrive for a
// note nobody is waiting for any more. Each rejection carries `reason` (timeout, worker_error,
// worker_restart or aborted) and the next call starts a new worker. `worker_restart` is for the
// analyses that were queued behind one that ran out of time: they never started, so they are not a
// failure of the scorer. The message of the error is for a developer and
// is never logged: it can carry a path from the install folder.

import { Worker } from "node:worker_threads";

const WORKER_URL = new URL("./analyze-worker.js", import.meta.url);
const DEFAULT_TIMEOUT_MS = 3000;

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

// `createWorker` is a seam for the tests, not part of the public API: it lets a double stand in for
// the thread so that what happens around its end can be provoked on demand.
export function createAnalyzer({ enginePath, weightsPath, createWorker } = {}) {
  let worker;
  const jobs = new Map(); // id -> { id, resolve, reject, timer, signal, onAbort }
  let nextId = 0;

  function spawn() {
    // No `execArgv`: setting it would replace the flags this process was started with, loaders
    // included. The one warning that loading engine.js produces is filtered inside the worker.
    const created = createWorker ? createWorker() : new Worker(WORKER_URL, { workerData: { enginePath, weightsPath } });
    created.on("message", (message) => answer(message));
    created.on("error", () => stop("worker_error"));
    created.on("exit", () => stop("worker_error"));
    return created;
  }

  // Frees what a finished job held, without deciding its outcome.
  function settle(job) {
    jobs.delete(job.id);
    clearTimeout(job.timer);
    job.signal?.removeEventListener("abort", job.onAbort);
  }

  function fail(job, reason) {
    if (!jobs.has(job.id)) return;
    settle(job);
    job.reject(failure(reason, `analysis ${reason}`));
  }

  // Ends the worker and rejects the jobs it still held. Listeners go first: the exit that
  // terminate() causes is not a crash of the worker.
  function stop(reason) {
    const dying = worker;
    worker = undefined;
    if (!dying) return;
    dying.removeAllListeners();
    // Removing every listener also removed the one for `error`, and an error that arrives after
    // this point would be an uncaught exception in the host. It is not a crash of this job either
    // way: whatever it was doing is already rejected below.
    dying.on("error", () => {});
    dying.terminate().catch(() => {});
    for (const job of [...jobs.values()]) fail(job, reason);
  }

  function answer(message) {
    const job = jobs.get(message?.id);
    if (!job) return; // an answer to a job that timed out or was aborted meanwhile
    settle(job);
    const { score, squiggles } = message.result ?? {};
    if (message.error !== undefined) {
      // The worker remembers a failed load, so keeping it would make every later analysis fail the
      // same way until the host restarts. It is ended here, and the next call starts a fresh one.
      job.reject(failure("worker_error", String(message.error)));
      stop("worker_error");
    } else if (typeof score !== "number" || !Array.isArray(squiggles)) {
      job.reject(failure("worker_error", "unexpected result"));
      stop("worker_error");
    }
    else job.resolve({ score, squiggles, findings: findingsOf(squiggles) });
    if (jobs.size === 0) worker?.unref();
  }

  return {
    analyze(text, { threshold = 0.55, signal, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
      if (signal?.aborted) return Promise.reject(failure("aborted", "analysis aborted"));
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        // The worker is created here, so a worker that cannot start rejects the call instead of
        // throwing at it. ref() undoes the unref() of an idle worker: the answer it is about to
        // give has to keep the process alive.
        worker ??= spawn();
        const target = worker;
        target.ref();
        // Sent before the job is registered: the answer cannot arrive before this block ends, and
        // a send that throws leaves nothing to clean up.
        target.postMessage({ id, text, threshold });
        const job = { id, resolve, reject, signal, timer: undefined, onAbort: undefined };
        jobs.set(id, job);
        job.timer = setTimeout(() => {
          // The job that ran out of time is told exactly that. The ones still queued behind it never
          // started, so they are not a scorer failure: they are told the worker restarted, which is
          // what a later call does anyway.
          fail(job, "timeout");
          stop("worker_restart");
        }, Math.max(1, Math.round(timeoutMs)));
        if (signal) {
          job.onAbort = () => {
            fail(job, "aborted");
            stop("aborted");
          };
          signal.addEventListener("abort", job.onAbort);
        }
      });
    },

    // Ends the worker and rejects what it held as aborted. The analyzer stays usable: the next
    // analysis starts a new worker, which is what a session that begins after a shutdown needs.
    close() {
      stop("aborted");
    },
  };
}
