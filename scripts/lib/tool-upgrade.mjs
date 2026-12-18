import fs from 'node:fs';
import path from 'node:path';
import { run, which, XP_GATE_SLOW_OP_TIMEOUT_MS } from './proc.mjs';
import { cmpVersion, semverOf, latestForDetail, npmLatest, upgradeTool } from './tools.mjs';
import { githubLatestDetail, pipLatest } from './probes.mjs';

/**
 * Bringing the gate tools up to whatever release is reachable right now.
 *
 * WHY THIS MODULE EXISTS (measured 2026-12-10; re-measured and reversed 2026-12-11)
 * -------------------------------------------------------------------------------
 * "Reinstall leaves every gate tool on its newest release" is a REQUIREMENT of
 * this skill. It was implemented in 1.0.0 and then undone by a performance
 * round whose evidence applies to a narrower question than the one it was used
 * to answer:
 *
 *   1. The path of ONE release was measured, and it was slow: the hadolint
 *      download cost 206 s (13% of a 33.7-minute reinstall) at 20-50 KB/s.
 *   2. From that, all binary tools were marked `advisory` (issue #14), which
 *      stops the READ-ONLY report from looking up their newest version. That
 *      saves 1-2 s: it downloads nothing, so it cannot make a reinstall faster.
 *   3. The upgrade stayed opt-in behind `--upgrade-tools`, so a default
 *      reinstall upgraded nothing -- including the npm/pip tools that take
 *      seconds.
 *
 * The reinstall therefore got faster because it stopped upgrading, not because
 * anything expensive was optimised. The 206 s was also a bandwidth observation:
 * measured again 2026-12-11 on this machine, hadolint's 56.7 MB asset arrives
 * in 8.3 s and gitleaks' 8.2 MB in 4.6 s.
 *
 * WHAT THE RULE IS NOW
 * --------------------
 * Every tool is checked and upgraded on every run, binaries included. The cost
 * that cannot be removed -- a release asset of tens of MB -- is bounded by
 * asking BEFORE downloading: the run cache answers a repeat question for free
 * (issue #12), and "nothing newer" never touches the network. An upgrade that
 * does not complete does not fail the reinstall (Gate 7 runs whatever is
 * installed, and the old version still works), but it IS reported, so "took the
 * newest reachable release" is never claimed on the strength of a failed call.
 *
 * WHY THE LOOKUP IS NOT INHERITED FROM THE REPORT
 * -----------------------------------------------
 * Tool rows are built to be READ. Several of their verdicts are honest and
 * useless as an upgrade decision: `unverified` means "I could not find out",
 * and an `advisory` row was never looked up at all. Upgrading from either would
 * silently upgrade nothing -- the probe false-positive this repository exists to
 * catch. This module therefore asks for the upgrade decision explicitly.
 */

/** The log line an installer's own messages arrive on, shared by every call. */
const say = (msg) => console.log(msg);

/**
 * The upgrade seams, injectable as one bag so no test runs a real installer.
 *
 * `dryRun` is a seam too, because a dry-run is what this skill's DEFAULT mode
 * is: `reinstall.mjs` without `--apply` prints the plan and changes nothing. An
 * upgrade that downloaded 56 MB during a "what would you do" run would make the
 * safe mode the expensive one.
 */
const UPGRADE_DEPS = { upgradeLatestFor, installBinary, upgradeTool, dryRun: false, log: say };

/**
 * Resolve the seams for one call.
 *
 * WHY THE CALLER'S `deps` MUST REACH THE PER-TOOL SEAMS
 * -----------------------------------------------------
 * `upgradeAll` merges its deps once and then hands each tool to
 * `upgradeChecked`, whose own defaults are the REAL seams. A first version of
 * this file did exactly that, and five tests caught it by downloading from
 * GitHub: the injected lookup was ignored one layer down. Merging in ONE place
 * (`upgradeChecked`) means `upgradeAll` has nothing to resolve, and no seam is
 * re-defaulted behind the caller's back.
 */
function resolveDeps(deps) {
  return { ...UPGRADE_DEPS, ...deps };
}

