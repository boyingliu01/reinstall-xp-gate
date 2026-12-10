import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isFile, stripNul } from './util.mjs';
import { spawnFailed } from './spawn-result.mjs';
import {
  comspecOf,
  isWindowsShim,
  WIN_WHERE,
  WIN_REG,
  parseWhichOutput,
  parseRegPathLine,
  expandRegistryPath,
} from './platform.mjs';

/**
 * Starting child processes, and asking them what they are.
 *
 * Split out of `proc.mjs` (Gate 4: 20 exports, maximum 10). Nothing here knows
 * about xp-gate or npm layout; it is the layer that runs a program and reads
 * its output, which is what the `run` family and the version probing need.
 */

/**
 * Budgets for the three kinds of child process this module starts.
 *
 * Named by INTENT, deliberately not by duration. A count of the literals used to
 * show 30s four times, but those four were unrelated decisions -- a node syntax
 * check and `npm root -g` happen to need the same number today while having
 * nothing to do with each other. Grouping them under one `TIMEOUT_30S` would
 * couple two changes that should stay independent.
 */
/** which / where / registry queries: a slow one means the tool is unusable. */
export const PROBE_TIMEOUT_MS = 10000;

/**
 * xp-gate mutations that rewrite the global install: uninstall --purge,
 * `npm uninstall -g`, `update-hooks`, `doctor`. They shell out to the same CLI
 * and are all slow for the same reason, so they share one budget.
 */
export const XP_GATE_SLOW_OP_TIMEOUT_MS = 300000;

let cachedPath = null;

/** Registry keys holding PATH, in append order. */
const REGISTRY_PATH_KEYS = [
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Environment',
];

/**
 * Windows GUI 进程和 Git Bash 的 PATH 经常是陈旧的；工具已安装但看不见。
 * 合并注册表 Machine/User PATH，探测工具时用这份。
 *
 * 从 Git Bash 启动时 node 往往不在 Windows PATH 上；npm 生成的 .cmd shim
 * 内部用 `node` 兜底，缺了它就会报 "'node' is not recognized"。所以 node 所在
 * 目录必须排在第一位。
 */
/**
 * The node directory leads ONLY where that is the fix it was written for.
 *
 * Prepending it unconditionally looks necessary on Windows (npm .cmd shims call
 * bare `node`), but it silently reorders resolution everywhere: on Linux
 * `process.execPath` is `/usr/bin/node`, so `/usr/bin` jumped to the front of
 * `PATH`. Measured: a tool installed in an earlier `PATH` entry (jq 1.8.2 in
 * `~/.local/bin`) kept resolving to the stale `/usr/bin/jq` (1.6), so the tool
 * report said "outdated" while the shell said current -- and `upgradeTool`
 * would have re-run a no-op upgrade forever. The `which`-based probe reported
 * the same wrong binary, so this was not a display bug.
 *
 * On POSIX `sh` already resolves bare names from `PATH`, and node is reachable
 * by construction, so the leading entry is pure harm there.
 */
function pathPrefixes() {
  if (process.platform !== 'win32') return [];
  return [path.dirname(process.execPath)];
}

export function effectivePath() {
  if (cachedPath) return cachedPath;
  const parts = [...pathPrefixes(), ...(process.env.PATH || '').split(path.delimiter)];
  if (process.platform === 'win32') {
    for (const key of REGISTRY_PATH_KEYS) parts.push(...expandRegistryPath(readRegPath(key)));
  }
  cachedPath = [...new Set(parts.filter(Boolean))].join(path.delimiter);
  return cachedPath;
}

export function envWithPath() {
  return { ...process.env, PATH: effectivePath() };
}

/**
 * Shared spawn options. `run` and `runNpm` used to inline the same nine-field
 * object, so adding a field (or fixing maxBuffer) had to be done twice and one
 * copy was always the copy that got forgotten.
 */
function spawnOpts(opts, defaultTimeout) {
  return {
    cwd: opts.cwd,
    timeout: opts.timeout ?? defaultTimeout,
    stdio: opts.stdio,
    encoding: opts.stdio ? undefined : 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: opts.env ?? envWithPath(),
  };
}

/**
 * Spawn, and turn a spawn failure into a result the callers already understand.
 *
 * `spawnSync` does not throw for a missing binary or a failed exec: it reports
 * `{ error, status: null }`, and every caller here branches on `status`. The
 * `catch` is not decoration -- `spawnSync` DOES throw for a malformed options
 * object (a bad `env`, a non-string timeout), and that must not take the whole
 * reinstall down with a stack trace instead of a named failure.
 *
 * The normalised result keeps `status: null` on failure so `?? 1` and
 * `status === 0` checks downstream keep their meaning.
 */
