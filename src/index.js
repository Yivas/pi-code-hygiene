// pi-code-hygiene: after every successful edit or write, run codehygiene on the file.
//
// It hooks the public `tool_result` event. In "on" mode (the default) it waits for the analysis
// and appends a short, non-imperative note to the result. In "shadow" mode it only records timings
// and counts and never touches the tool result. "fix" is the assertive variant (see
// fix.js): it reports only findings in the code the agent wrote in this run, with a recipe for each,
// adds a short rule to the system prompt, and stops after two rounds per file. It never marks a
// result as an error, never asks the agent to continue, and fails silently: a broken install
// must not slow the agent down or change what it sees.
//
//
// codehygiene itself (JavaScript, no dependencies) is installed outside this package, under
// $PI_CODE_HYGIENE_HOME (default %LOCALAPPDATA%/pi-hygiene):
//   src/codehygiene/  checkout of brianbell-x/codehygiene, pinned to a commit: engine.js and
//                     weights.npz are the whole analyser
//   manifest.sha256   hashes of those two files, in `sha256sum` format
//   config.json       mode, threshold and limits; see config.js
//   mode              optional legacy file, still read, never written
//   state/            shadow log and salt
// PI_CODE_HYGIENE_MODE overrides the configured mode. The scoring runs in a worker thread, see
// analyze.js; no interpreter is started and nothing is executed outside that worker.
//
// Every log line carries the version of the module that wrote it, and start-up writes one line per
// session with that version and whether the copy on disk is another one. `/reload` does not
// re-import a packaged ESM extension (Node caches the module per URL), so that line is how a
// mismatch shows up instead of being guessed.

import { createHash, createHmac, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createAnalyzer } from "./analyze.js";
import { createCommand } from "./command.js";
import { DEFAULTS, formatThreshold, readConfig, resolveHome, writeConfig } from "./config.js";
import { createFixTurn, FIX_GUIDELINE } from "./fix.js";
import { fingerprint, splitLines } from "./lines.js";

// Extensions the codehygiene README documents. Its source accepts a few more. 0.8.0 added .mts,
// .cts, .hh, .hxx and .bash to the list.
const EXTENSIONS = new Set([
  ".py", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".go", ".c", ".h",
  ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx", ".zig", ".java", ".cs", ".lua", ".bash",
]);
const IGNORED_DIRECTORIES = new Set(["node_modules", ".git", ".venv", "venv", "dist", "build", "target", "__pycache__"]);
// The squiggle kinds codehygiene can emit, from 0.5.1 to 0.8.0; anything else is reported as
// "other" so a version this package does not know cannot put free text into the log or the note.
// 0.7.0 dropped poor_naming, noisy_comment, swallowed_error and special_casing, and added
// repetitive_structure and comment_echo. 0.8.0 adds three kinds that only its behavioral pack
// emits, named after the pack's heads.
const KINDS = new Set([
  "deep_nesting", "poor_naming", "noisy_comment", "swallowed_error",
  "dense_line", "special_casing", "duplicate_block", "cramped_layout",
  "repetitive_structure", "comment_echo",
  "mutable_scope_entanglement", "non_monotonic_loop_and_cursor_mutation", "phase_interleaved_monolith",
]);

const MAX_FILE_BYTES = 200 * 1024;
const MAX_RUNNING = 2;
const MAX_QUEUED = 8;
const RUN_TIMEOUT_MS = 3000;
const MIN_RUN_MS = 500;
// The pack of codehygiene 0.8.0, measured before it was adopted: about 0.5 s on a file at the
// 200 KB cap, so it only runs below that cap and when that much of the analysis budget is left.
const PACK_MAX_BYTES = 200 * 1024;
const PACK_MIN_REMAINING_MS = 700;
const MAX_LOG_BYTES = 1024 * 1024;
const MAX_SNAPSHOTS = 256;
// The two files the manifest has to pin: the scorer and the model it reads.
const PINNED = ["engine.js", "weights.npz"];
// The two more the behavioral pack needs. They are loaded only when the manifest pins them too.
const PACK_FILES = ["wsp.mjs", "behavioral.wsp"];
// Which implementation produced a result. A record written before this change came from the Python
// command line; the field is what tells them apart in a log that spans an upgrade.
const ENGINE = "js";

