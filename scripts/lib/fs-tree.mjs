import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { tryMkdir } from './safe-io.mjs';

/**
 * Filesystem primitives: existence, tree listing, hashing, copying.
 *
 * Split out of `util.mjs` (Gate 4: 13 exports, maximum 10). The remainder of
 * that module had grown into two jobs -- walking the tree and handling small
 * JSON/formatting values -- and this is the first.
 */

const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.DS_Store', '.svn']);

function statOrNull(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

export function isFile(p) {
  return Boolean(statOrNull(p)?.isFile());
}

export function isDir(p) {
  return Boolean(statOrNull(p)?.isDirectory());
}

/** `readdir` that treats an unreadable directory as empty instead of throwing. */
function dirents(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function subdirsOf(dir) {
  return dirents(dir)
    .filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name))
    .map((e) => path.join(dir, e.name));
}

function filesIn(dir, base) {
  return dirents(dir)
    .filter((e) => e.isFile() && !SKIP_DIRS.has(e.name))
    .map((e) => path.relative(base, path.join(dir, e.name)).split(path.sep).join('/'));
}

/** Depth-first over every readable directory below `root`. */
function walkDirs(root) {
  const stack = [root];
  const seen = [];
  while (stack.length) {
    const dir = stack.pop();
    seen.push(dir);
    stack.push(...subdirsOf(dir));
  }
  return seen;
}

/**
 * Recursive relative-path listing, POSIX-separated and sorted.
 *
 * Iterative rather than recursive on purpose: the recursive version counted
 * itself as one more cyclomatic branch per level and had to be reasoned about
 * for stack depth on the deep trees this tool walks (`~/.local/share`).
 */
export function listFiles(root, base = root, out = []) {
  for (const dir of walkDirs(root)) out.push(...filesIn(dir, base));
  return out.sort();
}

export function hashTree(dir) {
  const h = crypto.createHash('sha256');
  for (const rel of listFiles(dir)) {
    h.update(rel);
    h.update('\0');
    try {
      h.update(fs.readFileSync(path.join(dir, rel)));
    } catch {
      return '';
    }
    h.update('\0');
  }
  return h.digest('hex');
}

export function sameTree(a, b) {
  if (!isDir(a) || !isDir(b)) return false;
  const fa = listFiles(a);
  const fb = listFiles(b);
  if (fa.length !== fb.length) return false;
  if (fa.some((f, i) => f !== fb[i])) return false;
  return hashTree(a) === hashTree(b);
}

export function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

/**
 * The noise directories, as an fs.cpSync filter.
 *
 * `SKIP_DIRS` above only prunes SUBS -DIRECTORIES during a walk, so a walk of a
 * working copy never descends into `.git`. `fs.cpSync` has no such rule: it
 * copies whatever is at the source root, so installing from a checkout carried
 * that checkout's `.git` (and `.xp-gate/`, the gate run directory, and the
 * quality history) into every agent's skills directory.
 *
 * MEASURED 2026-12-09: seven copies of this skill on one machine, each a full
 * git checkout frozen on the same commit with the same uncommitted edits --
 * which is exactly how the 2.0.3/2.0.4 work was written and then lost. An
 * installation is a product; a repository is not part of it.
 *
 * `.xp-gate` and the quality history are regenerated per commit by the gates in
 * whatever repository they run in, so a copy of them in an agent's skills
 * directory describes a commit that directory is not at.
 */
const NOISE_AT_ANY_DEPTH = new Set(['node_modules', '.git', '__pycache__', '.svn', '.xp-gate', '.quality-history.jsonl']);

/** True when `p` is a noise directory/file anywhere in a tree. */
export function isNoiseEntry(p) {
  return NOISE_AT_ANY_DEPTH.has(path.basename(p));
}

export function copyTree(src, dest) {
  rmrf(dest);
  // The parent must exist before the copy; failing here must name the path
  // rather than surface as a bare ENOENT from deep inside `fs.cpSync`.
  const parent = tryMkdir(path.dirname(dest));
  if (!parent.ok) throw new Error(`无法创建 ${path.dirname(dest)}（${parent.error}），复制自 ${src}`);
  fs.cpSync(src, dest, {
    recursive: true,
    force: true,
    filter: (from) => path.resolve(from) === path.resolve(src) || !isNoiseEntry(from),
  });
}
