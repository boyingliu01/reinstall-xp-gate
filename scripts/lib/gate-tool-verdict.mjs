import { cmpVersion } from './tools.mjs';

/**
 * The `gate tools` verdict in `verify`, as a pure function.
 *
 * WHY IT IS NOT INLINE IN `verify.mjs` (measured 2026-12-11)
 * ---------------------------------------------------------
 * It cannot be tested there: `verify.mjs` runs its checks at module load, so a
 * test that imported it ran a full verification of the machine and failed the
 * suite on that machine's real state. And it is exactly the logic that carried
 * a silent pass, so leaving it untestable was not an option.
 *
 * THE SILENT PASS IT REPLACES
 * ---------------------------
 * The report used to read `advisory` as "nothing to say", so a machine running
 * hadolint 2.15.1 while 2.16.1 was published got `PASS` -- on a row that printed
 * `2.15.1 -> 2.16.1` right above it. The row that is supposed to certify the
 * toolchain was certifying it on evidence nobody looked at.
 *
 * A gate tool's version decides which rules its gate applies, so being behind is
 * a real finding. This is NOT the same question as xp-gate the package being
 * one release behind, which stays INFO (`isFreshnessAdvisory` in verify.mjs).
 *
 * `coveredFiles` is how many files xp-gate's Gate 3 would grade here, counted
 * from the extension list in its own `gates/common.ts` (see
 * `verify.coveredGateFiles`). MEASURED 2026-12-11: the tool row said PASS while
 * Gate 3 reported `SKIP (no changed .ts/.js files)` -- this repository is ESM,
 * and xp-gate's gates filter by extension, so the complexity gate saw nothing at
 * all. A PASS that means "the tools are current and nothing else was checked"
 * has to say so.
 *
 * `undefined` (no answer asked) is treated like 0: unasked is not measured.
 *
 * Returns `[checkName, status, detail]`.
 */
export function gateToolsVerdict(rows, coveredFiles) {
  const missing = rows.filter((r) => r.status === 'missing');
  if (missing.length) return ['gate tools', 'FAIL', `缺失: ${missing.map((r) => r.name).join(', ')}`];
  const behind = rows.filter(isBehind);
  // A tool with no automatic installer (jq) is still named: its being old is a
  // fact about the machine, even though this skill will not touch it.
  if (behind.length) return ['gate tools', 'WARN', `落后: ${behind.map(behindText).join(', ')}`];
  return unknownOrPass(rows, coveredFiles);
}

/**
 * No known-newer tool: either something was never compared, everything is
 * current, or the complexity check saw no source file with this extension.
 *
 * "Could not find out" is a WARN, never a PASS -- certifying a tool on the
 * strength of a failed lookup is the same defect one step earlier.
 */
function unknownOrPass(rows, coveredFiles) {
  // 0 (or no answer at all) means the safety net measured nothing -- see
  // `coveredFiles` above. Failing closed is the point: this row must not read as
  // "verified" on evidence nobody gathered.
  if (!coveredFiles) return blindVerdict(rows);
  const unknown = rows.filter((r) => r.status === 'unverified' && !isBehind(r));
  if (unknown.length) return ['gate tools', 'WARN', `无法判定最新版: ${unknown.map(reasonText).join('; ')}`];
  return ['gate tools', 'PASS', rows.map((r) => `${r.name} ${r.version || '?'}`).join(', ')];
}

/** A row with a known newest version that is ahead of the installed one. */
function isBehind(row) {
  return Boolean(row.latest) && cmpVersion(row.version, row.latest) < 0;
}

/** `hadolint 2.15.1->2.16.1 (advisory)` -- the word tells the reader why nobody fixed it. */
function behindText(row) {
  return `${row.name} ${row.version}->${row.latest}${row.advisory ? ' (advisory)' : ''}`;
}

/** `gitleaks（GitHub 配额用尽）`. */
function reasonText(row) {
  return `${row.name}${row.latestReason ? `（${row.latestReason}）` : ''}`;
}

/**
 * Everything is current, but the complexity gate had nothing to measure.
 *
 * WARN rather than PASS: the tool versions are genuinely current, and that is
 * exactly the sentence an operator would read as "the machine is verified".
 */
function blindVerdict(rows) {
  const versions = rows.map((r) => `${r.name} ${r.version || '?'}`).join(', ');
  return ['gate tools', 'WARN', `${versions}（全为最新，但复杂度门禁 0 个源文件可量：`
    + 'xp-gate 的扩展名列表与本仓库源码没有交集，复杂度检查实际未覆盖）'];
}
