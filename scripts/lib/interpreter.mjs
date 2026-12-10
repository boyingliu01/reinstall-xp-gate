import fs from 'node:fs';
import path from 'node:path';
import { which, run } from './proc.mjs';
import { semverOf } from './version.mjs';

/**
 * Which interpreter actually runs a tool, and what it reports (issue #7).
 *
 * WHY THIS IS ITS OWN MODULE
 * --------------------------
 * `probes.mjs` had reached 19 exports against Gate 4's ceiling of 10, and the
 * split is along a real seam rather than a counter: everything else in
 * `probes.mjs` asks a REGISTRY what the newest version is, while these ask the
 * LOCAL FILESYSTEM which build a gate will execute. They fail differently too:
 * a registry that cannot be reached means "unverified", an interpreter that
 * cannot be read means "fall back to the banner".
 *
/** A metadata read is local and must be fast; a slow one means "not usable". */
const METADATA_TIMEOUT_MS = 10000;

/**
 * The interpreter a console script actually runs under, from its shebang.
 *
 * WHY THIS EXISTS (measured 2026-12-09)
 * -------------------------------------
 * `pythonBin()` answers "which python is first on PATH", which is NOT the same
 * question as "which interpreter runs the `lizard` the gate invokes":
 *
 *   lizard   shebang /usr/bin/python3 (3.10)  PATH runs 1.25.1   python -m pip says 1.26.1
 *   semgrep  shebang /usr/bin/python3 (3.10)  PATH runs 1.183.0  python -m pip says 1.188.0
 *   checkov  shebang ~/.npm-global/bin/python (3.14)             both say 3.4.14
 *
 * So two of three pip tools were reported at a version the gate never executes,
 * and `upgradeTool` (which used `pythonBin()`) upgraded the interpreter the gate
 * does not use -- reporting success while the gate stayed on the old build.
 * That is the probe-false-positive family this project exists to catch.
 *
 * Returns '' when the file is not a script or has no usable shebang, so the
 * caller can fall back to `pythonBin()` rather than guessing.
 *
 * `#!/usr/bin/env python3` is resolved through the same `which` the rest of the
 * file uses, because env is a PATH lookup with exactly the same ambiguity.
 */
export function shebangBin(scriptPath, seams = {}) {
  // Defaults are destructured inside, not in the signature: lizard counts a
  // destructuring default as a branch, which put this function at CCN 6 against
  // this project's ceiling of 5. The decision itself measures 3.
  const readFile = seams.readFile || readHead;
  const whichImpl = seams.whichImpl || which;
  try {
    return resolveShebang(shebangWords(readFile(scriptPath)), whichImpl);
  } catch {
    // The default reader already swallows ENOENT; an INJECTED one may not, and a
    // shebang that cannot be read means "use the caller's fallback", not "abort".
    return '';
  }
}

/**
 * The installed version of `pkg` as seen by `interpreter`, via importlib.
 *
 * Not `pip show`: importlib.metadata is the same answer without starting pip,
 * and a cold pip run was measured at 0.6 s against 0.08 s here. The timeout is
 * deliberately short -- this is a metadata read, and a slow one means the
 * interpreter is not usable anyway; the caller falls back to the banner.
 */
export function metadataVersion(pkg, interpreter, spawn = run) {
  if (!interpreter) return '';
  const script = `import importlib.metadata as m;print(m.version(${JSON.stringify(pkg)}))`;
  try {
    const r = spawn(interpreter, ['-c', script], { timeout: METADATA_TIMEOUT_MS });
    return r.status === 0 ? lastWord(semverOf(r.stdout)) : '';
  } catch {
    return '';
  }
}

/**
 * Where an installed pip tool actually lives, and which interpreter runs it.
 *
 * Returns `{ path, interpreter, version }`:
 *   - `path`        what `which` resolved (the file the gate executes)
 *   - `interpreter` its shebang interpreter, or the `pythonBin()` fallback
 *   - `version`     metadata as read by THAT interpreter, or '' when unknown
 *
 * A tool with no shebang (a compiled binary on PATH) keeps the fallback
 * interpreter: there is nothing better to ask, and the caller only uses this
 * for pip-managed tools.
 */
export function pipToolRuntime(name, deps = {}) {
  const d = { ...PIP_RUNTIME_DEPS, ...deps };
  const resolved = d.which(name);
  if (!resolved) return { path: '', interpreter: '', version: '' };
  const interpreter = d.shebangBin(resolved) || d.pythonBin();
  if (!interpreter) return { path: resolved, interpreter: '', version: '' };
  return { path: resolved, interpreter, version: d.metadataVersion(name, interpreter) };
}

/** The lookups `pipToolRuntime` can reach, as data (CCN budget). */
const PIP_RUNTIME_DEPS = { which, shebangBin, pythonBin, metadataVersion };

/** The words of a shebang line, or [] when the file does not start with one. */
function shebangWords(text) {
  const first = String(text || '').split('\n')[0];
  return first.startsWith('#!') ? first.slice(2).trim().split(/\s+/).filter(Boolean) : [];
}

/**
 * The program a parsed shebang names.
 *
 * An absolute path is the answer. `env` defers to PATH with exactly the same
 * ambiguity as every other lookup here, so it is resolved through `which`
 * rather than guessed.
 */
function resolveShebang([exe, ...args], whichImpl) {
  if (!exe) return '';
  return path.basename(exe) === 'env' ? envProgram(args, whichImpl) : exe;
}

/** `env`'s program argument resolved through PATH, or '' when there is none. */
function envProgram(args, whichImpl) {
  const wanted = args.find((a) => !a.startsWith('-'));
  return wanted ? whichImpl(wanted) : '';
}

/** The first line of a file, or '' when it cannot be read. */
function readHead(file) {
  try {
    // Only the shebang matters; reading 4 KiB avoids pulling a 50 MB binary.
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(256);
      fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** The last whitespace-separated word, which is where these tools put a version. */
function lastWord(text) {
  return String(text || '').trim().split(/\s+/).pop() || '';
}

export function pythonBin(whichImpl = which) {
  return whichImpl('python') || whichImpl('python3') || whichImpl('py');
}
