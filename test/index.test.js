import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import codeHygiene, { packState } from "../src/index.js";
import { analysis, failure, setup, sha256, until } from "./helpers.js";

const OWN = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));

test("shadow mode records an analysis and leaves the tool result alone", async (t) => {
  const env = setup(t);
  const file = env.write("secret-name.py", "password = 'hunter2'\n");

  assert.equal(env.fire("edit", file), undefined);
  const [record] = await until(() => env.records().filter((r) => r.outcome), "a record");

  // The analyzer gets the text of the file and the configured threshold, and no process starts.
  assert.equal(env.analyzer.calls.length, 1);
  assert.equal(env.analyzer.calls[0].text, "password = 'hunter2'\n");
  assert.equal(env.analyzer.calls[0].threshold, 0.55);
  assert.equal(env.execCalls.length, 0);
  assert.equal(record.outcome, "ok");
  assert.equal(record.engine, "js");
  assert.equal(record.squiggles, 1);
  assert.deepEqual(record.kinds, { deep_nesting: 1 });
  assert.equal(record.mode, "shadow");
  assert.match(record.path, /^[0-9a-f]{12}$/);
  // The log must not carry code, paths or diagnostic text.
  // Any real path or snippet would show up in the raw text, whatever the field.
  const text = env.logText();
  assert.ok(!text.includes("secret-name") && !text.includes("hunter2") && !text.includes(env.project));
});

test("on mode appends a short note, never an error, and does not repeat an identical note", async (t) => {
  const env = setup(t, { mode: "on" });
  env.analyzer.impl = async () =>
    analysis([
      { line: 5, kind: "noisy_comment", probability: 0.7 },
      { line: 9, kind: "swallowed_error", probability: 0.95 },
      { line: 2, kind: "free text from a future version", probability: 0.6 },
      { line: 7, kind: "deep_nesting", probability: 0.8 },
    ]);
  const file = env.write("a.py");

  const patch = await env.fire("write", file);
  assert.equal(patch.isError, undefined);
  assert.equal(patch.content.length, 2);
  assert.equal(patch.content[0].text, "ok");
  const lines = patch.content[1].text.split("\n");
  assert.match(lines[0], /^\[code-hygiene\] Heuristic/);
  assert.deepEqual(lines.slice(1, 3), [
    "  line 9: swallowed_error (0.95)",
    "  line 7: deep_nesting (0.80)",
  ]);
  // One prefix line and two findings: a third finding would make four lines.
  assert.equal(lines.length, 3);
  assert.equal(env.records().at(-1).shown, 2);
  assert.ok(!patch.content[1].text.includes("future version"));
  assert.equal(env.records().at(-1).kinds.other, 1);
  assert.equal(await env.fire("write", file), undefined);
});

test("on mode repeats a note only when it differs from the previous one for that file", async (t) => {
  const env = setup(t, { mode: "on" });
  const file = env.write("a.py");
  const outputs = ["deep_nesting", "noisy_comment", "deep_nesting"].map((kind) => analysis([{ line: 1, kind, probability: 0.9 }]));
  const shown = [];
  for (const output of outputs) {
    env.analyzer.impl = async () => output;
    shown.push(Boolean(await env.fire("edit", file)));
  }
  assert.deepEqual(shown, [true, true, true]);
});

test("a leading @ and a project below a folder named build are handled", async (t) => {
  const env = setup(t);
  env.write("build/app/a.py", "nested = 1\n");
  const cwd = join(env.project, "build", "app");
  env.handler({ toolName: "edit", input: { path: "@a.py" } }, { cwd });
  await until(() => env.records().length > 0, "a record");
  assert.equal(env.records()[0].outcome, "ok");
  // A file below a folder named build is still analyzed: its text is what the analyzer got.
  assert.equal(env.analyzer.calls[0].text, "nested = 1\n");
  // A build folder inside the project is still ignored, in any letter case.
  env.handler({ toolName: "edit", input: { path: "Build/b.py" } }, { cwd: env.project });
  env.write("Build/b.py");
  await until(() => env.records().some((r) => r.skip === "ignored_dir"), "the ignored folder");
});