// Read once, when the module is evaluated: a module that is already in memory keeps reporting the
// version that was on disk when it was loaded, which is exactly what is running.
const VERSION = readOwnVersion();
const LOADED_AT = new Date().toISOString();

// One activation per load. The newest one wins and older ones go inert, so a second copy in
// another location cannot register a second set of hooks. `/reload` emits session_shutdown, which
// marks this activation closed before the next one starts.
const ACTIVATION = Symbol.for("pi-code-hygiene.activation");
let activations = 0;

// `extensionOptions.createAnalyzer` is the seam the tests use to answer without a worker thread; it
// has the shape of the factory in analyze.js.
export default function codeHygiene(pi, extensionOptions = {}) {
  const activation = { id: `${process.pid}-${++activations}`, version: VERSION, closed: false };
  const previous = globalThis[ACTIVATION];
  globalThis[ACTIVATION] = activation;
  const active = () => globalThis[ACTIVATION] === activation;

  // Resolved per call, so a test can point the install folder somewhere else at any time.
  let runtimeCache;
  function runtime() {
    const home = resolveHome();
    if (runtimeCache?.key !== home) {
      // A worker still holding the previous install would answer with a model that is not there.
      runtimeCache?.analyzer?.close();
      const packageDir = join(home, "src", "codehygiene");
      runtimeCache = {
        key: home,
        home,
        packageDir,
        enginePath: join(packageDir, "engine.js"),
        weightsPath: join(packageDir, "weights.npz"),
        wspPath: join(packageDir, "wsp.mjs"),
        packWeightsPath: join(packageDir, "behavioral.wsp"),
        log: createLog(join(home, "state")),
        analyzer: undefined,
      };
    }
    return runtimeCache;
  }

  // The analysis side, created on the first analysis of this install and kept for the next one: the
  // worker loads the model once. Nothing is created until an analysis needs it.
  const makeAnalyzer = extensionOptions.createAnalyzer ?? createAnalyzer;
  function analyzer() {
    const current = runtime();
    current.analyzer ??= makeAnalyzer({
      enginePath: current.enginePath,
      weightsPath: current.weightsPath,
      wspPath: current.wspPath,
      packWeightsPath: current.packWeightsPath,
    });
    return current.analyzer;
  }

  if (previous && !previous.closed) {
    runtime().log.write({ outcome: "duplicate_load", v: VERSION, previous: previous.version });
  }

  const limiter = createLimiter(MAX_RUNNING, MAX_QUEUED);
  // Replaced at every session start: a runtime that is reused for another session must not inherit
  // the abort of the one that ended, or every later analysis would be recorded as aborted.
  let shutdown = new AbortController();
  const latestTicket = new Map();
  const lastNotice = new Map();
  const previousFingerprints = new Map(); // file -> fingerprints of its last analysis
  const snapshots = new Map(); // toolCallId -> configuration snapshot taken for that call
  let fixTurn = createFixTurn(); // `fix` mode state; a new user prompt starts a new one
  let ticketCounter = 0;
  let session = newSession();

  function newSession() {
    return { warned: new Set() };
  }

  // The configuration for this call. A rejected value is recorded once per session and reaches the
  // log only: saying it in the tool result would put harness configuration in front of the agent.
  function configuration() {
    const snapshot = readConfig(runtime().home);
    if (snapshot.problems.length > 0) remember("bad_config", { problem: snapshot.problems[0] });
    for (const item of snapshot.rejected) {
      if (item.key === "mode") remember("bad_mode", { value: item.value });
      else remember("bad_config", { setting: item.key, value: item.value });
    }
    return snapshot;
  }

  // A call that is blocked after tool_call never reaches tool_result, so the map is capped: an
  // orphaned snapshot costs a few bytes and nothing else, but it must not accumulate all session.
  function storeSnapshot(toolCallId, snapshot) {
    if (snapshots.size >= MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value);
    snapshots.set(toolCallId, snapshot);
  }

  function remember(outcome, payload) {
    // One record per setting, so a bad threshold and a bad round count both get named once.
    const key = payload?.setting ? `${outcome}:${payload.setting}` : outcome;
    if (session.warned.has(key)) return;
    session.warned.add(key);
    runtime().log.write({ outcome, v: VERSION, ...payload });
  }

  // Returns "" when codehygiene can be used, otherwise the reason it cannot. Cached for the
  // process so an edit does not re-hash the install every time; the menu asks for a fresh check.
  let installState;
  function installProblem() {
    if (installState === undefined) installState = checkInstall(runtime());
    return installState || undefined;
  }

  // Whether the pack can run at all: its two files have to be pinned by hash in the manifest, like
  // the scorer and the model. Cached for the process, like the install check.
  let packInstallState;
  function packProblem() {
    if (packInstallState === undefined) packInstallState = checkPack(runtime());
    return packInstallState || undefined;
  }

  // The one place that runs an analysis, so the edit path and the menu's check cannot drift apart.
  // A failure comes back as a reason instead of an exception: the caller records it, and no caller
  // of this extension is ever shown an error.
  async function runAnalysis({ text, thresholdCents, signal, timeout, pack = false }) {
    try {
      const result = await analyzer().analyze(text, {
        // The threshold is kept in cents so a value typed by hand cannot drift in floating point.
        threshold: thresholdCents / 100,
        signal,
        timeoutMs: Math.round(timeout),
        pack,
      });
      return { result };
    } catch (error) {
      // analyze.js rejects with a typed reason; anything else is a bug and the caller records it.
      if (typeof error?.reason !== "string") throw error;
      return { failure: error.reason };
    }
  }

  // Resolves to the text of the note to show ("" for none) and logs one record. If something
  // unexpected throws, the caller logs it instead.
  async function analyze(file, base, ticket, cwd, wrote, snapshot) {
    // The controller of this analysis, not whatever `shutdown` points at later: a session that
    // starts in the middle must not change how this record is labelled.
    const controller = shutdown;
    try {
      const skip = skipReason(file, cwd) ?? installProblem();
      if (skip) return skipped(base, skip);

      const before = snapshotOf(file, MAX_FILE_BYTES, true);
      if (!before) return skipped(base, "unreadable");
      const record = { ...base, bytes: before.bytes };

      // The time limit also covers waiting for a slot, so `on` mode never holds an edit longer.
      const queuedAt = performance.now();
      const release = await limiter.acquire().catch(() => undefined);
      if (!release) return dropped(record, "busy", file);
      try {
        if (controller.signal.aborted) return skipped(record, "shutdown");
        // A later edit of the same file replaced this job while it waited; only the last one counts,
        // and it compares against the file as that edit left it.
        if (latestTicket.get(file) !== ticket) return skipped(record, "superseded");
        const startedAt = performance.now();
        const remaining = RUN_TIMEOUT_MS - (startedAt - queuedAt);
        if (remaining < MIN_RUN_MS) return dropped(record, "busy", file);

        // The pack is asked for only when it is wanted, pinned, below its size cap and there is
        // enough of the budget left for it. Whatever else applies is what the record names.
        const pack = packState(snapshot.values.pack, packProblem(), before.bytes, remaining);
        const { result, failure } = await runAnalysis({
          text: before.text,
          thresholdCents: snapshot.values.thresholdCents,
          signal: controller.signal,
          timeout: remaining,
          pack: pack === "run",
        });
        const outcome = failure
          ? { outcome: failure, findings: [] }
          : { ...describeAnalysis(result), pack: pack === "run" ? result.pack.status : pack };
        // Findings describe the file as it was analyzed; if it changed meanwhile they are stale.
        const stale = snapshotOf(file)?.sha !== before.sha;
        const { findings, ...counts } = outcome;
        const usable = counts.outcome === "ok" && !stale;

        let note = "";
        let stats = {};
        if (counts.outcome === "ok") {
          const lines = splitLines(before.text);
          const fingerprints = new Set(findings.map((item) => fingerprint(item.kind, lines, item.line)).filter(Boolean));
          // A stale analysis describes text that is no longer in the file: it joins no comparison.
          if (!stale) {
            stats = compare(previousFingerprints.get(file), fingerprints);
            previousFingerprints.set(file, fingerprints);
          }
          if (usable && base.mode === "on") {
            const maxFindings = snapshot.values.maxFindings;
            const picked = pickForNote(findings, maxFindings);
            note = formatNote(picked.shown);
            stats.shown = picked.shown.length;
            if (picked.packCap > 0) stats.pack_cap = picked.packCap;
          } else if (usable && base.mode === "fix") {
            const review = fixTurn.review(file, lines, findings, {
              wrote,
              limits: { rounds: snapshot.values.rounds, maxFindings: snapshot.values.maxFindings },
            });
            note = review.text;
            stats = { ...stats, ...review.stats, shown: review.findings.length, suppressed: review.suppressed };
          } else if (base.mode === "fix") {
            observeLater(file);
          }
        } else if (base.mode === "fix") {
          // A failed analysis leaves the same problem: the edit happened anyway.
          observeLater(file);
        }
        // "superseded" needs nothing: the newer edit of the same file is analyzed, and that
        // analysis advances the comparison.
        runtime().log.write({
          ...record,
          ...counts,
          ...stats,
          queue_ms: Math.round(startedAt - queuedAt),
          run_ms: Math.round(performance.now() - startedAt),
          stale,
        });
        return note;
      } finally {
        release();
      }
    } finally {
      if (latestTicket.get(file) === ticket) latestTicket.delete(file);
    }
  }

  // The edit happened but its analysis cannot be used (the file changed while it ran, it failed,
  // or no slot was free): the next comparison has to start from the file as it is now, or an
  // unrelated edit would count as the re-check of a note it never answered.
  function observeLater(file) {
    const now = snapshotOf(file, MAX_FILE_BYTES, true);
    if (now) fixTurn.observe(file, splitLines(now.text));
  }

  // An edit the extension decided not to analyze: no baseline was taken for it either, so there is
  // nothing to compare against and nothing to record beyond the reason.
  function skipped(record, reason) {
    runtime().log.write({ ...record, outcome: "skipped", skip: reason });
    return "";
  }

  // An edit that was going to be analyzed and was dropped without one, for lack of capacity.
  function dropped(record, reason, file) {
    if (record.mode === "fix") observeLater(file);
    return skipped(record, reason);
  }

  // Before an edit of a file in `fix` mode: remember the file as it is, so that later "the code you
  // wrote" means the difference. A file that does not exist yet has no lines to compare against.
  // The configuration snapshot taken here is the one the matching tool_result uses.
  // Pi turns an error thrown here into a blocked tool call, so nothing may escape.
  pi.on("tool_call", (event, ctx) => {
    try {
      if (!active()) return;
      if (event?.toolName !== "edit" && event?.toolName !== "write") return;
      const snapshot = configuration();
      if (typeof event.toolCallId === "string") storeSnapshot(event.toolCallId, snapshot);
      if (snapshot.values.mode !== "fix") return;
      const file = targetOf(event.input, ctx?.cwd);
      if (!file || !EXTENSIONS.has(extname(file).toLowerCase()) || ignoredPath(file, ctx.cwd)) return;
      fixTurn.begin(file, baselineOf(file));
    } catch {
      // No baseline means no notes for this file, never a failed edit.
    }
  });

  pi.on("tool_result", (event, ctx) => {
    if (!active()) return;
    // Take the snapshot first, even for a failed tool: the call is over and nothing else uses it.
    const taken = typeof event?.toolCallId === "string" ? snapshots.get(event.toolCallId) : undefined;
    if (typeof event?.toolCallId === "string") snapshots.delete(event.toolCallId);
    if (event?.isError || (event?.toolName !== "edit" && event?.toolName !== "write")) return;
    let snapshot = taken;
    if (!snapshot) {
      try {
        snapshot = configuration();
      } catch {
        // A broken reader must not turn a successful edit into a failure; the defaults are safe.
        snapshot = { values: { ...DEFAULTS }, sources: { mode: "default" }, rejected: [], problems: [] };
      }
    }
    const currentMode = snapshot.values.mode;
    if (currentMode === "off") return;
    const file = targetOf(event.input, ctx?.cwd);
    if (!file || !EXTENSIONS.has(extname(file).toLowerCase())) return;

    const { log } = runtime();
    const ticket = ++ticketCounter;
    latestTicket.set(file, ticket);
    const base = {
      v: VERSION,
      engine: ENGINE,
      mode: currentMode,
      tool: event.toolName,
      ext: extname(file).toLowerCase(),
      path: log.pseudonym(file),
    };
    const run = () =>
      analyze(file, base, ticket, ctx.cwd, event.toolName === "write", snapshot).catch((error) => {
        log.write({ ...base, outcome: "internal_error", error: error instanceof Error ? error.name : "unknown" });
        return "";
      });

    // Shadow: defer all work so the hook returns before any file or process activity.
    if (currentMode === "shadow") {
      setImmediate(run);
      return;
    }
    return run().then((text) => {
      // `on` skips a note identical to the last one for the file; `fix` tracks what it showed.
      if (!text || (currentMode === "on" && lastNotice.get(file) === text)) return undefined;
      lastNotice.set(file, text);
      return { content: [...(event.content ?? []), { type: "text", text }] };
    });
  });

  // A run starts with a submitted prompt and gets fresh rounds and budgets. In `fix` mode the rule
  // joins the system prompt, once, as the same constant text every time.
  pi.on("before_agent_start", (event) => {
    if (!active()) return;
    fixTurn = createFixTurn();
    const options = event?.systemPromptOptions;
    if (!options || configuration().values.mode !== "fix") return;
    options.promptGuidelines ??= [];
    if (Array.isArray(options.promptGuidelines) && !options.promptGuidelines.includes(FIX_GUIDELINE)) {
      options.promptGuidelines.push(FIX_GUIDELINE);
    }
  });

  // One line per session: the version in memory, the version on disk, the mode that applies and
  // where it came from. It is written even in `off` mode, because a line is how you tell that the
  // extension is loaded at all when someone turned it off on purpose.
  pi.on("session_start", (event) => {
    if (!active()) return;
    session = newSession();
    snapshots.clear();
    // A previous shutdown aborted only the controller it saw; a session that starts here gets a
    // live one, so a reused runtime keeps working.
    if (shutdown.signal.aborted) shutdown = new AbortController();
    const snapshot = configuration();
    const disk = readOwnVersion();
    runtime().log.write({
      outcome: "session",
      v: VERSION,
      engine: ENGINE,
      reason: typeof event?.reason === "string" ? event.reason : "unknown",
      mode: snapshot.values.mode,
      mode_raw: snapshot.rawMode,
      mode_source: snapshot.sources.mode,
      threshold: formatThreshold(snapshot.values.thresholdCents),
      max_findings: snapshot.values.maxFindings,
      rounds: snapshot.values.rounds,
      pack: snapshot.values.pack,
      pack_source: snapshot.sources.pack,
      schema: snapshot.schema,
      // An install that cannot run leaves every edit unanalysed and says nothing on screen, so the
      // one line per session is where it shows. "ok" is written too, so an absent field never has
      // to be read as either state.
      install: installProblem() ?? "ok",
      pack_install: packProblem() ?? "ok",
      loaded_at: LOADED_AT,
      disk_version: disk,
      stale: disk !== VERSION,
    });
  });

  pi.on("session_shutdown", () => {
    activation.closed = true;
    shutdown.abort();
    // The worker and the model belong to the session that started them; the next session creates
    // its own on the first analysis.
    runtime().analyzer?.close();
  });

  // A second copy in the same process could try to register the same name; a name clash must not
  // break the load, so it is recorded and the first registration stays in charge.
  try {
    pi.registerCommand?.("hygiene", createCommand(commandDeps()));
  } catch (error) {
    runtime().log.write({
      outcome: "duplicate_command",
      v: VERSION,
      error: error instanceof Error ? error.name : "unknown",
    });
  }

  // What the command needs to read the state of this install. Everything is resolved per call, so
  // a menu that stays open while the environment changes keeps telling the truth.
  function commandDeps() {
    return {
      version: VERSION,
      loadedAt: LOADED_AT,
      runtime,
      configuration,
      diskVersion: () => readOwnVersion(),
      // Deliberately not the cached answer: asking for a check means asking again.
      installCheck: () => {
        const reason = checkInstall(runtime());
        return { ok: reason === "", reason };
      },
      // The same analyzer the edits use, on a fixed sample: a check that passes says the scorer ran
      // and found what it should, not only that a file existed.
      check: async () => {
        const release = await limiter.acquire().catch(() => undefined);
        if (!release) return { ok: false, reason: "busy" };
        try {
          const startedAt = performance.now();
          const { result, failure } = await runAnalysis({
            text: CHECK_SAMPLE,
            thresholdCents: readConfig(runtime().home).values.thresholdCents,
            signal: shutdown.signal,
            timeout: RUN_TIMEOUT_MS,
          });
          const ms = Math.round(performance.now() - startedAt);
          if (failure) return { ok: false, reason: failure, ms };
          return { ok: true, findings: result.findings.length, score: roundScore(result.score), ms };
        } catch (error) {
          // A worker that cannot even start rejects without a reason; the check reports it instead of
          // letting it escape through the command that asked for it.
          return { ok: false, reason: error instanceof Error ? error.name : "unknown" };
        } finally {
          release();
        }
      },
      packCheck: () => {
        const reason = packProblem();
        return { ok: reason === undefined, reason: reason ?? "" };
      },
      write: (patch) => writeConfig(runtime().home, patch),
      reset: () => writeConfig(runtime().home, { ...DEFAULTS }),
      logSummary: () => readLogSummary(runtime().log.file),
      logWrite: (record) => runtime().log.write({ v: VERSION, ...record }),
    };
  }
}

