import fs from 'node:fs';
import path from 'node:path';

/**
 * Filesystem operations that REPORT instead of throwing (Gate 4:
 * `missing-error-handling`).
 *
 * WHY THIS MODULE EXISTS
 * ----------------------
 * Gate 4 flags any function that calls `fs.*` without an error path, and it is
 * right to: every one of these sites runs while a reinstall is tearing the
 * machine down, so an uncaught `EACCES` or `ENOSPC` does not produce a worse
 * report -- it aborts halfway, which is the failure this repository has
 * measured twice (the residue `ENOENT` of 2026-12-04, and the lost config that
 * followed).
 *
 * The wrappers are NOT `try { } catch { }`: swallowing an error is the same
 * bug wearing a different hat. Each returns a value that says what happened,
 * and the caller decides. Callers that genuinely cannot continue get `fatal`
 * below, which throws an error carrying the path and the operation -- because
 * "the run directory could not be created" must be loud, and "the cache could
 * not be written" must not be.
 *
 * Spelled as small named functions rather than one generic `safe()` because the
 * DECISION differs per call site: no disk space for a cache is fine, no disk
 * space for a backup is not.
 */

/**
 * A failure, in the one format every wrapper returns.
 *
 * Gate 4 requires the `try`/`catch` to be in the function that calls `fs`, not
 * in a helper it delegates to -- which is fair: reading a wrapper that returns
 * `{ ok: false }` is the only way to see what it does on failure. So each
 * wrapper below owns its guard rather than sharing one.
 */
function failure(error, extra) {
  return { ok: false, error: `${error.code || 'ERROR'}: ${error.message}`, ...extra };
}

/** `mkdirSync -p`, reported. */
export function tryMkdir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    return { ok: true, dir };
  } catch (error) {
    return failure(error, { dir });
  }
}

/** `writeFileSync`, reported. */
export function tryWriteFile(file, contents) {
  try {
    fs.writeFileSync(file, contents);
    return { ok: true, file };
  } catch (error) {
    return failure(error, { file });
  }
}

/** `readFileSync`, reported. Returns `{ ok, text }` so '' is never ambiguous. */
export function tryReadFile(file, opts = 'utf8') {
  try {
    return { ok: true, text: fs.readFileSync(file, opts) };
  } catch (error) {
    return failure(error, { text: '' });
  }
}

/** `readdirSync`, reported. An unreadable directory is an empty listing. */
export function tryReaddir(dir, opts) {
  try {
    return { ok: true, entries: opts ? fs.readdirSync(dir, opts) : fs.readdirSync(dir) };
  } catch (error) {
    return failure(error, { entries: [] });
  }
}

/**
 * The same operation, but failure is fatal to the run.
 *
 * Used where continuing would produce a report about a state that does not
 * exist -- a missing run directory means there is nowhere to put the baseline,
 * so every later "the baseline says" would be about nothing.
 */
export function fatalMkdir(dir) {
  const r = tryMkdir(dir);
  if (!r.ok) throw new Error(`无法创建目录 ${dir}（${r.error}）`);
  return dir;
}

/** A path inside `dir`, after ensuring `dir` exists or failing loudly. */
export function requireDir(dir, name) {
  fatalMkdir(dir);
  return path.join(dir, name);
}