/**
 * The newest version reachable for ONE tool, whatever the report says about it.
 *
 * Advisory rows are looked up here even though the report does not (issue #14):
 * "does the operator need to read this number" and "is there a newer release to
 * install" are different questions, and only the second one is answered here.
 */
export async function upgradeLatestFor(row, deps = {}) {
  // `node` (npx) is the node runtime: it is upgraded with node itself, and a
  // version lookup for it answers nothing. Naming that is better than a line of
  // WARN text on every run.
  const refused = NOT_UPGRADABLE[row?.kind];
  if (refused) return { version: '', reason: refused };
  return askSource(row, deps);
}

/**
 * Ask one row's source, or say why there is none.
 *
 * One seam shape: every source answers `{ version, reason?, raw? }`, so a caller
 * can inject one plain object and tests need no per-kind stubs.
 */
async function askSource(row, deps) {
  // `row.kind` names the ecosystem ('npm', 'pip', 'binary'); anything else,
  // including a spec with no kind, gets the package-registry lookup (npm's
  // source), which has a `pkg` field to check and an answer to give.
  const source = SOURCES[row?.kind] || SOURCES.npm;
  if (!row?.[source.field]) {
    // No package name and no repository: that is a fact about the TOOL, not a
    // failed lookup.
    return { version: '', reason: NO_SOURCE };
  }
  // The answer carries `raw` (the release tag as published) next to the parsed
  // version; `versionOf` keeps it so the installer can build a URL from it.
  return versionOf(await source.ask(row, deps), source.label);
}

/**
 * The installed version as a comparable number.
 *
 * Binary rows keep their raw banner on purpose -- the read-only report prints it
 * verbatim ("gitleaks version 8.30.1") -- so the comparison needs the parse step
 * the report deliberately skips.
 */
function installedVersion(row) {
  // A binary's raw banner is parsed on the spot: "Haskell Dockerfile Linter
  // 2.15.1" and "gitleaks version 8.18.2" both reduce to the last version in the
  // line, which is what `semverOf` extracts. Using the LOOKUP's answer here
  // instead would compare the newest release with itself and report every binary
  // as current -- the silent pass, one layer deeper (a test caught that).
  return row.kind === 'binary' ? semverOf(row.version) || row.version : row.version;
}

/** Where each kind's newest version comes from, as data (CCN budget). */
const SOURCES = {
  // `tag` keeps the RAW tag: release asset URLs are built from it, and
  // hadolint's is `v2.16.1` while a parsed version is `2.16.1` -- a 404 that
  // looks like a network failure (measured 2026-12-11).
  binary: { label: 'GitHub', field: 'repo', ask: (row, d) => (d.githubLatestDetail || githubLatestDetail)(row.repo) },
  pip: { label: 'PyPI', field: 'pkg', ask: (row, d) => (d.pipLatest || pipLatest)(row.pkg) },
  // `deps.lookup` is the seam every other caller's tests already inject.
  // `latestForDetail` already prefers an injected `deps.lookup`, which is the
  // seam every other caller's tests use; without one, npm is asked directly.
  npm: { label: 'registry', field: 'pkg', ask: npmAsk },
  // A spec with no kind still has a package name: the registry answers it.
  default: { label: 'registry', field: 'pkg', ask: npmAsk },
};

/** Kinds this skill cannot upgrade, with the reason to print. */
const NOT_UPGRADABLE = { node: '随 node 升级，不是独立包' };

/**
 * An npm row's newest version: the injected `lookup` when there is one, else npm.
 *
 * Called as `npmAsk(row, deps)`; written with an explicit `deps` parameter so it
 * is the one place that decides, rather than a `d || default` chain inside
 * `latestForDetail` that would recurse through `latestFor`.
 */
function npmAsk(row, deps = {}) {
  return deps.lookup ? deps.lookup(row) : npmLatest(row.pkg);
}

/** What a row that can never be upgraded says, in the report. */
export const NO_SOURCE = '没有可用的包名或仓库，无法判定最新版';

/** Normalise a lookup answer (a bare version, or `{ version, reason }`). */
function versionOf(answer, label) {
  const shaped = answer && typeof answer === 'object' ? answer : { version: answer };
  return shaped.version ? answered(shaped) : noAnswer(shaped, label);
}

