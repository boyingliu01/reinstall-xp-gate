import path from 'node:path';
import { HOME } from './platform.mjs';
import { stamp } from './json-file.mjs';
import { fatalMkdir } from './safe-io.mjs';

/**
 * Where xp-gate keeps its config, and where this skill keeps its runs.
 *
 * Split out of `baseline.mjs` when that module reached the project's export
 * ceiling (11/10). These two answer "where", the rest of `baseline.mjs` answers
 * "what was true before the reinstall", and the split is along that line rather
 * than along a line drawn to make a counter go down.
 */

/** `~/.config/xp-gate` -- the directory `uninstall --purge` removes. */
export function cfgDir() {
  return path.join(HOME, '.config', 'xp-gate');
}

/**
 * `~/.local/share/xp-gate/reinstall-runs` -- deliberately NOT under `.config`,
 * so a purge cannot delete the snapshots meant to survive it.
 */
export function runsRoot() {
  return path.join(HOME, '.local', 'share', 'xp-gate', 'reinstall-runs');
}

/**
 * Create this run's directory.
 *
 * Fatal on failure, deliberately: without a run directory there is nowhere to
 * put the baseline or the config snapshot, and every later "the baseline says"
 * would describe something that was never written.
 */
export function makeRunDir() {
  return fatalMkdir(path.join(runsRoot(), stamp()));
}