test("the mode file is read on every edit and a typo means off", async (t) => {
  const env = setup(t);
  delete process.env.PI_CODE_HYGIENE_MODE;
  const file = env.write("a.py");
  const modeFile = join(env.home, "mode");

  writeFileSync(modeFile, "on\n");
  assert.ok(await env.fire("edit", file));
  writeFileSync(modeFile, "onn\n");
  assert.equal(await env.fire("edit", file), undefined);
  assert.equal(env.analyzer.calls.length, 1);
  rmSync(modeFile);
  env.fire("edit", file);
  // With no source at all the mode falls back to the default, which is `on`.
  await until(() => env.records().some((r) => r.mode === "on"), "a record from the default mode");
});

test("a mode written with space or capitals still works", async (t) => {
  const env = setup(t);
  delete process.env.PI_CODE_HYGIENE_MODE;
  const modeFile = join(env.home, "mode");

  let n = 0;
  for (const text of ["On\n", "  on  ", "FIX\n"]) {
    writeFileSync(modeFile, text);
    const target = env.write(`m${++n}.py`);
    if (text.toLowerCase().includes("fix")) assert.equal(await env.fire("edit", target), undefined);
    else assert.ok(await env.fire("edit", target), text);
    assert.equal(env.records().filter((r) => r.outcome === "bad_mode").length, 0, text);
  }
  assert.equal(env.records().at(-1).mode, "fix");

  // The environment variable is read the same way.
  writeFileSync(modeFile, "off\n");
  process.env.PI_CODE_HYGIENE_MODE = " FIX ";
  assert.equal(await env.fire("edit", env.write("env.py")), undefined); // no baseline was taken
  assert.equal(env.records().at(-1).mode, "fix");
  assert.equal(env.records().filter((r) => r.outcome === "bad_mode").length, 0);
});

test("a wrong value in one source is reported even when the other source is right", async (t) => {
  const env = setup(t);
  const modeFile = join(env.home, "mode");
  const warnings = () => env.records().filter((r) => r.outcome === "bad_mode");

  // Wrong file, right environment variable: the variable applies and the file is named.
  writeFileSync(modeFile, "onn\n");
  process.env.PI_CODE_HYGIENE_MODE = "on";
  assert.ok(await env.fire("edit", env.write("a.py")));
  assert.equal(env.records().at(-1).mode, "on");
  await until(warnings, "the warning about the file");
  assert.equal(warnings()[0].value, "onn");
});

test("an unknown mode value is never used and is recorded once, whatever it fell back to", async (t) => {
  const env = setup(t);
  const file = env.write("a.py");
  const warnings = () => env.records().filter((r) => r.outcome === "bad_mode");

  // No mode file at all: the default applies, and the rejected value is still named.
  process.env.PI_CODE_HYGIENE_MODE = "loud";
  await env.fire("edit", file);
  await until(warnings, "the warning");
  assert.equal(warnings()[0].value, "loud");
  await until(() => env.records().some((r) => r.mode === "on"), "an analysis from the default mode");
  assert.equal(env.analyzer.calls.length, 1);

  // A second unknown value in the same session is not reported again.
  process.env.PI_CODE_HYGIENE_MODE = "louder";
  env.fire("edit", file);
  await until(() => env.records().length > 1, "another record");
  assert.equal(warnings().length, 1);
});

test("a value that cannot be printed safely is recorded as unprintable, and an empty file is not a typo", async (t) => {
  const env = setup(t);
  const modeFile = join(env.home, "mode");
  const warnings = () => env.records().filter((r) => r.outcome === "bad_mode");

  writeFileSync(modeFile, ""); // an empty file, as a truncated write leaves it
  process.env.PI_CODE_HYGIENE_MODE = `${'x'.repeat(40)}\u00df`;
  await env.fire("edit", env.write("a.py"));
  await until(warnings, "the warning");
  assert.equal(warnings()[0].value, "unprintable");
  await until(() => env.records().some((r) => r.mode === "on"), "an analysis from the default mode");
  assert.ok(!env.logText().includes("xxxx"));
});

test("a timeout is recorded as such and leaves the tool result alone", async (t) => {
  const env = setup(t, { mode: "on" });
  env.analyzer.impl = async () => {
    throw failure("timeout");
  };
  assert.equal(await env.fire("edit", env.write("a.py")), undefined);
  assert.equal(env.records().at(-1).outcome, "timeout");
});

