// Checks that the JavaScript scorer this package runs and the Python command line of the same
// upstream commit report the same thing, for the main model and for its behavioral pack. Not part
// of `npm test`: it needs a Python with numpy and the upstream checkout, which this package does
// not ship.
//
//   npm run parity
//
// Exit codes: 0 when every case matched, 1 when something differed, 2 when the comparison could not
// run because there is no Python to compare against, or because a head of the pack never fired and
// nothing was proven for it. Telling 0 from 2 matters: an install built from the README has no
// interpreter at all, and a silent pass there would be a lie.
//
// The comparison is finding by finding, against the Python command line of the checkout this
// install points at: line, kind, probability within 5e-5, and the score within 5e-5. The tolerance
// covers the command line's rounding to four decimals, and nothing else.
//
// The cases are small and deliberate: ordinary code, a nesting pyramid, a repetitive ladder, the
// same inputs with CRLF, with a BOM, with tabs and with characters outside ASCII, and one case for
// each head of the pack. The thresholds sit on both sides of the probabilities this analyser
// actually returns (it clusters them, near 0.917 and 0.999 for the main model and near 0.029 and
// 0.924 for the pack), so the threshold filter itself is exercised instead of being inert.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAnalyzer } from "../src/analyze.js";

const home = process.env.PI_CODE_HYGIENE_HOME ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "pi-hygiene");
const python =
  process.env.PI_CODE_HYGIENE_PYTHON ??
  join(home, "venv", process.platform === "win32" ? join("Scripts", "python.exe") : join("bin", "python"));
const packageDir = join(home, "src", "codehygiene");
const enginePath = join(packageDir, "engine.js");
const weightsPath = join(packageDir, "weights.npz");
const wspPath = join(packageDir, "wsp.mjs");
const packWeightsPath = join(packageDir, "behavioral.wsp");

if (![python, enginePath, weightsPath, wspPath, packWeightsPath].every((file) => existsSync(file))) {
  console.error(
    `parity: cannot run. Needs the Python command line, the engine and the pack at ${home}.\n` +
      "Point PI_CODE_HYGIENE_HOME at an install that has them, and PI_CODE_HYGIENE_PYTHON at an interpreter with numpy.",
  );
  process.exit(2);
}

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const analyzer = createAnalyzer({ enginePath, weightsPath, wspPath, packWeightsPath });
// The heads of the pack, as measured on the pinned commit. Every one of them has to fire somewhere
// in the cases below, or the comparison says nothing about it.
const PACK_HEADS = ["mutable_scope_entanglement", "non_monotonic_loop_and_cursor_mutation", "phase_interleaved_monolith"];

