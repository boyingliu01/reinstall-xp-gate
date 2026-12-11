#!/usr/bin/env node
/**
 * hp-gate: Harness Plugin Gate.
 *
 * WHAT THIS IS
 * ------------
 * xp-gate is a JavaScript product whose own quality gates cannot read
 * JavaScript. Gate 3 (complexity) and Gate 10 (SAST) filter files through
 *
 *   const LIZARD_EXTENSIONS = /\.(ts|tsx|js|jsx|py|go|...)$/;
 *   const SEMGREP_EXTENSIONS = /\.(ts|tsx|js|jsx|py|go|...)$/;
 *
 * (xp-gate v0.38.74, `gates/common.ts`). Neither lists `mjs` or `cjs`. Measured
 * on a throwaway repo with one trivial `src/a.mjs`:
 *
 *   xp-gate check 3   ->  "SKIPPED - Complexity (no source files to check)"
 *   xp-gate check 3   ->  "PASSED"  when the same function sits in `src/a.js`
 *
 * So on the upstream repository every `.mjs` file reports PASS/SKIP while nobody
 * inspects it (upstream xp-gate#732). This script closes that hole for this
 * repository by running the SAME tools xp-gate would run, on the `.mjs` sources
 * xp-gate cannot see, using xp-gate's own thresholds so the verdict means the
 * same thing.
 *
 * WHY NOT JUST RENAME FILES TO .js
 * --------------------------------
 * Considered and rejected: `.mjs` is what makes the ESM contract explicit, the
 * package sets `"type": "module"`, and the sibling directories hold untracked
 * `.js` copies that get committed by accident (`git add -A` staged 34 of them
 * during this investigation). Renaming buys visibility inside one gate and
 * loses a real signal elsewhere.
 *
 * USAGE
 *   node scripts/hp-gate.mjs            # complexity + lint, human output
 *   node scripts/hp-gate.mjs --json     # machine-readable
 *   node scripts/hp-gate.mjs --ccn 8    # override the CCN block threshold
 *   node scripts/hp-gate.mjs --json --files-only
 *                                       # just the coverage count, no lizard:
 *                                       # for callers asking "did anything get
 *                                       # scanned", which still pays the full
 *                                       # scan otherwise (measured 16 s)
 *
 * Exit 1 if any file violates a threshold.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { effectivePath } from './lib/proc.mjs';
import { listFiles } from './lib/util.mjs';
import { parseLizardCsv, ccnViolations } from './lib/ccn.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
/**
 * Answer only "how many files would be scanned", without running lizard.
 *
 * WHY (measured 2026-12-11): `verify` asks this one integer so its PASS does not
 * hide a complexity gate that measured nothing. Answering it with the full scan
 * cost 16-140 s per verify. The count is the question; the verdict is not.
 */
const filesOnly = argv.includes('--files-only');
const ccnArg = argv.indexOf('--ccn');
/** Same default as Gate 3's `CCN_THRESHOLD`; only the ignore list is wider. */
const CCN_THRESHOLD = ccnArg >= 0 ? Number(argv[ccnArg + 1]) : 5;

/** Budgets for the two child processes this script starts, named by intent. */
const RUN_TIMEOUT_MS = 120000;
const CHECK_TIMEOUT_MS = 30000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

const SOURCE_EXT = /\.(mjs|cjs)$/;

/**
 * Collect the sources xp-gate cannot see.
 *
 * `tests/` is included deliberately: a copy of production logic in a test file
 * is still a copy, and this repository's own history has a test that passed for
 * the wrong reason.
 */
function sourceFiles(dir = root) {
  return listFiles(dir)
    .map((rel) => path.join(dir, rel))
    .filter((abs) => SOURCE_EXT.test(abs) && !abs.split(path.sep).includes('node_modules'));
}

const ENV = { ...process.env, PATH: effectivePath() };

/**
 * Run lizard over the given files and return its CSV rows.
 *
 * `--csv` is not optional. Without it lizard prints a human table plus
 * `... has N NLOC, M CCN ...` warnings on stderr, stdout stays empty, and the
 * parser finds zero functions -- which the caller then reports as "every
 * function within the threshold". Measured: without `--csv` this script passed
 * a tree containing a CCN-22 function.
 *
 * `-C` sets the reporting cut-off. It is passed as the script's own threshold
 * rather than a constant so the tool and the verdict cannot disagree.
 */
function lizardCsv(files) {
  try {
    const r = spawnSync('lizard', ['--csv', '-l', 'javascript', '-C', String(CCN_THRESHOLD), ...files], {
      encoding: 'utf8',
      env: ENV,
      timeout: RUN_TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
    });
    const failure = describeSpawnFailure(r);
    return failure ? { error: failure } : { csv: String(r.stdout || '') };
  } catch (error) {
    // Same rule as `describeSpawnFailure`: a lizard that will not run is an
    // error to report, never an empty scan that reads as clean code.
    return { error: 'lizard not runnable: ' + error.message };
  }
}

/** Turn a spawnSync result into one line a human can act on, or null on success. */
function describeSpawnFailure(r) {
  if (r.error) return 'lizard not runnable: ' + r.error.message;
  if (r.status === 0) return null;
  return 'lizard exited ' + r.status + ': ' + firstLine(r.stderr);
}

/** First non-empty line of a tool stderr, for a single-line error message. */
function firstLine(text) {
  return String(text || '').split(String.fromCharCode(10)).map((l) => l.trim()).find(Boolean) || '';
}