// A deep nesting pyramid: enough for a check to prove that the scorer really ran and found
// something, instead of only proving that a file was read. The swallowed error the previous sample
// used is not a kind 0.7.0 reports any more. This one scores 0.999 on line 7, above every threshold
// the configuration allows.
const CHECK_SAMPLE = [
  "def walk(items):",
  "    if items:",
  "        for item in items:",
  "            if item:",
  "                while item:",
  "                    if item > 0:",
  "                        item = item - 1",
  "    return items",
  "",
].join("\n");

function readOwnVersion() {
  try {
    const text = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(text);
    if (typeof parsed?.version === "string") return parsed.version;
  } catch {
    // An unreadable manifest means the version is unknown, not that the extension is broken.
  }
  return "unknown";
}

// Returns "" when the scorer can be used, otherwise the reason it cannot. The manifest catches
// accidental changes to the two pinned files; it is not an integrity control against someone who
// can write to the install folder, who can rewrite the manifest too. Nothing here starts the
// worker: the analysis only runs once this said yes.
function checkInstall({ home, enginePath, weightsPath }) {
  if (!existsSync(enginePath)) return "engine_missing";
  if (!existsSync(weightsPath)) return "weights_missing";
  let manifest;
  try {
    manifest = readFileSync(join(home, "manifest.sha256"), "utf8");
  } catch {
    return "manifest_missing";
  }
  const entries = manifest.split(/\r?\n/).filter(Boolean).map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line));
  if (entries.length === 0 || entries.includes(null)) return "manifest_invalid";
  // Both files must be pinned: a manifest that listed only the model would run an unhashed scorer.
  if (!PINNED.every((name) => entries.some(([, , path]) => path === `codehygiene/${name}`))) return "manifest_invalid";
  for (const [, hash, path] of entries) {
    // The pack files belong to checkPack, not to the install check: a pack that is missing or
    // changed only turns the pack off, it must not stop the analysis of the two pinned files.
    if (PACK_FILES.some((name) => path === `codehygiene/${name}`)) continue;
    const found = snapshotOf(join(home, "src", path), 50 * 1024 * 1024);
    if (found?.sha !== hash) return "pin_mismatch";
  }
  return "";
}