test("a worker failure is recorded and the next analysis still works", async (t) => {
  const env = setup(t, { mode: "on" });
  let broken = true;
  env.analyzer.impl = async () => {
    if (broken) throw failure("worker_error");
    return analysis([{ line: 1, kind: "deep_nesting", probability: 0.9 }]);
  };
  const file = env.write("a.py");
  assert.equal(await env.fire("edit", file), undefined);
  assert.equal(env.records().at(-1).outcome, "worker_error");
  broken = false;
  const patch = await env.fire("edit", file);
  assert.match(patch.content.at(-1).text, /line 1: deep_nesting/);
  assert.equal(env.records().at(-1).outcome, "ok");
});

test("an unexpected failure is recorded with the file id and does not escape", async (t) => {
  const env = setup(t, { mode: "on" });
  env.analyzer.impl = async () => {
    throw new Error("no reason at all");
  };
  assert.equal(await env.fire("edit", env.write("a.py")), undefined);
  const record = env.records().at(-1);
  assert.equal(record.outcome, "internal_error");
  assert.match(record.path, /^[0-9a-f]{12}$/);
});

test("ignores events and files it should not analyze", async (t) => {
  const env = setup(t);
  env.fire("edit", env.write("a.py"), { isError: true });
  env.fire("read", env.write("b.py"));
  env.fire("write", env.write("notes.md"));
  // Without the session cwd a relative path would resolve against Pi's own directory.
  env.handler({ toolName: "write", input: { path: "c.py" } }, {});

  env.fire("write", env.write("node_modules/dep/index.js"));
  env.fire("write", env.write("big.py", "x = 1\n".repeat(40000)));
  await until(() => env.records().length >= 2, "skip records");

  assert.deepEqual(env.records().map((r) => r.skip).sort(), ["ignored_dir", "too_large"]);
  assert.equal(env.analyzer.calls.length, 0);
});

test("a path with glob characters is analyzed, because the analyzer reads the file's text", async (t) => {
  const env = setup(t);
  env.fire("edit", env.write("dir/[slug].ts", "slug = 1\n"));
  const [record] = await until(() => env.records().filter((r) => r.outcome === "ok"), "an analysis");
  assert.equal(record.ext, ".ts");
  assert.equal(env.analyzer.calls[0].text, "slug = 1\n");
});

test("a broken install runs nothing", async (t) => {
  const env = setup(t, { install: false });
  assert.equal(env.fire("edit", env.write("a.py")), undefined);
  await until(() => env.records().length > 0, "a record");
  assert.equal(env.records()[0].skip, "engine_missing");
  assert.equal(env.analyzer.calls.length, 0);

  // The model file is the other half of the analyser, and it is named on its own.
  const unweighted = setup(t, { mode: "on" });
  rmSync(unweighted.weightsPath);
  assert.equal(await unweighted.fire("edit", unweighted.write("a.py")), undefined);
  assert.equal(unweighted.records()[0].skip, "weights_missing");
  assert.equal(unweighted.analyzer.calls.length, 0);

  const tampered = setup(t, { mode: "on" });
  writeFileSync(tampered.enginePath, "changed");
  assert.equal(await tampered.fire("edit", tampered.write("a.py")), undefined);
  assert.equal(tampered.records()[0].skip, "pin_mismatch");
  assert.equal(tampered.analyzer.calls.length, 0);

  // A manifest that does not pin the scorer is rejected, however valid its other lines.
  const partial = setup(t, { mode: "on" });
  writeFileSync(join(partial.home, "manifest.sha256"), `${sha256("weights")} *codehygiene/weights.npz\n`);
  assert.equal(await partial.fire("edit", partial.write("a.py")), undefined);
  assert.equal(partial.records()[0].skip, "manifest_invalid");
  assert.equal(partial.analyzer.calls.length, 0);
});

test("off mode does nothing", async (t) => {
  const env = setup(t, { mode: "off" });
  assert.equal(await env.fire("edit", env.write("a.py")), undefined);
  assert.equal(env.analyzer.calls.length, 0);
  assert.equal(env.logText(), "");
});

