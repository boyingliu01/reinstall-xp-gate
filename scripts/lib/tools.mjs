import { runNpm, toolVersion, which, run } from './proc.mjs';
import { semverOf, cmpVersion } from './version.mjs';
import {
  PACKAGE_INSTALL_TIMEOUT_MS,
  npmLatest,
  pythonBin,
  pipShowVersion,
  pipToolRuntime,
  pipLatest,
  pypiLatest,
  githubLatest,
  githubLatestDetail,
} from './probes.mjs';

/**
 * Classifying the gate tools: what is installed, what is newest, what to do.
 *
 * Gate 4 flagged this module for owning 18 exports against a maximum of 10. The
 * count came from three jobs living together -- parsing versions, asking each
 * package manager for one, and combining the answers into a report. The first
 * two moved to `version.mjs` and `probes.mjs`; this file keeps the orchestration
 * and the report rows, which is what `verify` and `reinstall` actually want.
 */

/**
 * The eight gate tools, and which of them are on the critical path (issue #14).
 *
 * `advisory: true` means "report what is installed, do not go looking for the
 * newest version on every run". MEASURED 2026-12-09: the hadolint release
 * download alone cost 206 s (13% of a 33.7-minute reinstall) at 20-50 KB/s, and
 * the answer cannot change what a gate decides:
 *
 *   - gitleaks: xp-gate's Gate 8 runs the copy BUNDLED IN ITS OWN PACKAGE
 *     (8.28), not the one on PATH (8.30.1). Upgrading PATH's copy changes
 *     nothing about the verdict.
 *   - hadolint: called only from Gate 7 (IaC), using whatever is installed
 *     locally. `latest` is a number for a human to read.
 *   - jq: an existence check for the gate toolchain, nothing more.
 *
 * A slow advisory lookup on every round is also the kind of thing that trains
 * an operator to skip the report. `--check-binaries` opts back in.
 */
export const TOOLS = [
  { name: 'jscpd', kind: 'npm', pkg: 'jscpd' },
  { name: 'lizard', kind: 'pip', pkg: 'lizard' },
  { name: 'checkov', kind: 'pip', pkg: 'checkov' },
  { name: 'hadolint', kind: 'binary', repo: 'hadolint/hadolint', advisory: true },
  { name: 'gitleaks', kind: 'binary', repo: 'gitleaks/gitleaks', advisory: true },
  { name: 'semgrep', kind: 'pip', pkg: 'semgrep' },
  { name: 'npx', kind: 'node' },
  { name: 'jq', kind: 'binary', repo: 'jqlang/jq', advisory: true },
];

/**
 * Fill the version/path of a pip-managed tool from whichever source answers.
 *
 * TWO SOURCES, AND WHICH ONE WINS (measured 2026-12-09)
 * -----------------------------------------------------
 * The runtime probe now asks the interpreter named in the tool's OWN shebang
 * (`pipToolRuntime`), so `version` describes the build the gate executes and
 * `path` describes the same file. Asking `pythonBin()` instead reported
 * lizard 1.26.1 / semgrep 1.188.0 on a machine whose gates run 1.25.1 / 1.183.0
 * from a different interpreter.
 *
 * The banner is kept as a second opinion: it is the only answer available when
 * the interpreter cannot read metadata, and when the two DISAGREE that is worth
 * saying out loud rather than silently picking one. `versionConflict` carries
 * that disagreement to the report.
 *
 * `deps` carries the same lookups `detect` received. Without threading them
 * through, injecting `toolVersion` at the top still let this function call the
 * real one -- each test then paid a live `which python` round trip, which is
 * how a supposedly isolated unit test took 5-7 s.
 */
export function pipProbe(spec, row, deps = {}) {
  const d = resolveDeps(deps);
  const runtime = d.pipToolRuntime(spec.name, deps);
  const probe = d.toolVersion(spec.name);
  const path = runtime.path || probe.path;
  if (!runtime.version && !path) return;
  Object.assign(row, pipFields(runtime, probe, path, spec.pkg));
}

/**
 * The row fields a pip tool contributes, as one object.
 *
 * Split out of `pipProbe` for the complexity budget: filling them inline cost
 * four fallbacks (`||`) plus the two-source decision and measured CCN 6 against
 * the ceiling of 5. Keeping the assignment flat also means adding a field costs
 * a key here rather than a branch there.
 */