// The path Pi gives a tool may start with "@" or "~"; the built-in tools expand both too.
function targetOf(input, cwd) {
  const raw = input?.path;
  if (typeof raw !== "string" || raw === "" || typeof cwd !== "string") return undefined;
  const path = raw.startsWith("@") ? raw.slice(1) : raw;
  if (path === "~" || path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(1));
  return resolve(cwd, path);
}

// Only directories below the project count: a checkout that lives under a folder called
// "build" or "dist" must still be analyzed. Windows paths ignore case. A path with glob
// characters used to be skipped here, because the command line read the file name as a pattern;
// the analyzer reads the text of the file instead, so there is nothing left to skip.
function ignoredPath(file, cwd) {
  const inside = relative(cwd, file);
  const parts = (inside.startsWith("..") || isAbsolute(inside) ? file : inside).split(sep);
  if (parts.some((part) => IGNORED_DIRECTORIES.has(part.toLowerCase()))) return "ignored_dir";
  return undefined;
}

function skipReason(file, cwd) {
  const ignored = ignoredPath(file, cwd);
  if (ignored) return ignored;
  try {
    const stats = statSync(file);
    if (!stats.isFile()) return "not_file";
    if (stats.size > MAX_FILE_BYTES) return "too_large";
  } catch {
    return "unreadable";
  }
  return undefined;
}

