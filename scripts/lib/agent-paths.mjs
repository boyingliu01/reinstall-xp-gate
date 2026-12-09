import path from 'node:path';
import { HOME } from './proc.mjs';
import { isDir } from './util.mjs';

/**
 * Turning a skills directory into a human label, and back into the agent's home.
 *
 * Split out of `agents.mjs` (Gate 4: 11 exports, maximum 10). These are pure
 * path questions -- no probing, no spawning, nothing that needs the liveness
 * machinery -- so they can be reasoned about on their own.
 */

/**
 * Agent labels for every config directory this skill knows about.
 *
 * These are DIRECTORY names, so they are matched case-insensitively against a
 * path relative to HOME. Adding an agent here is what makes it report as
 * "Trae CN" instead of "trae cn".
 */
const KNOWN_LABELS = {
  '.agents': 'Generic agents',
  '.claude': 'Claude Code',
  '.cline': 'Cline',
  '.codebuddy': 'CodeBuddy',
  '.codex': 'Codex',
  '.config/opencode': 'OpenCode',
  '.dsh': 'DSH',
  '.dws': 'DWS',
  '.pi/agent': 'Pi',
  '.qoder': 'Qoder',
  '.qoder-cn': 'Qoder CN',
  '.trae': 'Trae',
  '.trae-cn': 'Trae CN',
  '.trae-aicc': 'Trae AICC',
  '.workbuddy': 'WorkBuddy',
  doubaowork: 'Doubao Work',
};

/** xp-gate 的 installer 本身认识的平台；其余 agent 由本脚本直接复制。 */
export const OFFICIAL_ROOTS = new Set([
  '.qoder/skills',
  '.claude/skills',
  '.config/opencode/skills',
  '.dsh/skills',
]);

/**
 * The skill roots that receive an INSTALLED COPY -- the "N" of the 1+N model.
 *
 * WHY THIS EXISTS (measured 2026-12-09)
 * -------------------------------------
 * `discoverSkillRoots` reports every `<agent>/skills` directory under HOME, which is
 * the right answer to "what exists". It is the wrong answer to "where should an
 * installation write", and the difference cost seven copies of this skill on one
 * machine: four real agents plus `.trae` (a real agent, but not in
 * OFFICIAL_ROOTS), plus `~/xp-gate/skills` (the upstream source repo), plus
 * `~/.local/share/xp-gate/skills` (the canonical copy). Every one of them was a
 * full git checkout stuck at the same commit with the same 24 uncommitted edits,
 * because `install` kept copying the source -- including its `.git` -- into each.
 *
 * So installation is restricted to a NAMED list. Discovery still reports
 * everything; only these are written to. Adding an agent is a deliberate act
 * (one row), not something a directory mtime can trigger by accident.
 *
 * Trae is on this list because it is genuinely installed and loads skills: its
 * CLI (`traecli`) runs and its binary carries a skills extension with its own
 * `~/.trae/skills/.system/`. Claude Code stays on the list even though it has
 * no CLI here: `~/.claude` is used by other tooling, and a user who reinstalls
 * the CLI should find its copy already current.
 */
export const INSTALL_ROOTS = new Set([
  '.dsh/skills',
  '.config/opencode/skills',
  '.qoder/skills',
  '.trae/skills',
  '.claude/skills',
]);

/**
 * Should an installation put a copy of the skill into this root?
 *
 * Two independent questions, both answered here so no caller has to remember
 * the pair: the root must be a NAMED install target, and the agent behind it
 * must actually exist (`live`). A named root for an uninstalled agent is left
 * alone rather than re-created on every run.
 */
export function isInstallTarget(root) {
  return Boolean(root?.live) && INSTALL_ROOTS.has(relToHome(root.dir));
}


/** Path relative to HOME with forward slashes, which is what the tables use. */
export function relToHome(abs) {
  return path.relative(HOME, abs).split(path.sep).join('/');
}

export function labelFor(skillRoot) {
  const base = relToHome(skillRoot).replace(/\/skills$/, '');
  return KNOWN_LABELS[base.toLowerCase()] || base.replace(/^\./, '').replace(/[/-]+/g, ' ');
}

export function isOfficialSkillRoot(skillRoot) {
  return OFFICIAL_ROOTS.has(relToHome(skillRoot));
}

export function agentHomeFor(skillRoot) {
  const parts = path.relative(HOME, skillRoot).split(path.sep);
  return parts[0] === '.config' && parts.length > 2
    ? path.join(HOME, parts[0], parts[1])
    : path.join(HOME, parts[0]);
}