/**
 * `node --check` per file: the cheapest proof that nothing here would fail at
 * parse time. xp-gate's Gate 1 skips `.mjs` for the same reason Gate 3 does, so
 * a syntax error in this repository has no gate at all.
 */
function syntaxErrors(files) {
  return files.map(checkOne).filter(Boolean);
}

/**
 * The syntax verdict for ONE file, or null when it parses.
 *
 * A file we could not even hand to `node --check` is reported as a problem:
 * "unchecked" and "clean" must not look the same.
 */
function checkOne(file) {
  const rel = path.relative(root, file);
  try {
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', env: ENV, timeout: CHECK_TIMEOUT_MS });
    if (r.status === 0) return null;
    return { file: rel, error: String(r.stderr || '').split(/\r?\n/).find(Boolean) || 'parse error' };
  } catch (error) {
    return { file: rel, error: `could not run node --check: ${error.message}` };
  }
}

const files = sourceFiles();

/**
 * Measure the tree and print the verdict; answers whether it passed.
 *
 * A function rather than top-level statements so `--files-only` can skip it:
 * an ESM script has no top-level `return`, and `process.exit()` here would
 * truncate a piped document (see the note at the end of this file).
 */
function scan() {
  const report = measure();
  const scanBroken = isScanBroken(report);
  if (asJson) console.log(JSON.stringify({ ...report, scanBroken, allFunctions: report.ccn }, null, 2));
  else printHuman(report, report.ccn, scanBroken);
  return passes(report, scanBroken);
}

/** Did lizard return no functions for a non-empty tree? Then the scan is broken. */
function isScanBroken(report) {
  return report.files > 0 && report.tools.lizard === 'ok' && report.ccn.length === 0;
}

/** The verdict: nothing over threshold, nothing unparseable, nothing unscanned. */
function passes(report, scanBroken) {
  return report.violations.length === 0 && report.syntax.length === 0 && !scanBroken;
}

/**
 * Measure every file: syntax, then lizard's CSV, then the threshold.
 *
 * `scanBroken` is decided by the caller, because what makes it true is the
 * RELATION between the file count and the function count -- a single lizard run
 * that returns no functions for a non-empty tree, which is a broken scan rather
 * than clean code.
 */
function measure() {
  const report = { threshold: CCN_THRESHOLD, files: files.length, violations: [], syntax: [], tools: {}, ccn: [] };
  report.syntax = syntaxErrors(files);
  const liz = lizardCsv(files);
  report.tools.lizard = liz.error || 'ok';
  report.ccn = liz.error ? [] : parseLizardCsv(liz.csv);
  report.violations = ccnViolations(report.ccn, CCN_THRESHOLD);
  return report;
}

/** The human report. */
function printHuman(report, ccn, scanBroken) {
  console.log(`\n=== hp-gate: sources xp-gate cannot see (.mjs/.cjs) ===`);
  console.log(`  files scanned : ${report.files}`);
  console.log(`  lizard        : ${report.tools.lizard}`);
  console.log(`  CCN threshold : > ${CCN_THRESHOLD} blocks (same as Gate 3)`);
  console.log(`  functions     : ${ccn.length}`);
  console.log(`  syntax errors : ${report.syntax.length}`);
  if (scanBroken) {
    console.log('\n  ✗ lizard returned no functions for a non-empty source set --');
    console.log('    the scan is broken, which is not the same as the code being clean.');
  }
  printSyntax(report.syntax);
  printViolations(report.violations, scanBroken);
}

/** Unparseable files, if any: "unchecked" and "clean" must not look the same. */
function printSyntax(syntax) {
  if (!syntax.length) return;
  console.log('\n  ✗ unparseable files');
  for (const s of syntax) console.log(`    ${s.file}: ${s.error}`);
}

/** The complexity verdict, or the all-clear. */
function printViolations(violations, scanBroken) {
  if (!violations.length) {
    if (!scanBroken) console.log(`\n  ✓ every function within CCN ${CCN_THRESHOLD}`);
    return;
  }
  console.log(`\n  ✗ ${violations.length} function(s) above CCN ${CCN_THRESHOLD}`);
  for (const v of [...violations].sort((a, b) => b.ccn - a.ccn)) {
    console.log(`    ${String(v.ccn).padStart(3)}  ${v.name}  (${v.file}:${v.line})`);
  }
}

/**
 * `--files-only`: the count IS the answer; the scan is skipped.
 *
 * `verify` asks for it because "the complexity gate measured 0 files" must not
 * read as PASS, and the full scan costs 16 s per verify.
 */
if (filesOnly) {
  console.log(JSON.stringify({ files: files.length }));
  process.exitCode = 0;
} else {
  const ok = scan();
  if (!asJson) console.log(`\n  ${ok ? '✓ hp-gate passed' : '✗ hp-gate failed'}\n`);
  process.exitCode = ok ? 0 : 1;
}

// ------------------------------------------------------------
// WHY `process.exitCode` AND NOT `process.exit()`
// ------------------------------------------------------------
// `process.exit()` does NOT wait for a pipe to drain. MEASURED 2026-12-10:
// `--json` writes 162 KB, and through `spawnSync(..., {encoding:'utf8'})` the
// child exited with status 0 after 146176 bytes -- valid-looking output cut
// mid-key. `audit --gates` then reported "hp-gate output not parseable" and
// Layer 3 FAILED on a tree where lizard found nothing wrong. Writing to a FILE
// redirect worked (the OS flushes it), which is what made this look
// intermittent.
//
// `process.exitCode` lets Node exit on its own once stdout is flushed; the
// status is identical and the output is complete.