// The text is kept only when asked for, to match findings with lines; it is never logged.
function snapshotOf(file, maxBytes = MAX_FILE_BYTES, withText = false) {
  try {
    if (statSync(file).size > maxBytes) return undefined;
    const content = readFileSync(file);
    const sha = createHash("sha256").update(content).digest("hex");
    return withText ? { sha, bytes: content.length, text: content.toString("utf8") } : { sha, bytes: content.length };
  } catch {
    return undefined;
  }
}

// Why the behavioral pack runs or does not, from what the configuration asks for, the reason it
// cannot run (second argument, if any) and what is left of the analysis budget. The answer is what
// the record names: `run` means the analyzer was asked for it, and then the record holds what the
// analyzer reported instead.
export function packState(wanted, problem, bytes, remainingMs) {
  if (wanted !== "behavioral") return "off";
  if (problem) return "unpinned";
  if (bytes > PACK_MAX_BYTES) return "too_large";
  if (remainingMs < PACK_MIN_REMAINING_MS) return "budget";
  return "run";
}

// Returns "" when the pack can be loaded, otherwise the reason it cannot. Like the install check,
// the manifest is what says so: both files have to be listed there and match their hash.
function checkPack({ home }) {
  let manifest;
  try {
    manifest = readFileSync(join(home, "manifest.sha256"), "utf8");
  } catch {
    return "pack_unpinned";
  }
  const entries = manifest.split(/\r?\n/).filter(Boolean).map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line));
  if (entries.length === 0 || entries.includes(null)) return "pack_unpinned";
  for (const name of PACK_FILES) {
    const entry = entries.find(([, , path]) => path === `codehygiene/${name}`);
    if (!entry) return "pack_unpinned";
    const found = snapshotOf(join(home, "src", `codehygiene/${name}`), 50 * 1024 * 1024);
    if (found?.sha !== entry[1]) return "pack_unpinned";
  }
  return "";
}