test("runs at most two analyses at once and refuses beyond eight waiting", async (t) => {
  const env = setup(t);
  const gates = [];
  let running = 0;
  let peak = 0;
  env.analyzer.impl = () =>
    new Promise((resolve) => {
      running++;
      peak = Math.max(peak, running);
      gates.push(() => {
        running--;
        resolve(analysis([]));
      });
    });

  for (let i = 0; i < 12; i++) env.fire("write", env.write(`f${i}.py`, `x = ${i}\n`));
  await until(() => env.records().filter((r) => r.skip === "busy").length === 2 && gates.length === 2, "two running, two refused");
  await until(() => {
    for (const open of gates.splice(0)) open();
    return env.records().filter((r) => r.outcome === "ok").length >= 10;
  }, "ten analyses");
  assert.equal(peak, 2);
  assert.equal(env.records().filter((r) => r.outcome === "ok").length, 10);
});

test("a newer edit of the same file replaces the pending analysis", async (t) => {
  const env = setup(t);
  const gates = [];
  env.analyzer.impl = () => new Promise((resolve) => gates.push(() => resolve(analysis([]))));
  env.fire("write", env.write("a.py", "a = 1\n"));
  env.fire("write", env.write("b.py", "b = 1\n"));
  await until(() => gates.length === 2, "both slots busy");

  const target = env.write("c.py", "c = 1\n");
  env.fire("write", target);
  env.fire("write", target);
  // Both edits of c.py wait for a slot; the first one is dropped when it gets one.
  await until(() => {
    for (const open of gates.splice(0)) open();
    return env.records().filter((r) => r.outcome === "ok").length >= 3;
  }, "three analyses");
  assert.equal(env.records().filter((r) => r.skip === "superseded").length, 1);
});

test("a file that changes during analysis produces no note", async (t) => {
  const env = setup(t, { mode: "on" });
  const file = env.write("a.py", "a = 1\n");
  env.analyzer.impl = async () => {
    writeFileSync(file, "a = 2\n");
    return analysis([{ line: 1, kind: "deep_nesting", probability: 0.9 }]);
  };
  assert.equal(await env.fire("edit", file), undefined);
  assert.equal(env.records().at(-1).stale, true);
});

test("a check that cannot even start reports it instead of throwing", async (t) => {
  const env = setup(t);
  // A rejection without a typed reason is what a worker that cannot start produces.
  env.analyzer.impl = async () => {
    throw new Error("cannot start");
  };
  const command = env.commands.get("hygiene");
  await command.handler("check", { hasUI: false });
  const record = await until(() => env.records().find((item) => item.reason === "check_failed"), "the check record");
  assert.equal(record.outcome, "command");
});

test("the six kinds 0.7.0 emits reach the log by name, and an unknown one does not", async (t) => {
  const env = setup(t, { mode: "shadow" });
  const emitted = ["deep_nesting", "dense_line", "cramped_layout", "duplicate_block", "repetitive_structure", "comment_echo"];
  env.analyzer.impl = async () =>
    analysis([...emitted.map((kind, index) => ({ line: index + 1, kind, probability: 0.9 })), { line: 9, kind: "brand_new_kind", probability: 0.9 }]);
  await env.fire("edit", env.write("a.py"));
  const record = await until(() => env.records().find((item) => item.outcome === "ok"), "the analysis record");
  for (const kind of emitted) assert.equal(record.kinds[kind], 1, kind);
  assert.equal(record.kinds.other, 1);
  assert.equal(record.squiggles, emitted.length + 1);
});

test("the five extensions 0.8.0 adds are analyzed like the others", async (t) => {
  const env = setup(t);
  const added = [".mts", ".cts", ".hh", ".hxx", ".bash"];
  for (const extension of added) env.fire("write", env.write(`module${extension}`, "x = 1\n"));
  const records = await until(() => {
    const done = env.records().filter((r) => r.outcome === "ok");
    return done.length >= added.length ? done : [];
  }, "the five analyses");
  // One analysis per file, each one naming the extension it came from.
  assert.equal(env.analyzer.calls.length, added.length);
  const seen = records.map((r) => r.ext).sort();
  assert.deepEqual(seen, added.slice().sort());
});