function pipFields(runtime, probe, path, pkg) {
  const banner = semverOf(probe.version);
  return {
    present: true,
    version: pipVersion(runtime.version, probe.version),
    path: pipPath(path, pkg),
    interpreter: runtime.interpreter || '',
    banner,
    versionConflict: versionConflict(banner, runtime.version),
  };
}

/**
 * pip's own metadata wins over the version banner when both answered: the banner
 * is a tool-specific string, the metadata is the installed distribution version.
 * A binary's version is kept raw because it may be unparseable by design.
 */
function pipVersion(shown, probed) {
  if (shown) return semverOf(shown);
  return semverOf(probed) || probed;
}

/**
 * A one-line description of a banner/metadata disagreement, or '' when they
 * agree or one of them is missing.
 *
 * Equal versions are not a conflict, and neither is "only one answered": the
 * point is to surface a REAL split install (two interpreters, two versions),
 * not to warn on every tool that prints an unparseable banner.
 */
export function versionConflict(banner, metadata) {
  if (!banner || !metadata || cmpVersion(banner, metadata) === 0) return '';
  return `Python 元数据称 ${metadata}，但 PATH 上该工具自报 ${banner}（两处安装不一致）`;
}

/** A venv install is not on PATH, so the path has to say how to reach it. */
function pipPath(resolvedPath, pkg) {
  if (resolvedPath) return resolvedPath;
  return `python -m pip show ${pkg}`;
}

/**
 * Every external effect the probe layer can reach, resolved once.
 *
 * Spreading `deps.x || realX` through each function made every signature carry
 * its own fallback chain, which pushed six of them past the CCN 5 ceiling
 * (measured: pipLatest 9, pipProbe 9, latestFor 8, pipShowVersion 7, detect 7,
 * upgraders 6). Filling the gaps in one place keeps each probe a straight-line
 * read of `deps` and restores the complexity budget.
 *
 * The table is data rather than a chain of `||` so adding a seam costs a row,
 * not a branch: written as a chain this function alone measured CCN 15.
 *
 * Production passes nothing, so every field is the real implementation and
 * behaviour is unchanged; tests pass only the fields they want to fake.
 */

const DEFAULT_DEPS = {
  toolVersion,
  pipProbe,
  pipShowVersion,
  pipToolRuntime,
  pythonBin,
  run,
  runNpm,
  npmLatest,
  pipLatest,
  githubLatest,
  githubLatestDetail,
  pypiLatest,
  fetchImpl: fetch,
  lookup: latestFor,
  checkBinaries: false,
  log: (msg) => console.log(msg),
};

function resolveDeps(deps = {}) {
  const resolved = { ...DEFAULT_DEPS };
  for (const [key, value] of Object.entries(deps)) {
    if (value !== undefined) resolved[key] = value;
  }
  return resolved;
}

/**
 * Probe one tool spec into a report row.
 *
 * `deps` exists so the probe can be exercised without real tools on PATH:
 * `toolVersion` shells out via `proc.mjs`, whose bindings are fixed at module
 * load and cannot be swapped by a test. Injecting the lookups keeps the
 * production default identical while making every branch reachable.
 */
export function detect(spec, deps = {}) {
  const d = resolveDeps(deps);
  const row = { ...spec, path: '', present: false, version: '', latest: '', status: 'ok' };
  if (spec.kind === 'pip') {
    d.pipProbe(spec, row, deps);
    return row;
  }
  const probe = d.toolVersion(spec.name);
  row.present = Boolean(probe.path);
  row.path = probe.path;
  row.version = spec.kind === 'binary' ? probe.version : semverOf(probe.version) || probe.version;
  return row;
}

/**
 * Best known release for a tool, or '' when the lookup is unavailable.
 *
 * Every branch reaches the network or spawns a package manager, so the three
 * sources are injectable. Without that seam none of them is testable, which is
 * how this function reached 25% function coverage while carrying the decision
 * that turns a tool row into 'outdated'.
 */
export async function latestFor(row, deps = {}) {
  // `await` is load-bearing: without it this returns `undefined` from a
  // Promise, and every row reads as "no latest version".
  return (await latestForDetail(row, deps)).version;
}

/**
 * `latestFor` with the reason a lookup produced nothing (issue #8).
 *
 * The bare version was all the report could ever show, so a quota-exhausted
 * GitHub call and an unreachable network were the same blank cell. `reason`
 * carries the operator's next step; `channel` says which credential answered.
 * Sources that do not report a reason return `{ version, reason: '' }` so the
 * shape is uniform at the call site.
 */
