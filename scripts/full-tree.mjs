#!/usr/bin/env node
/**
 * Whole-tree complexity, asked of xp-gate rather than re-implemented here.
 *
 * Usage:
 *   node scripts/full-tree.mjs            # Gate 3 over the whole tree; exit 1 if it did not measure
 *   node scripts/full-tree.mjs --json     # machine-readable verdict
 *
 * This is what `npm run full-tree` runs, and what the `lib` tier of
 * `scripts/check.mjs` calls in place of the deleted `hp-gate.mjs`. The judgement
 * lives in `lib/gate3-full-tree.mjs` so it can be tested without spawning the CLI and
 * so `audit`'s third layer asks the identical question; this file only prints the
 * report and sets an exit code.
 *
 * Exit 1 when Gate 3 did not measure the tree, or measured it and found a
 * violation. "Nothing to measure" and "measured, nothing wrong" must not share
 * an exit code -- that is the whole reason this script exists.
 */
import { wholeTreeReport } from './lib/gate3-full-tree.mjs';

const asJson = process.argv.includes('--json');
const report = wholeTreeReport();

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log('\n=== 全树复杂度（xp-gate Gate 3, GATE_SCOPE=all）===');
  console.log(report.section ? report.section.trimEnd() : '  （报告里没有 Gate 3 的输出）');
  console.log(`\n  ${report.ok ? '✓' : '✗'} ${report.detail}\n`);
}

// `process.exitCode`, not `process.exit()`: a piped reader must receive the
// whole JSON document (see tests/exit-truncation.test.mjs).
process.exitCode = report.ok ? 0 : 1;