// A kind this package does not know collapses to "other", so a version of the scorer from the
// future cannot put free text into the log or into a note. The findings of the pack come after the
// ones of the main model and are marked, so a caller can tell them apart without reading kinds.
function describeAnalysis(result) {
  const kinds = {};
  const findings = [];
  const add = (squiggle, pack) => {
    const kind = KINDS.has(squiggle.kind) ? squiggle.kind : "other";
    kinds[kind] = (kinds[kind] ?? 0) + 1;
    findings.push({ line: squiggle.line, kind, probability: roundScore(squiggle.probability), ...(pack ? { pack: true } : {}) });
  };
  for (const squiggle of result.findings) add(squiggle, false);
  const packFindings = result.pack?.findings ?? [];
  for (const squiggle of packFindings) add(squiggle, true);
  return {
    outcome: "ok",
    // The command line used to round the score and every probability to four decimals before
    // printing them; the log keeps that shape.
    score: roundScore(result.score),
    squiggles: result.squiggles.length,
    pack_squiggles: packFindings.length,
    kinds,
    max_probability: findings.reduce((highest, item) => Math.max(highest, item.probability), 0),
    findings,
  };
}

function roundScore(value) {
  return Math.round(value * 10000) / 10000;
}

// Counts for the log: against the previous analysis of the same file, how many findings were
// resolved, persist or are new. Counts only.
function compare(previous, current) {
  if (!previous) return {};
  const persisted = [...current].filter((fp) => previous.has(fp)).length;
  return { resolved: previous.size - persisted, persisted, new_findings: current.size - persisted };
}

