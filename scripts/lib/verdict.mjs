/**
 * Interpret xp-gate gate output as a single verdict.
 *
 * WHY THIS IS ITS OWN MODULE
 * --------------------------
 * `verdictOf` is the only thing between a gate's raw text and the audit's
 * conclusion, so it has two failure modes that both look like a healthy report:
 * reading a clean run as broken (the audit cries wolf and stops being read), and
 * reading a broken run as clean (the audit certifies a dead gate). It lives
 * alone so `tests/verdict.test.mjs` can pin every marker without loading the
 * module that spawns git and xp-gate.
 *
 * `detected` is deliberately not `blocked`: the gates are not uniform about
 * severity. Gate 8 exits 1 on a secret, while Gate 2 reports "Found N clones"
 * and still exits 0. Collapsing them would either call Gate 2 broken or call a
 * non-blocking gate a blocker, and a case says which one it expects.
 */

/** @returns {'blocked'|'detected'|'passed'|'skipped'|'unknown'} */
export function verdictOf(output) {
  const text = String(output || '');
  // Every verdict marker must be a standalone token, not a substring: a path
  // like ./failed-tests.js, or an identifier in a code excerpt, would otherwise
  // read as a verdict. MEASURED 2026-12-17: Gate 3 embeds its whole lizard CSV
  // in the messages when it blocks, and this repository's own `reinstall.mjs`
  // defines `skippedLine` -- so a run that BLOCKED on a CCN-20 function was
  // reported as `skipped` ("nothing was measured") instead of as the violation
  // it was. Both fail closed, but one of them hides a real finding behind a
  // claim that nobody looked. `FAILED` already had its boundaries; the other
  // three did not, and `PASSED` was the fail-open one.
  if (/⏭️|\bSKIPPED\b/i.test(text)) return 'skipped';
  if (/❌|\bBLOCKED\b|\bFAILED\b/.test(text)) return 'blocked';
  return passedOrDetected(text);
}

/**
 * The non-failure verdicts, in the order they must be tried.
 *
 * "Found 0 clones." is a clean pass, but Gate 2 prints no ✅ marker at all, so a
 * marker-only parser reports 'unknown' for a perfectly good run -- and a case
 * that "cannot be read" is indistinguishable from one that broke.
 */
function passedOrDetected(text) {
  if (/Found 0 clones/i.test(text)) return 'passed';
  // "Found 1 clones." / "Clone found" -- the gate saw duplication but does not
  // fail the build for it (measured: exit 0 with and without clones).
  if (/Found \d+ clones?\.|Clone found/i.test(text)) return 'detected';
  if (/✅|\bPASSED\b/i.test(text)) return 'passed';
  return 'unknown';
}