const pyramid = [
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
const ladder = [
  "def kind(v):",
  "    if v == 1:",
  '        return "one"',
  "    if v == 2:",
  '        return "two"',
  "    if v == 3:",
  '        return "three"',
  "    if v == 4:",
  '        return "four"',
  '    return "many"',
  "",
].join("\n");
// Real characters outside ASCII, on a body that still produces a finding, so the case exercises
// both the encoding and the comparison instead of only the score.
const accented = pyramid.replace("def walk(items):", "# Acentuación: niño, árbol, pingüino, ¿qué?\ndef walk(items):");
// Tabs instead of spaces, and spaces outside ASCII that a terminal may show as one column.
const tabbed = pyramid.replace(/ {4}/g, "\t");
const unicodeSpaces = pyramid.replace(/ {4}/g, "\u00a0\u2003\u2007\u3000");

// One loop whose cursor moves forwards and backwards inside its branches: the head that reports a
// cursor mutated out of order.
const cursor = [
  "def scan(values):",
  "    index = 0",
  "    seen = []",
  "    while index < len(values):",
  "        value = values[index]",
  "        if value < 0:",
  "            index += 2",
  "            continue",
  "        if value == 0:",
  "            index -= 1",
  "            seen.append(value)",
  "            continue",
  "        seen.append(value)",
  "        index += 1",
  "    return seen",
  "",
].join("\n");

// One loop that changes six names across its branches: the head that reports a scope where too many
// names are mutated.
const entanglement = [
  "def update(items):",
  "    value_0 = 0",
  "    value_1 = 0",
  "    value_2 = 0",
  "    value_3 = 0",
  "    value_4 = 0",
  "    value_5 = 0",
  "    for item in items:",
  "        if item > 0:",
  "            value_0 += item",
  "            value_1 += item",
  "            value_2 += item",
  "            value_3 += item",
  "            value_4 += item",
  "            value_5 += item",
  "        elif item < 0:",
  "            value_0 -= item",
  "            value_1 -= item",
  "            value_2 -= item",
  "            value_3 -= item",
  "            value_4 -= item",
  "            value_5 -= item",
  "        else:",
  "            value_0 = value_0 * 2",
  "            value_1 = value_1 * 2",
  "            value_2 = value_2 * 2",
  "            value_3 = value_3 * 2",
  "            value_4 = value_4 * 2",
  "            value_5 = value_5 * 2",
  "    return value_0, value_1, value_2, value_3, value_4, value_5",
  "",
].join("\n");

// One function that reads, parses, computes, prints and returns early, line after line: the head
// that reports phases interleaved in a single function.
const monolith = [
  "export function process(path) {",
  "  const state = {};",
  ...Array.from({ length: 8 }, (_, index) => [
    "  const raw = readFileSync(path, 'utf8');",
    "  const fields = raw.split(',');",
    `  const value = Number(fields[${index % 3}]);`,
    `  state[${index}] = value * 2;`,
    `  console.log(state[${index}]);`,
    "  if (value < 0) return null;",
    "  path = path + '.next';",
  ]).flat(),
  "  return state;",
  "}",
  "",
].join("\n");

const crafted = {
  pyramid,
  "pyramid-crlf": pyramid.replace(/\n/g, "\r\n"),
  "pyramid-bom": `\uFEFF${pyramid}`,
  "pyramid-tabs": tabbed,
  "pyramid-unicode-spaces": unicodeSpaces,
  ladder,
  "ladder-crlf": ladder.replace(/\n/g, "\r\n"),
  "outside-ascii": accented,
  empty: "",
  "pack-cursor": cursor,
  "pack-entanglement": entanglement,
  "pack-monolith": monolith,
};

// Probabilities cluster near 0.917 and 0.999, so these thresholds cut through both clusters.
const CRAFTED_THRESHOLDS = ["0.55", "0.91", "0.92", "0.9995"];

function pythonResult(file, threshold, pack) {
  try {
    const args = ["-I", "-B", packageDir, file, "--json", "--no-update-check", "--threshold", threshold];
    if (pack) args.push("--pack", "behavioral");
    const stdout = execFileSync(python, args, { encoding: "utf8", timeout: 60_000 });
    return JSON.parse(stdout);
  } catch (error) {
    // The reference is what cannot run. The JavaScript side failing is a different thing and must
    // not be dressed up as a missing install.
    throw Object.assign(new Error(error instanceof Error ? error.message : "unknown error"), { reference: true });
  }
}

// What the pack added: everything the command line reports with the pack on, minus what it reports
// without it. A squiggle is the same one when its line, kind and probability are.
function pythonPackSquiggles(file, threshold) {
  const withPack = (pythonResult(file, threshold, true).squiggles ?? []).map((item) => ({ ...item }));
  for (const item of pythonResult(file, threshold, false).squiggles ?? []) {
    const index = withPack.findIndex(
      (candidate) =>
        candidate.line === item.line && candidate.kind === item.kind && candidate.probability === item.probability,
    );
    if (index !== -1) withPack.splice(index, 1);
  }
  return withPack;
}

const byPosition = (a, b) => a.line - b.line || a.kind.localeCompare(b.kind) || a.probability - b.probability;
// The reference rounds to four decimals, so nothing below 5e-5 can be told from that rounding.
const TOLERANCE = 5e-5;

const compared = { main: 0, pack: 0 };
const perHead = Object.fromEntries(PACK_HEADS.map((head) => [head, 0]));
const differences = { main: 0, pack: 0 };
const worstGap = { main: 0, pack: 0 };

function noteDifference(model, label, message) {
  differences[model] += 1;
  console.error(`${label} (${model}): ${message}`);
}

// One model of one case: same count, then same line, kind and probability within the tolerance.
function compareFindings(model, label, mine, reference) {
  compared[model] += mine.length;
  if (mine.length !== reference.length) {
    noteDifference(model, label, `${mine.length} findings against ${reference.length}`);
    return;
  }
  const a = mine.slice().sort(byPosition);
  const b = reference.slice().sort(byPosition);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index].line !== b[index].line || a[index].kind !== b[index].kind) {
      noteDifference(model, label, `line ${a[index].line} ${a[index].kind} against line ${b[index].line} ${b[index].kind}`);
    }
    const gap = Math.abs(a[index].probability - b[index].probability);
    if (!Number.isFinite(gap)) {
      noteDifference(model, label, `probability is not a number on line ${a[index].line}`);
      continue;
    }
    worstGap[model] = Math.max(worstGap[model], gap);
    if (gap > TOLERANCE) {
      noteDifference(model, label, `probability ${a[index].probability} against ${b[index].probability} on line ${a[index].line}`);
    }
  }
}