test("the three kinds the behavioral pack emits reach the log by name, and an unknown one does not", async (t) => {
  const env = setup(t, { mode: "shadow" });
  const emitted = ["mutable_scope_entanglement", "non_monotonic_loop_and_cursor_mutation", "phase_interleaved_monolith"];
  env.analyzer.impl = async () =>
    analysis([...emitted.map((kind, index) => ({ line: index + 1, kind, probability: 0.9 })), { line: 9, kind: "future_pack_head", probability: 0.9 }]);
  await env.fire("edit", env.write("a.py"));
  const record = await until(() => env.records().find((item) => item.outcome === "ok"), "the analysis record");
  for (const kind of emitted) assert.equal(record.kinds[kind], 1, kind);
  assert.equal(record.kinds.other, 1);
  assert.equal(record.squiggles, emitted.length + 1);
});

test("every record names the version that wrote it", async (t) => {
  const env = setup(t);
  await env.fire("edit", env.write("a.py"));
  const [record] = await until(() => env.records().filter((r) => r.outcome === "ok"), "a record");
  assert.equal(record.v, OWN.version);
});

test("a session starts with one line saying which version runs and where the mode came from", async (t) => {
  const env = setup(t, { mode: null, config: { mode: "fix", threshold: 0.7 } });
  env.sessionStart("startup");
  const [record] = await until(() => env.records().filter((r) => r.outcome === "session"), "the session record");
  assert.equal(record.v, OWN.version);
  assert.equal(record.mode, "fix");
  assert.equal(record.mode_source, "config");
  assert.equal(record.threshold, "0.70");
  assert.equal(record.max_findings, 2);
  assert.equal(record.rounds, 2);
  assert.equal(record.reason, "startup");
  assert.equal(record.disk_version, OWN.version);
  assert.equal(record.stale, false);
  assert.equal(record.engine, "js");
  // An install that cannot run is visible there instead of only in the skipped records.
  assert.equal(record.install, "ok");
});

test("the session line is written even with the mode off", async (t) => {
  const env = setup(t, { mode: null, config: { mode: "off" } });
  env.sessionStart("resume");
  const [record] = await until(() => env.records().filter((r) => r.outcome === "session"), "the session record");
  assert.equal(record.mode, "off");
  assert.equal(record.reason, "resume");
  assert.equal(record.mode_raw, "off");
});

test("the session line names the pack and where it came from", async (t) => {
  const env = setup(t, { mode: null });
  env.sessionStart("startup");
  const [record] = await until(() => env.records().filter((r) => r.outcome === "session"), "the session record");
  assert.equal(record.pack, "behavioral");
  assert.equal(record.pack_source, "default");

  const off = setup(t, { mode: null, config: { version: 1, pack: "off" } });
  off.sessionStart("startup");
  const [offRecord] = await until(() => off.records().filter((r) => r.outcome === "session"), "the session record");
  assert.equal(offRecord.pack, "off");
  assert.equal(offRecord.pack_source, "config");
});

test("a pack value the build does not understand is recorded once and leaves the pack off", async (t) => {
  const env = setup(t, { mode: null, config: { version: 1, pack: "behavioural" } });
  env.sessionStart("startup");
  const [record] = await until(() => env.records().filter((r) => r.outcome === "session"), "the session record");
  assert.equal(record.pack, "off");
  assert.equal(record.pack_source, "rejected");

  env.fire("edit", env.write("a.py"));
  await until(() => env.records().some((r) => r.outcome === "ok"), "an analysis");
  const warnings = env.records().filter((r) => r.outcome === "bad_config" && r.setting === "pack");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].value, "behavioural");
});

test("an install whose manifest does not pin the pack leaves it off and the analysis goes on", async (t) => {
  const env = setup(t, { mode: "shadow" });
  env.fire("edit", env.write("a.py"));
  const record = await until(() => env.records().find((r) => r.outcome === "ok"), "the analysis record");
  assert.equal(record.pack, "unpinned");
  assert.equal(record.pack_squiggles, 0);
  assert.equal(env.analyzer.calls[0].pack, false);
  assert.equal(record.kinds.deep_nesting, 1);
});

