// Checks that the JavaScript scorer this package runs and the Python command line of the same
// upstream commit report the same thing. Not part of `npm test`: it needs a Python with numpy and
// the upstream checkout, which this package does not ship.
//
//   npm run parity
//
// Exit codes: 0 when every case matched, 1 when something differed, 2 when the comparison could not
// run because there is no Python to compare against. Telling 0 from 2 matters: an install built from
// the README has no interpreter at all, and a silent pass there would be a lie.
//
// The comparison is finding by finding, against the Python command line of the checkout this
// install points at: line, kind, probability within 1e-4, and the score within
// 1e-4. The tolerance covers the command line's rounding to four decimals, and nothing else.
//
// The cases are small and deliberate: ordinary code, a nesting pyramid, a repetitive ladder and the
// same inputs with CRLF, with a BOM and with characters outside ASCII. The thresholds sit on both
// sides of the probabilities this analyser actually returns (it clusters them, near 0.917 and
// 0.999), so the threshold filter itself is exercised instead of being inert.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

if (!existsSync(python) || !existsSync(enginePath) || !existsSync(weightsPath)) {
  console.error(
    `parity: cannot run. Needs the Python command line and the engine at ${home}.\n` +
      "Point PI_CODE_HYGIENE_HOME at an install that has both, and PI_CODE_HYGIENE_PYTHON at an interpreter with numpy.",
  );
  process.exit(2);
}

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const analyzer = createAnalyzer({ enginePath, weightsPath });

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

const crafted = {
  pyramid,
  "pyramid-crlf": pyramid.replace(/\n/g, "\r\n"),
  "pyramid-bom": `\uFEFF${pyramid}`,
  ladder,
  "ladder-crlf": ladder.replace(/\n/g, "\r\n"),
  "outside-ascii": accented,
  empty: "",
};

// Probabilities cluster near 0.917 and 0.999, so these thresholds cut through both clusters.
const CRAFTED_THRESHOLDS = ["0.55", "0.91", "0.92", "0.9995"];

function pythonResult(file, threshold) {
  try {
    const stdout = execFileSync(
      python,
      ["-I", "-B", packageDir, file, "--json", "--no-update-check", "--threshold", threshold],
      { encoding: "utf8", timeout: 60_000 },
    );
    return JSON.parse(stdout);
  } catch (error) {
    // The reference is what cannot run. The JavaScript side failing is a different thing and must
    // not be dressed up as a missing install.
    throw Object.assign(new Error(error instanceof Error ? error.message : "unknown error"), { reference: true });
  }
}

const byPosition = (a, b) => a.line - b.line || a.kind.localeCompare(b.kind) || a.probability - b.probability;
// The reference rounds to four decimals, so nothing below 5e-5 can be told from that rounding.
const TOLERANCE = 5e-5;

let compared = 0;
let differences = 0;
let worstGap = 0;

function noteDifference(label, message) {
  differences += 1;
  console.error(`${label}: ${message}`);
}

async function compare(label, text, file, threshold) {
  const mine = await analyzer.analyze(text, { threshold: Number(threshold) });
  const reference = pythonResult(file, threshold);
  compared += mine.squiggles.length;

  if (!Number.isFinite(mine.score) || !Number.isFinite(reference.score)) {
    noteDifference(label, `score is not a number (${mine.score} against ${reference.score})`);
  } else if (Math.abs(mine.score - reference.score) > TOLERANCE) {
    noteDifference(label, `score ${mine.score} against ${reference.score}`);
  }

  if (mine.squiggles.length !== reference.squiggles.length) {
    noteDifference(label, `${mine.squiggles.length} findings against ${reference.squiggles.length}`);
    return;
  }
  const a = mine.squiggles.slice().sort(byPosition);
  const b = reference.squiggles.slice().sort(byPosition);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index].line !== b[index].line || a[index].kind !== b[index].kind) {
      noteDifference(label, `line ${a[index].line} ${a[index].kind} against line ${b[index].line} ${b[index].kind}`);
    }
    const gap = Math.abs(a[index].probability - b[index].probability);
    if (!Number.isFinite(gap)) {
      noteDifference(label, `probability is not a number on line ${a[index].line}`);
      continue;
    }
    worstGap = Math.max(worstGap, gap);
    if (gap > TOLERANCE) noteDifference(label, `probability ${a[index].probability} against ${b[index].probability} on line ${a[index].line}`);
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

if (compared === 0) {
  // Not a difference: nothing was compared. Exit 2 keeps "differed" meaning what it says.
  console.error("parity: no finding was compared, so nothing was proven. Check the cases and the install.");
  process.exit(2);
}
console.log(`parity: ${compared} findings compared, ${differences} differences, worst probability gap ${worstGap.toExponential(1)}`);
process.exit(differences === 0 ? 0 : 1);