async function compare(label, text, file, threshold) {
  // Parity is a measurement, not the product's path: the analysis gets more than the 3 s an edit
  // gets, so a slow machine cannot turn a match into a timeout.
  const mine = await analyzer.analyze(text, { threshold: Number(threshold), pack: true, timeoutMs: 60_000 });
  if (mine.pack.status !== "ok") {
    throw new Error(`the pack did not answer (${mine.pack.status})`);
  }
  const reference = pythonResult(file, threshold, false);
  const referencePack = pythonPackSquiggles(file, threshold);

  if (!Number.isFinite(mine.score) || !Number.isFinite(reference.score)) {
    noteDifference("main", label, `score is not a number (${mine.score} against ${reference.score})`);
  } else if (Math.abs(mine.score - reference.score) > TOLERANCE) {
    noteDifference("main", label, `score ${mine.score} against ${reference.score}`);
  }
  compareFindings("main", label, mine.squiggles, reference.squiggles ?? []);
  compareFindings("pack", label, mine.pack.findings, referencePack);
  for (const finding of mine.pack.findings) {
    if (finding.kind in perHead) perHead[finding.kind] += 1;
  }
}

const files = [];
for (const directory of ["src", "test"]) {
  for (const name of readdirSync(join(repo, directory))) {
    if (name.endsWith(".js")) files.push(join(repo, directory, name));
  }
}

let scratch;
try {
  scratch = mkdtempSync(join(tmpdir(), "pi-code-hygiene-parity-"));
  for (const [name, text] of Object.entries(crafted)) {
    const file = join(scratch, `${name}.py`);
    writeFileSync(file, text);
    for (const threshold of CRAFTED_THRESHOLDS) await compare(`${name} t=${threshold}`, text, file, threshold);
  }
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    await compare(file.slice(repo.length + 1).replace(/\\/g, "/"), text, file, "0.55");
  }
} catch (error) {
  // A reference that cannot run (no numpy, the wrong binary, a timeout) is not a difference: it is
  // the comparison failing to happen, and it must not read as exit 1.
  if (error?.reference) {
    console.error(`parity: cannot run. ${error.message}`);
    process.exitCode = 2;
  } else {
    console.error(`parity: the JavaScript side failed. ${error instanceof Error ? error.message : "unknown error"}`);
    process.exitCode = 1;
  }
} finally {
  analyzer.close();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}
if (process.exitCode === 2) process.exit(2);

if (compared.main + compared.pack === 0) {
  // Not a difference: nothing was compared. Exit 2 keeps "differed" meaning what it says.
  console.error("parity: no finding was compared, so nothing was proven. Check the cases and the install.");
  process.exit(2);
}
const silentHeads = PACK_HEADS.filter((head) => perHead[head] === 0);
if (silentHeads.length > 0) {
  console.error(`parity: no case made these heads of the pack fire, so nothing was proven for them: ${silentHeads.join(", ")}`);
  process.exit(2);
}

console.log(
  `parity: main ${compared.main} findings compared, ${differences.main} differences, worst probability gap ${worstGap.main.toExponential(1)}`,
);
console.log(
  `parity: pack ${compared.pack} findings compared, ${differences.pack} differences, worst probability gap ${worstGap.pack.toExponential(1)}`,
);
console.log(`parity: pack findings per head ${JSON.stringify(perHead)}`);
process.exit(differences.main + differences.pack === 0 ? 0 : 1);