test("a pack file missing from the install leaves the main analysis on", async (t) => {
  const env = setup(t, { mode: "shadow", pack: true });
  rmSync(join(env.packageDir, "wsp.mjs"));
  env.sessionStart("startup");
  env.fire("edit", env.write("a.py"));
  const record = await until(() => env.records().find((r) => r.outcome === "ok"), "the analysis record");
  assert.equal(record.outcome, "ok");
  assert.equal(record.pack, "unpinned");
  assert.equal(record.pack_squiggles, 0);
  assert.equal(env.analyzer.calls.length, 1);
  assert.equal(env.analyzer.calls[0].pack, false);
  const session = env.records().find((r) => r.outcome === "session");
  assert.equal(session.install, "ok");
  assert.equal(session.pack_install, "pack_unpinned");
  assert.equal(env.records().some((r) => r.skip === "pin_mismatch"), false);
});

test("a pack file that no longer matches its hash leaves the main analysis on", async (t) => {
  const env = setup(t, { mode: "shadow", pack: true });
  writeFileSync(join(env.packageDir, "behavioral.wsp"), "changed");
  env.sessionStart("startup");
  env.fire("edit", env.write("a.py"));
  const record = await until(() => env.records().find((r) => r.outcome === "ok"), "the analysis record");
  assert.equal(record.outcome, "ok");
  assert.equal(record.pack, "unpinned");
  assert.equal(record.pack_squiggles, 0);
  assert.equal(env.analyzer.calls.length, 1);
  assert.equal(env.analyzer.calls[0].pack, false);
  const session = env.records().find((r) => r.outcome === "session");
  assert.equal(session.install, "ok");
  assert.equal(session.pack_install, "pack_unpinned");
  assert.equal(env.records().some((r) => r.skip === "pin_mismatch"), false);
});

test("a pinned pack runs after the main model and its findings reach the log", async (t) => {
  const env = setup(t, { mode: "shadow", pack: true });
  env.analyzer.impl = async () => ({
    ...analysis([{ line: 3, kind: "deep_nesting", probability: 0.9 }]),
    pack: {
      status: "ok",
      findings: [
        { line: 4, kind: "phase_interleaved_monolith", probability: 0.9 },
        { line: 6, kind: "future_pack_head", probability: 0.8 },
      ],
    },
  });
  env.fire("edit", env.write("a.py"));
  const record = await until(() => env.records().find((r) => r.outcome === "ok"), "the analysis record");
  assert.equal(env.analyzer.calls[0].pack, true);
  assert.equal(record.pack, "ok");
  assert.equal(record.pack_squiggles, 2);
  assert.equal(record.kinds.deep_nesting, 1);
  assert.equal(record.kinds.phase_interleaved_monolith, 1);
  // A head this package does not know cannot put its name into the log.
  assert.equal(record.kinds.other, 1);
});

test("a pack that fails or misses its budget is recorded and the main findings stay", async (t) => {
  const env = setup(t, { mode: "shadow", pack: true });
  env.analyzer.impl = async () => ({
    ...analysis([{ line: 3, kind: "deep_nesting", probability: 0.9 }]),
    pack: { status: "timeout", findings: [] },
  });
  env.fire("edit", env.write("a.py"));
  const record = await until(() => env.records().find((r) => r.outcome === "ok"), "the analysis record");
  assert.equal(record.pack, "timeout");
  assert.equal(record.pack_squiggles, 0);
  assert.equal(record.kinds.deep_nesting, 1);
});

test("the pack is not asked for when the configuration turns it off", async (t) => {
  const env = setup(t, { mode: "shadow", pack: true, config: { version: 1, pack: "off" } });
  env.fire("edit", env.write("a.py"));
  const record = await until(() => env.records().find((r) => r.outcome === "ok"), "the analysis record");
  assert.equal(record.pack, "off");
  assert.equal(env.analyzer.calls[0].pack, false);
});