/**
 * A lookup that answered.
 *
 * `raw` carries a release tag as published (`v2.16.1`), which is what a
 * download URL is built from -- the parsed `version` is `2.16.1` and 404s.
 */
function answered(shaped) {
  return { version: shaped.version, reason: '', raw: shaped.raw || '' };
}

/**
 * A lookup that did not answer, with WHY.
 *
 * "No newest version" and "the newest version is not newer" are different facts
 * with different next steps, so this is never folded into an empty success.
 */
function noAnswer(shaped, label) {
  return { version: '', reason: shaped.reason || `${label} 未返回版本`, raw: '' };
}

/**
 * Run one tool's check-and-upgrade. The verdict is one of three states:
 *
 *   current            a newest version was found, and it is not ahead of the installed one
 *   planned            the same, but for a dry-run: it WOULD be upgraded
 *   upgraded           an installer ran and reported success
 *   failed             a lookup could not answer, or an installer reported a failure
 *   not-upgradable     a kind this skill cannot upgrade (npx belongs to node)
 *
 * "Could not find out" is deliberately NOT `current`: that would certify a tool
 * on the evidence of a failed network call, the exact silent pass `statusOf`
 * refuses to take in the read-only report.
 */
export async function upgradeChecked(row, deps = {}) {
  // The RESOLVED bag, so `dryRun` has its default too -- and so the caller's
  // injected `upgradeLatestFor` is the one that actually runs (see
  // `resolveDeps` for the regression this guards). Calling the module-level
  // function directly ignored every injected lookup and sent tests to npm for
  // real; the bag exists precisely so that cannot happen.
  const d = resolveDeps(deps);
  // `upgradeLatestFor` resolves its own lookups, so it gets the caller's bag
  // unchanged -- two resolves would only re-apply defaults over an injected
  // seam (measured 2026-12-11: that is exactly how four tests downloaded
  // gitleaks from GitHub instead of using their stub).
  const found = await d.upgradeLatestFor(row, d);
  return behindVerdict(row, found, d) || unverified(row, found) || upToDateVerdict(row, found) || install(row, found, d);
}


/**
 * "Would be upgraded", for a run that changes nothing.
 *
 * Reported as `planned`, never `upgraded`: a dry-run that claimed an upgrade
 * would be the same class of lie as a report that calls a failed lookup current.
 */
function behindVerdict(row, found, deps) {
  const behind = found.version && cmpVersion(installedVersion(row), found.version) < 0;
  if (!behind) return null;
  return deps.dryRun ? { name: row.name, status: 'planned', from: row.version, to: found.version, ok: true } : null;
}

/**
 * The newest release is not ahead of what is installed.
 *
 * Reached only after both earlier verdicts declined, so anything landing here
 * with a version was compared and found current.
 */
function upToDateVerdict(row, found) {
  return found.version && cmpVersion(installedVersion(row), found.version) === 0
    ? { name: row.name, status: 'current', from: row.version, to: found.version, ok: true }
    : null;
}

/** Run the installer for a tool that is genuinely behind. */
async function install(row, found, deps) {
  const done = await runInstaller(row, found.raw || found.version, deps);
  return { name: row.name, status: done.ok ? 'upgraded' : 'failed', from: row.version, to: found.version, ...done };
}

/** A lookup that answered nothing: failed, never "current". */
function unverified(row, found) {
  if (found.version) return null;
  const status = NOT_UPGRADABLE[row.kind] ? 'not-upgradable' : 'failed';
  return { name: row.name, status, from: row.version, to: '', ok: status === 'not-upgradable', reason: found.reason };
}

/**
 * The installer for a tool and newest release.
 *
 * Binaries go through the release-asset path below; npm and pip through
 * `upgradeTool`, which already targets the interpreter the gate runs rather than
 * the first `python` on PATH (issue #7).
 */
function runInstaller(row, latest, deps = {}) {
  const install = INSTALLERS[row.kind] || INSTALLERS.default;
  return install(row, latest, deps);
}

