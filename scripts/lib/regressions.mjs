import fs from 'node:fs';
import path from 'node:path';
import { packageDir } from './xp-cli.mjs';

/**
 * Upstream defects this skill still compensates for, with the predicate that
 * decides whether the compensation is still needed.
 *
 * WHY A TABLE AND A TEST: the 2026-12-09 reinstall found xp-gate 0.41.91 kept
 * every extension blind to .mjs (issue #732), and 0.41.108 fixed it. SKILL.md
 * still told the reader the gates cannot see this project's own sources -- which
 * would send the next maintainer to `hp-gate.mjs` for a hole that no longer
 * exists. A permanent list of compensations with a lister that answers "is it
 * really still broken" turns that staleness into a red test instead of a
 * paragraph someone has to remember to delete.
 *
 * `lister` returns true when UPSTREAM STILL HAS the defect. It takes ({ exts,
 * gatePattern }) so it can be driven by the extension list parsed out of the
 * live install and exercised by `tests/regressions.test.mjs`.
 *
 * WHAT COMPENSATES NOW: `hp-gate.mjs` was the original compensation -- a second
 * lizard runner -- and it was deleted once #732 was fixed (the same measurement
 * by the same tool is not a second opinion). Two things cover the hole instead,
 * and both are xp-gate's own answer: `scripts/full-tree.mjs` runs Gate 3 over
 * the whole tree and FAILS when it measures nothing, and the gray box in
 * `lib/gatecheck.mjs` plants a `.mjs` violation and requires Gate 3 to block it.
 * This table is the cheap, static early warning that either of them is about to
 * be needed again.
 */

/** The JavaScript extensions #732 omitted, and therefore the ones to re-check. */
export const MJS_EXTS = ['mjs', 'cjs', 'mts', 'cts'];

export const REGRESSIONS = [
  {
    id: 'xp-gate#732',
    fixedIn: '0.41.108',
    compensation: 'scripts/full-tree.mjs + lib/gatecheck.mjs (Gate 3 case)',
    what: 'Gates 3/4/9/10 cannot see .mjs/.cjs/.mts/.cts, so they SKIP them while reporting a pass',
    lister: mjsLister,
  },
];

/**
 * True when none of the JavaScript ESM extensions is in `exts`.
 *
 * Reaching `true` means the hole is open again and the two compensations above
 * are load-bearing; reaching `false` means upstream covers it. Either way the
 * answer is read from the LIVE install, never from this file's prose.
 */
function mjsLister({ exts, gatePattern }) {
  return !exts.some((ext) => gatePattern.test(`a.${ext}`));
}

/** xp-gate's Gate 3 extension list, as a RegExp, or null when it is not found. */
export function gatePatternOf(commonSource) {
  const m = String(commonSource || '').match(/const LIZARD_EXTENSIONS\s*=\s*\/(.+)\/;/);
  return m ? new RegExp(m[1]) : null;
}

/**
 * Locate `gates/common.ts` inside an npm-installed tree, relative to it.
 *
 * The package root comes from `packageDir()`, NOT from a path relative to this
 * file: the copies under `~/.config/opencode/skills`, `~/.qoder/skills` and
 * friends are one level shallower than the canonical one, so a `../../..` climb
 * lands in `~/.config/.npm-global` and the live check measures nothing while
 * still printing a green result. MEASURED on 2026-12-09: six of six copies now
 * resolve the same tree.
 */
export function gateSourcePath(pkgRoot = packageDir()) {
  return pkgRoot ? path.join(pkgRoot, 'gates', 'common.ts') : '';
}

/**
 * Read the Gate 3 extension list out of an installed xp-gate.
 *
 * Returns `{ gatePattern, source }` with `gatePattern` null when the file or the
 * constant is gone -- a renamed constant is itself news, so it is reported
 * rather than guessed around. An unreadable file is reported the same way for
 * the same reason: "I could not look" must not be spelled the same as "it is
 * fixed", because only one of those is a reason to delete the compensation.
 */
export function readGatePattern(pkgRoot, readFile = (p) => fs.readFileSync(p, 'utf8')) {
  const src = gateSourcePath(pkgRoot);
  if (!src || !fs.existsSync(src)) return { gatePattern: null, source: src };
  try {
    return { gatePattern: gatePatternOf(readFile(src)), source: src };
  } catch {
    return { gatePattern: null, source: src };
  }
}

/** Rows still worth compensating for, given the live extension list. */
export function stillBroken(table, tasks) {
  return table.filter((r) => r.lister(tasks));
}