test("an on-mode note carries at most one pack finding, next to a finding of the main model", async (t) => {
  const env = setup(t, { mode: "on", pack: true });
  env.analyzer.impl = async () => ({
    ...analysis([{ line: 3, kind: "deep_nesting", probability: 0.9 }]),
    pack: {
      status: "ok",
      findings: [
        { line: 4, kind: "phase_interleaved_monolith", probability: 0.95 },
        { line: 6, kind: "phase_interleaved_monolith", probability: 0.85 },
        { line: 8, kind: "mutable_scope_entanglement", probability: 0.8 },
      ],
    },
  });
  const patch = await env.fire("write", env.write("a.py"));
  const lines = patch.content[1].text.split("\n");
  assert.equal(lines.length, 3);
  assert.ok(lines[1].includes("deep_nesting"), lines[1]);
  assert.equal(lines.filter((line) => /phase_interleaved_monolith|mutable_scope_entanglement/.test(line)).length, 1);
  const record = env.records().at(-1);
  assert.equal(record.shown, 2);
  assert.equal(record.pack_squiggles, 3);
  // The two findings of the pack that stayed out are counted, with the reason.
  assert.equal(record.pack_cap, 2);
});

test("a note with nothing but pack findings shows none of them", async (t) => {
  const env = setup(t, { mode: "on", pack: true });
  env.analyzer.impl = async () => ({
    ...analysis([]),
    pack: { status: "ok", findings: [{ line: 4, kind: "phase_interleaved_monolith", probability: 0.95 }] },
  });
  assert.equal(await env.fire("write", env.write("a.py")), undefined);
  const record = env.records().at(-1);
  assert.equal(record.shown, 0);
  assert.equal(record.pack_cap, 1);
});

test("packState names why the pack does not run", () => {
  assert.equal(packState("behavioral", undefined, 1024, 3000), "run");
  assert.equal(packState("off", undefined, 1024, 3000), "off");
  assert.equal(packState("behavioral", "pack_unpinned", 1024, 3000), "unpinned");
  assert.equal(packState("behavioral", undefined, 200 * 1024 + 1, 3000), "too_large");
  assert.equal(packState("behavioral", undefined, 1024, 699), "budget");
  assert.equal(packState("behavioral", undefined, 1024, 700), "run");
});

test("the session line says whether the pack files are pinned", async (t) => {
  const env = setup(t, { mode: null });
  env.sessionStart("startup");
  const [record] = await until(() => env.records().filter((r) => r.outcome === "session"), "the session record");
  assert.equal(record.pack_install, "pack_unpinned");

  const pinned = setup(t, { mode: null, pack: true });
  pinned.sessionStart("startup");
  const [pinnedRecord] = await until(() => pinned.records().filter((r) => r.outcome === "session"), "the session record");
  assert.equal(pinnedRecord.pack_install, "ok");
});

test("the threshold in config.json is the one the analyzer gets", async (t) => {
  const env = setup(t, { mode: null, config: { mode: "shadow", threshold: 0.4 } });
  env.fire("edit", env.write("a.py"));
  await until(() => env.analyzer.calls.length === 1, "the analysis");
  assert.equal(env.analyzer.calls[0].threshold, 0.4);
});

test("the fix rounds come from the configuration", async (t) => {
  const env = setup(t, { mode: null, config: { mode: "fix", rounds: 1 } });
  const file = env.write("a.py", "a = 1\n");
  env.analyzer.impl = async () => analysis([{ line: 2, kind: "deep_nesting", probability: 0.9 }]);
  const first = await env.change(file, "a = 1\nb = 2\n");
  assert.match(first.content.at(-1).text, /pass 1 of 1/);
  const second = await env.change(file, "a = 1\nb = 2\nc = 3\n");
  assert.equal(second, undefined);
  assert.ok(env.records().some((r) => r.round_after === 1), "the round is recorded");
});

test("a mode change in the middle of a call does not reach that call", async (t) => {
  const env = setup(t, { mode: null, config: { mode: "fix" } });
  const file = env.write("a.py", "a = 1\n");
  env.analyzer.impl = async () => {
    writeFileSync(join(env.home, "config.json"), JSON.stringify({ version: 1, mode: "on" }));
    return analysis([{ line: 2, kind: "deep_nesting", probability: 0.9 }]);
  };
  await env.change(file, "a = 1\nb = 2\n");
  assert.equal(env.records().at(-1).mode, "fix");
  await env.fire("edit", file);
  assert.equal(env.records().at(-1).mode, "on");
});