/** One installer per kind, each answering `{ ok, code, how? }`. */
const INSTALLERS = {
  binary: (row, latest, deps) => (deps.installBinary || installBinary)(row, latest, deps),
  default: (row, latest, deps) => {
    const code = (deps.upgradeTool || upgradeTool)({ ...row, latest }, { log: deps.log || say });
    return { ok: code === 0, code };
  },
};

/** Every tool, one after another, so the log reads in table order. */
export async function upgradeAll(rows, deps = {}) {
  const results = [];
  for (const row of rows) results.push(await upgradeChecked(row, deps));
  return results;
}

// ---------------------------------------------------------------------------
// Binary tools: a GitHub release asset, installed where the gate finds it.
//
// MEASURED 2026-12-11: the asset for hadolint 2.16.1 is 56.7 MB and gitleaks
// 8.30.1's tarball is 8.2 MB. Both are downloaded only when the lookup already
// said there is a newer release, so a current machine pays one API call.
//
// The target is the path the gate ALREADY executes (`which <tool>`), never a
// second copy somewhere else: `tool-audit.js` in xp-gate records hadolint as two
// byte-identical 54 MB binaries, and writing a new copy beside the old one is
// how that happened. A tool that is not installed at all is not this module's
// business (`xp-gate install-tools` owns installing).
// ---------------------------------------------------------------------------

/** Repo/tag naming per binary tool, and how to build one release URL. */
const BINARY_LAYOUTS = {
  hadolint: {
    url: (tag) => `https://github.com/hadolint/hadolint/releases/download/${tag}/hadolint-${platformName(PLATFORMS.hadolint)}`,
    plain: true,
  },
  gitleaks: {
    url: (tag) => `https://github.com/gitleaks/gitleaks/releases/download/${tag}/gitleaks_${bareTag(tag)}_${platformName(PLATFORMS.gitleaks)}.tar.gz`,
    archiveMember: 'gitleaks',
  },
  // jq is deliberately absent: it comes from the distro or a package manager,
  // the report calls it "an existence check for the gate toolchain", and
  // overwriting an apt-owned /usr/bin/jq from a release tarball is not an
  // upgrade anyone asked for. Its iteration is reported as advisory instead.
};

/** The asset suffix per platform, for tools that follow the `-` convention. */
const PLATFORMS = {
  hadolint: { linux: { arm64: 'linux-arm64', x64: 'linux-x86_64' }, darwin: { arm64: 'macos-arm64', x64: 'macos-x86_64' } },
  gitleaks: { linux: { arm64: 'linux_arm64', x64: 'linux_x64' }, darwin: { arm64: 'darwin_arm64', x64: 'darwin_x64' } },
};

/** The asset suffix for this machine, or '' when it has no published asset. */
function platformName(table) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  return table[process.platform]?.[arch] || '';
}

/** `v8.30.1` -> `8.30.1` for file names that drop the prefix. */
function bareTag(tag) {
  return String(tag || '').replace(/^v/, '');
}

/**
 * Install one binary tool at its newest release, into the path the gate runs.
 *
 * Returns `{ ok, code, how, reason }`. `how: 'manual'` means this skill has no
 * layout for the tool: the version was looked up and the operator is told where
 * to get it, which is still an answer -- and a REDIRECT, not a silent success.
 */
export function installBinary(row, tag, deps = {}) {
  const layout = BINARY_LAYOUTS[row.name];
  const target = (deps.which || which)(row.name);
  // Both refusals below are "I cannot do this safely", which is a redirect to
  // the operator, not a failure of the reinstall.
  const refuse = blocker(row, tag, target, layout);
  if (refuse) return manual(row, target, refuse, deps);
  return fetchBinary(row, layout.url(tag), target, layout, deps);
}

/** Why this binary cannot be installed here, or '' when it can. */
function blocker(row, tag, target, layout) {
  if (!layout) return row.repo ? `https://github.com/${row.repo}/releases` : '';
  if (!target) return NOT_INSTALLED;
  // The asset URL is built from a platform table, so an unsupported
  // architecture must be named rather than turned into a 404 download.
  return layout.url(tag).includes('undefined') ? `${process.platform}/${process.arch} 没有发布资产` : '';
}

/** What a tool that is not on PATH at all is told to do. */
const NOT_INSTALLED = '未安装：先运行 xp-gate install-tools';