export async function latestForDetail(row, deps = {}) {
  const source = SOURCES[row.kind];
  if (!source) return { version: '', reason: '' };
  const d = resolveDeps(deps);
  // The package name for npm/pip, the repository for a binary release.
  const arg = row.kind === 'binary' ? row.repo : row.pkg;
  return detailOf(await pickSource(d, deps, source)(arg));
}

/**
 * The lookup to call, preferring an EXPLICITLY injected one.
 *
 * `githubLatest` (the bare version) and `githubLatestDetail` (version + reason)
 * both exist; a test that injects the former means it, and routing straight to
 * the latter would ignore the seam and hit the real network from a unit test.
 */
function pickSource(d, deps, source) {
  return deps[source.plain] ? d[source.plain] : d[source.detail];
}

/** Which dependency answers each kind, and which answers it with a reason. */
const SOURCES = {
  npm: { plain: 'npmLatest', detail: 'npmLatest' },
  pip: { plain: 'pipLatest', detail: 'pipLatest' },
  binary: { plain: 'githubLatest', detail: 'githubLatestDetail' },
};

/** Normalise a probe answer (string or `{ version, reason }`) to the detail shape. */
function detailOf(raw) {
  if (raw && typeof raw === 'object') {
    return { version: semverOf(raw.version), reason: raw.reason || '', channel: raw.channel || '' };
  }
  return { version: semverOf(raw), reason: '' };
}

/**
 * Classify one row. `node` (npx) has no independent version to compare, so it
 * is 'ok' whenever it resolves -- calling it 'unverified' every run would add a
 * permanent WARN that trains the operator to ignore the column.
 */
export async function classify(row, lookup = latestFor) {
  if (!row.present) {
    row.status = 'missing';
    return row;
  }
  if (row.advisory) {
    // Deliberately NOT 'unverified' (issue #14): that word means "I tried and
    // could not find out". An advisory tool was never on the critical path, and
    // saying "unverified" about it invites a pointless investigation.
    row.status = 'advisory';
    return row;
  }
  const found = normaliseLookup(await lookup(row));
  row.latest = found.version;
  // WHY there is no latest version, when the probe can say (issue #8): "quota
  // exhausted, resets at 18:12" and "network unreachable" are different facts
  // and only one of them has a next step.
  if (found.reason) row.latestReason = found.reason;
  row.status = statusOf(row);
  return row;
}

/**
 * Accept both shapes a lookup may return.
 *
 * `latestFor` answers a bare version string; `latestForDetail` answers
 * `{ version, reason }`. Tests inject a lookup of their own, so the seam has to
 * accept whatever they hand back -- including `undefined` from a stub that only
 * counts calls -- rather than assuming the richer shape.
 */
function normaliseLookup(found) {
  return typeof found === 'string'
    ? { version: found, reason: '' }
    : { version: field(found, 'version'), reason: field(found, 'reason') };
}

/** One field of an object answer, or '' for anything that is not an object. */
function field(found, name) {
  return found && typeof found === 'object' ? found[name] || '' : '';
}

/**
 * The verdict for one probed row.
 *
 * Split out and exported because it is the whole decision and it has three
 * outcomes that are easy to collapse: a tool that is absent ('missing'), one
 * whose latest version could not be fetched ('unverified'), and one that is
 * genuinely behind ('outdated'). Reporting the middle case as 'ok' would say a
 * tool is current when nothing was compared -- the same silent pass this
 * project exists to avoid. `node` is the documented exception: it has no
 * independent version to compare against, so a permanent 'unverified' would be
 * noise rather than information.
 */
export function statusOf(row) {
  if (row.latest) return cmpVersion(row.version, row.latest) < 0 ? 'outdated' : 'ok';
  // Nothing was compared. That is 'unverified', and it stays 'unverified' --
  // treating it as 'ok' would certify a tool current on the strength of a failed
  // network call. `node` is the documented exception (it has no peer version).
  return row.kind === 'node' ? 'ok' : 'unverified';
}

/**
 * The status to ACT in -- the decision contract the operator asked for:
 * "newer or equal is fine; only genuinely behind needs attention".
 *
 * `statusOf` answers "was the comparison completed", which is the right
 * question for a report and the wrong one for "must I do something". When the
 * newest version cannot be looked up, an installed tool is not known to be
 * behind, so it needs no upgrade; it is reported as `unverified` in the detail
 * and nowhere else. Collapsing the two is what made `reinstall` warn about
 * three binary tools whose `latest` was simply unreachable.
 */
export function actionableStatus(row) {
  const status = statusOf(row);
  return status === 'unverified' || status === 'advisory' ? 'ok' : status;
}