test("the note limit in config.json applies to on mode", async (t) => {
  const env = setup(t, { mode: null, config: { mode: "on", maxFindings: 1 } });
  env.analyzer.impl = async () =>
    analysis([
      { line: 2, kind: "deep_nesting", probability: 0.9 },
      { line: 3, kind: "noisy_comment", probability: 0.8 },
    ]);
  const result = await env.fire("edit", env.write("a.py", "a = 1\n"));
  const note = result.content.at(-1).text;
  assert.equal(note.match(/^ {2}line /gm).length, 1);
  assert.equal(env.records().at(-1).shown, 1);
});

test("a broken configuration never reaches the tool result", async (t) => {
  const env = setup(t, {
    mode: null,
    config: { mode: "on", threshold: "oops\u0000", rounds: 99, surprise: "nonsense text" },
  });
  const result = await env.fire("edit", env.write("a.py"));
  assert.match(result.content.at(-1).text, /code-hygiene/);
  assert.ok(!result.content.some((part) => String(part.text).includes("oops")));
  assert.ok(!result.content.some((part) => String(part.text).includes("nonsense")));
  const warnings = env.records().filter((r) => r.outcome === "bad_config");
  assert.equal(warnings.length, 2);
  assert.deepEqual(
    warnings.map((w) => w.setting),
    ["threshold", "rounds"],
  );
});

test("a session that starts after a shutdown works again on the same instance", async (t) => {
  const env = setup(t);
  env.sessionStart("startup");
  env.shutdown();
  env.sessionStart("new");
  await env.fire("edit", env.write("a.py"));
  const [record] = await until(() => env.records().filter((r) => r.outcome === "ok"), "an analysis");
  assert.equal(record.mode, "shadow");
});

test("a warning is written once per session and armed again by the next one", async (t) => {
  const env = setup(t, { mode: null, config: { mode: "on", threshold: 0.47 } });
  await env.fire("edit", env.write("a.py"));
  await until(() => env.records().some((r) => r.outcome === "bad_config"), "the first warning");
  await env.fire("edit", env.write("b.py"));
  assert.equal(env.records().filter((r) => r.outcome === "bad_config").length, 1);

  env.sessionStart("new");
  await env.fire("edit", env.write("c.py"));
  await until(() => env.records().filter((r) => r.outcome === "bad_config").length === 2, "the second warning");
});

test("a mode written wrong in config.json leaves the mode off, not the default", async (t) => {
  const env = setup(t, { mode: null, config: { mode: "loud" } });
  await env.fire("edit", env.write("a.py"));
  const [warning] = await until(() => env.records().filter((r) => r.outcome === "bad_mode"), "the warning");
  assert.equal(warning.value, "loud");
  // off means no analysis at all: a typo cannot start one.
  assert.equal(env.analyzer.calls.length, 0);
});

test("a name clash while registering the command is recorded and does not break the load", async (t) => {
  const env = setup(t);
  const second = {
    on: () => {},
    registerCommand: () => {
      throw new Error("duplicate name");
    },
  };
  codeHygiene(second);
  const [record] = await until(() => env.records().filter((r) => r.outcome === "duplicate_command"), "the record");
  assert.equal(record.v, OWN.version);
});

test("a second activation takes over and the first one goes quiet", async (t) => {
  const env = setup(t);
  const file = env.write("a.py");
  await env.fire("edit", file);
  const before = env.records().length;

  const second = { on: () => {}, registerCommand: () => {} };
  codeHygiene(second);
  const [duplicate] = await until(() => env.records().filter((r) => r.outcome === "duplicate_load"), "the duplicate record");
  assert.equal(duplicate.v, OWN.version);

  await env.fire("edit", file);
  assert.equal(env.records().length, before + 1);
});

test("after a clean shutdown a new activation registers without complaint", async (t) => {
  const env = setup(t);
  env.shutdown();
  const second = { on: () => {}, registerCommand: () => {} };
  codeHygiene(second);
  assert.equal(env.records().filter((r) => r.outcome === "duplicate_load").length, 0);
});

test("shutdown aborts a running analysis and records it as aborted", async (t) => {
  const env = setup(t);
  env.analyzer.impl = (_text, options) =>
    new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(failure("aborted"))));
  env.fire("edit", env.write("a.py"));
  await until(() => env.analyzer.calls.length === 1, "the analysis to start");
  env.shutdown();
  await until(() => env.records().some((r) => r.outcome === "aborted"), "an aborted record");
});