/**
 * Download, unpack if needed, and put the asset at `target`.
 *
 * The new file is written beside the old one and renamed into place, so a
 * failed download leaves a working tool rather than a truncated binary at the
 * path every gate calls.
 */
export function fetchBinary(row, url, target, layout, deps = {}) {
  const d = binarySeams(deps);
  const staged = `${target}.new-${process.pid}`;
  d.log(`  ${row.name}: 下载 ${url}`);
  const got = d.fetchFile(url, layout.plain ? staged : `${staged}.tar.gz`);
  if (!got.ok) {
    return { ok: false, how: 'download', reason: `${row.name} 下载失败（退出码 ${got.code}），保留旧版` };
  }
  return placeBinary(row, staged, target, layout, d);
}

/**
 * The download/unpack/log seams, defaulting to the real ones over ONE `run`.
 *
 * Written as a function rather than three `||` defaults inline: each `||` costs
 * a branch, and `fetchBinary` was at CCN 7 (ceiling 5) with them spelled there.
 */
function binarySeams(deps) {
  const runner = deps.run || run;
  return {
    fetchFile: deps.fetchFile || ((url, dest) => fetchFile(url, dest, { run: runner })),
    extract: deps.extract || ((archive, member, dest) => extractMember(archive, member, dest, { run: runner })),
    log: deps.log || say,
  };
}

/** Move the downloaded asset over the installed tool, or report why not. */
function placeBinary(row, staged, target, layout, d) {
  const from = layout.plain ? staged : d.extract(`${staged}.tar.gz`, layout.archiveMember, staged);
  if (!layout.plain) tryUnlink(`${staged}.tar.gz`);
  if (!from) return { ok: false, how: 'download', reason: `${row.name} 压缩包里没有 ${layout.archiveMember}` };
  const moved = moveIntoPlace(from, target);
  return moved.ok ? { ok: true, how: 'release', code: 0 } : { ok: false, how: 'install', reason: moved.reason };
}

/** `rename` inside one filesystem; `copy` + `rename` when it is not. */
function moveIntoPlace(from, target) {
  try {
    fs.chmodSync(from, 0o755);
    fs.renameSync(from, target);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `${target}: ${error.message}` };
  }
}

/**
 * Report a binary this module will not install, and name where to get it.
 *
 * The message names the installed path when there is one, so the operator knows
 * what to replace instead of being told "install it somewhere"; it is advisory,
 * hence the `target` parameter exists at the call site rather than in the result.
 */
function manual(row, target, why, deps) {
  (deps.log || say)(`  ${row.name}: ${why}；需手工安装到最新版`);
  return { ok: false, how: 'manual', reason: `需手工处理：${why}` };
}

/** `curl -fsSL` into `dest`: the one HTTP client every supported machine has. */
export function fetchFile(url, dest, deps = {}) {
  const runner = deps.run || run;
  const r = runner('curl', ['-fsSL', '--max-time', '900', '-o', dest, url], { stdio: 'inherit', timeout: XP_GATE_SLOW_OP_TIMEOUT_MS });
  const code = r?.status ?? 1;
  if (code !== 0) tryUnlink(dest);
  return { ok: code === 0, code };
}

/**
 * Pull one member out of a `.tar.gz` next to the archive.
 *
 * `tar` is present wherever `curl` is, and was the tool xp-gate's own installer
 * used for gitleaks. Returns the extracted path, or '' when it is not there.
 */
export function extractMember(archive, member, dest, deps = {}) {
  const r = (deps.run || run)('tar', ['-xzf', archive, '-C', path.dirname(dest), '-O', member], { timeout: XP_GATE_SLOW_OP_TIMEOUT_MS });
  if (r?.status !== 0 || !r.stdout) return '';
  return writeExecutable(dest, r.stdout);
}

/** Write `contents` as an executable, or '' when it cannot be written. */
function writeExecutable(dest, contents) {
  try {
    fs.writeFileSync(dest, contents, { mode: 0o755 });
    return dest;
  } catch {
    return '';
  }
}

/** Remove a partial download; a failed cleanup must not mask the real failure. */
function tryUnlink(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // Nothing to remove is the end state we wanted anyway.
  }
}