export function run(cmd, args, opts = {}) {
  try {
    return spawnSync(cmd, args, spawnOpts(opts, 120000));
  } catch (error) {
    return spawnFailed(cmd, error);
  }
}


/**
 * Windows 上直接 spawn .cmd/.bat 会 EINVAL；经 Git Bash 的 shell 执行 .cmd 又因
 * 反斜杠转义失败（现象：工具明明在，probe 拿不到任何输出）。固定走 cmd.exe。
 */
export function probe(cmdPath, args, opts = {}) {
  if (!isWindowsShim(cmdPath)) return run(cmdPath, args, opts);
  return viaComspec(cmdPath, args, opts);
}

/** Run a `.cmd` shim through cmd.exe, reporting a spawn failure as a result. */
function viaComspec(cmdPath, args, opts) {
  const env = opts.env ?? envWithPath();
  const line = `"${cmdPath}" ${args.map((a) => `"${a}"`).join(' ')}`;
  try {
    return spawnSync(comspecOf(env), ['/d', '/s', '/c', `"${line}"`], {
      windowsVerbatimArguments: true,
      timeout: opts.timeout ?? PROBE_TIMEOUT_MS,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
  } catch (error) {
    return spawnFailed(cmdPath, error);
  }
}

export function which(tool) {
  if (process.platform === 'win32') {
    const r = run(WIN_WHERE, [tool], { timeout: PROBE_TIMEOUT_MS });
    if (r.status !== 0) return '';
    return parseWhichOutput(r.stdout);
  }
  const r = run('which', [tool], { timeout: PROBE_TIMEOUT_MS });
  return r.status === 0 ? String(r.stdout).trim() : '';
}

/** The only version flag that is safe to try on an unknown tool. */
const VERSION_FLAG = '--version';

/**
 * First non-empty line a tool prints for `--version`, or '' when it prints none.
 *
 * WHY ONLY ONE FLAG (measured 2026-12-09, idle machine, load 0.3)
 * --------------------------------------------------------------
 * This used to try `--version`, `-v`, `-V` and `version` in turn until one
 * produced output. Measured per flag:
 *
 *   semgrep --version   1148 ms  -> EMPTY, so the loop continued
 *   semgrep -v          4664 ms  -> "running 1074 rules from 1 config"  (a scan!)
 *   semgrep -V           221 ms  -> "Usage: semgrep scan ..."
 *   semgrep version     4413 ms  -> "[ERROR] Invalid scanning root: version"
 *
 * Two of those four are not version probes at all: `-v` runs a rule scan and a
 * bare `version` is taken as a scan TARGET. A probe that starts an analysis to
 * ask "which version are you" is both slow and wrong, and the cost lands on
 * every reinstall. checkov measured 5710 ms through this loop against 2220 ms
 * for one `--version`.
 *
 * `--version` is the only form that is conventional AND non-destructive for a
 * tool we know nothing about. A tool that does not answer it falls back to its
 * package metadata (see `pipProbe`), which is cheaper and, for a pip install,
 * describes the interpreter that would actually run it.
 */
function versionLine(resolved) {
  const r = probe(resolved, [VERSION_FLAG]);
  return stripNul(`${r.stdout || ''}${r.stderr || ''}`)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean) || '';
}

export function toolVersion(tool) {
  const resolved = which(tool);
  if (!resolved) return { path: '', version: '' };
  return { path: resolved, version: versionLine(resolved) };
}

/** `npm-cli.js` next to node, or ''. */
export function npmCli() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  return candidates.find(isFile) || '';
}

export function runNpm(args, opts = {}) {
  const cli = npmCli();
  if (!cli) {
    return { status: 127, stdout: '', stderr: 'npm-cli.js not found next to node' };
  }
  try {
    return spawnSync(process.execPath, [cli, ...args], spawnOpts(opts, 180000));
  } catch (error) {
    return spawnFailed(cli, error);
  }
}

/** The raw `Path` value of one registry environment key, or ''. */
function readRegPath(key) {
  if (!isFile(WIN_REG)) return '';
  try {
    const r = spawnSync(WIN_REG, ['query', key, '/v', 'Path'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
    return r.status === 0 ? parseRegPathLine(r.stdout) : '';
  } catch {
    // A registry key that cannot be queried contributes no PATH entries; the
    // caller merges what it has.
    return '';
  }
}