// The file's lines before an edit: null when it does not exist yet, undefined when it cannot be
// read or is too large to analyze.
function baselineOf(file) {
  try {
    const stats = statSync(file);
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return undefined;
    return splitLines(readFileSync(file, "utf8"));
  } catch (error) {
    return error?.code === "ENOENT" ? null : undefined;
  }
}

// What an `on` note may carry. The pack fires on many lines of ordinary code, so a note holds at
// most one of its findings and only next to a finding of the main model: a note that had nothing
// else would be the pack alone. Every pack finding left out is counted in the log as pack_cap.
function pickForNote(findings, maxFindings) {
  const main = findings.filter((finding) => !finding.pack);
  const pack = findings.filter((finding) => finding.pack);
  const shown = main.slice(0, maxFindings);
  let packCap = pack.length;
  if (shown.length > 0 && shown.length < maxFindings && pack.length > 0) {
    shown.push(pack[0]);
    packCap -= 1;
  }
  return { shown, packCap };
}

// Plain facts and no instruction to fix: the scorer is a heuristic with known false positives. One
// prefix line and the findings, nothing after them: the note is appended as its own content block,
// so no separator or closing line is needed, and anything longer turns into wallpaper on the
// hundredth edit of the day.
function formatNote(findings) {
  if (findings.length === 0) return "";
  const lines = findings.map((f) => `  line ${f.line}: ${f.kind} (${f.probability.toFixed(2)})`);
  return ["[code-hygiene] Heuristic readability observations (may be wrong, info only):", ...lines].join("\n");
}