/** 8 个门禁 CLI 的存在性 + 版本 + 可达最新。 */
export async function toolReport(deps = {}) {
  const d = resolveDeps(deps);
  // `checkBinaries` opts advisory rows back onto the network path (issue #14).
  // It is passed as a dep rather than a global so the decision stays visible at
  // the call site that made it.
  const specs = TOOLS.map((spec) => (d.checkBinaries ? { ...spec, advisory: false } : spec));
  const rows = specs.map((spec) => detect(spec, d));
  // Not `rows.map(classify)`: map passes (value, index, array), so the index
  // lands in the `lookup` parameter and every call dies with "lookup is not a
  // function". The default only applies when the argument is undefined.
  await Promise.all(rows.map((row) => classify(row, d.lookup)));
  return rows;
}

/** `install -g <pkg>@latest` through npm; the exit code is the verdict. */
function upgradeNpm(row, d) {
  const r = d.runNpm(['install', '-g', `${row.pkg}@latest`], { stdio: 'inherit', timeout: PACKAGE_INSTALL_TIMEOUT_MS });
  return r.status ?? 1;
}

/**
 * `pip install -U <pkg>` through the interpreter the GATE actually runs.
 *
 * WHY NOT `pythonBin()` (measured 2026-12-09)
 * -------------------------------------------
 * `pythonBin()` is the first `python` on PATH; the gate runs whatever the
 * tool's own shebang names. On this machine those were different interpreters
 * for two of three pip tools, so upgrading through `pythonBin()` reported
 * success while the gate kept executing the old build -- the upgrade silently
 * missed its target.
 *
 * So the target is the shebang interpreter, reported explicitly in the log,
 * because "which python did that touch" is exactly the question that was
 * previously unanswerable. A missing interpreter is a failure with an
 * instruction, never a fallback to some other python: a fallback would recreate
 * the silent miss this function exists to prevent.
 */
function upgradePip(row, d) {
  const runtime = d.pipToolRuntime(row.name);
  const py = runtime.interpreter;
  if (!py) {
    d.log(`  ${row.name}: 找不到该工具的解释器，无法升级；请手工执行: pip install -U ${row.pkg}`);
    return 1;
  }
  d.log(`  ${row.name}: 升级 ${py} 里的 ${row.pkg}（门禁执行的就是这个解释器）`);
  const r = d.run(py, ['-m', 'pip', 'install', '-U', row.pkg], { stdio: 'inherit', timeout: PACKAGE_INSTALL_TIMEOUT_MS });
  const code = r.status ?? 1;
  if (code !== 0) {
    d.log(`  ${row.name}: 升级失败（退出码 ${code}）。门禁仍会执行旧版本。`
      + ` 手工重试: ${py} -m pip install -U ${row.pkg}`);
  }
  return code;
}

/**
 * 二进制工具没有统一的包管理器入口，只提示，不擅自下载覆盖用户的 PATH。
 */
function upgradeBinary(row, d) {
  d.log(`  ${row.name}: 二进制工具，请从 ${row.repo || '官方 release'} 手动升级到 ${row.latest || '最新版'}`);
  return 0;
}

/**
 * 各 kind 的升级方式。表驱动而不是 if-链：原来是三分支嵌套，
 * 加一种 kind 就要再嵌一层，而现在只需要加一行。
 *
 * 每条分支都通过 `deps` 注入以便测试：它们真的会执行全局安装，
 * 在测试里跑一次就会改动开发机的工具链。
 */
const UPGRADERS = { npm: upgradeNpm, pip: upgradePip, binary: upgradeBinary };

export function upgradeTool(row, deps = {}) {
  const upgrade = UPGRADERS[row.kind];
  return upgrade ? upgrade(row, resolveDeps(deps)) : 0;
}

// Implementation moved to `version.mjs` and `probes.mjs`; re-exported so the
// existing import sites keep working and `tools.mjs` stays the one place to ask
// about gate tools.
export { semverOf, cmpVersion } from './version.mjs';
export {
  PACKAGE_INSTALL_TIMEOUT_MS,
  npmLatest,
  pythonBin,
  pipShowVersion,
  pipToolRuntime,
  // Which interpreter a console script actually runs under -- the difference
  // between "python is installed" and "the gate runs this build" (issue #7).
  shebangBin,
  metadataVersion,
  pipLatest,
  fetchJsonVersion,
  pypiLatest,
  githubLatest,
} from './probes.mjs';