// Runs at most `limit` tasks at once and refuses new waiters beyond `maxQueued`.
function createLimiter(limit, maxQueued) {
  let active = 0;
  const waiting = [];
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active--;
  };
  return {
    acquire() {
      if (active < limit) {
        active++;
        return Promise.resolve(release);
      }
      if (waiting.length >= maxQueued) return Promise.reject(new Error("busy"));
      return new Promise((resolveSlot) => waiting.push(() => resolveSlot(release)));
    },
  };
}

// A short summary of the log for the menu: size, last write, counts by outcome and the last lines
// in plain words. Only the last 128 KB are parsed, so a megabyte of history does not become a
// megabyte of work; the counts it reports are the counts of that tail.
function readLogSummary(file, tailLines = 20) {
  const empty = { size: 0, last: undefined, total: 0, outcomes: {}, tail: [] };
  let text;
  let size;
  try {
    size = statSync(file).size;
    const readFrom = Math.max(0, size - 128 * 1024);
    text = readFileSync(file).subarray(readFrom).toString("utf8");
    if (readFrom > 0) text = text.slice(text.indexOf("\n") + 1);
  } catch {
    return empty;
  }
  const records = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // A half-written last line is expected while another process appends.
    }
  }
  const outcomes = {};
  for (const record of records) {
    const key = record.outcome ?? "record";
    outcomes[key] = (outcomes[key] ?? 0) + 1;
  }
  return {
    size,
    last: records.at(-1)?.ts,
    total: records.length,
    outcomes,
    tail: records.slice(-tailLines),
  };
}

// The log holds counts, timings and the version that wrote them: no code, no diagnostic text and
// no real paths. Path IDs are an HMAC with a local salt. The salt has no access protection on
// Windows beyond the folder's permissions, so this hides paths from casual reading of the log, not
// from someone who can read the whole folder.
function createLog(directory) {
  let salt;
  const file = join(directory, "shadow.jsonl");

  function prepare() {
    if (salt) return;
    mkdirSync(directory, { recursive: true });
    const saltFile = join(directory, "salt.bin");
    // "wx" makes concurrent first runs agree on one salt: the loser reads the winner's file.
    try {
      writeFileSync(saltFile, randomBytes(16), { flag: "wx" });
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    salt = readFileSync(saltFile);
  }

  // Another Pi process may hold the log open; on Windows the rename then fails, so truncate.
  function rotate() {
    try {
      renameSync(file, `${file}.1`);
    } catch {
      writeFileSync(file, "");
    }
  }

  return {
    file,
    pseudonym(value) {
      try {
        prepare();
        return createHmac("sha256", salt).update(value).digest("hex").slice(0, 12);
      } catch {
        return "unavailable";
      }
    },
    write(record) {
      try {
        prepare();
        if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) rotate();
        appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...record })}\n`);
      } catch {
        // Logging must never affect the agent.
      }
    },
  };
}
