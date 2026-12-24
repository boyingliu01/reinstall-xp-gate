#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOME, packageDir, xpJson, gitConfig, XP_GATE_SLOW_OP_TIMEOUT_MS,
} from './lib/proc.mjs';
import { discoverSkillRoots, nativeDelphiAgents, agentInstalled } from './lib/agents.mjs';
import { planSkillCopies, summarizeRows } from './lib/skills.mjs';
import { toolReport, cmpVersion } from './lib/tools.mjs';
import { gateToolsVerdict } from './lib/gate-tool-verdict.mjs';
import { npmLatestOfficialDetail, npmLatestDetail } from './lib/probes.mjs';
import { pluginVerdict as decidePlugin } from './lib/pluginverdict.mjs';
import { readRuntimeState, isHmrEnabled, pluginLoadVerdict, loadStatus } from './lib/pluginload.mjs';
import { readJson, isDir, isFile, listFiles } from './lib/util.mjs';
import { readGatePattern } from './lib/regressions.mjs';
import { delphiSeats, seatModel, distinctModels } from './lib/delphi.mjs';
import { section, table, note } from './lib/report.mjs';
import { enableLatestCache, disableLatestCache } from './lib/latest-cache.mjs';

const skillRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const args = process.argv.slice(2);
const quick = args.includes('--quick');
// What `reinstall --no-check-tools` passes down so the closing verify does not
// re-buy the seven lookups the run just chose not to make -- they are only free
// when that stage is what put them in the run cache.
const noCheckTools = args.includes('--no-check-tools');
const asJson = args.includes('--json');
const network = args.includes('--network');
const checks = [];

// Issue #12: version lookups are idempotent within a round, and the round is a
// sequence of scripts, not one process -- so the cache lives in the run
// directory and is enabled explicitly here. `--no-cache` is for the one case a
// TTL cannot serve: a release published seconds ago that the CDN has not
// propagated (see latest-cache.mjs for why the npm cache stays bypassed).
if (args.includes('--no-cache')) disableLatestCache();
else enableLatestCache();

function add(name, status, detail) {
  checks.push({ name, status, detail });
}

/** An epoch-ms timestamp a human can compare at a glance, or a marker for "unknown". */
function formatMs(ms) {
  return ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '(不可读)';
}

/** The value of `--flag value`, or ''. */
function argValue(flag) {
  const at = args.indexOf(flag);
  return at >= 0 ? String(args[at + 1] || '') : '';
}

/**
 * Read a `baseline.json` written by `collectBaseline` and take its doctor block.
 *
 * Shaped like an `xpJson` result so the rest of this file cannot tell the
 * difference between a fresh run and a reused one -- except for the
 * `doctor (reused)` row added above, which is deliberate.
 */
function loadDoctorSnapshot(file) {
  const baseline = readJson(file);
  const info = baseline?.doctor;
  if (!info?.checks) return { json: null, stderr: `${file} 中没有 doctor.checks` };
  return { json: { ok: info.ok, issues: info.issues, checks: info.checks }, stderr: '' };
}

const pkg = packageDir();
const version = pkg ? readJson(path.join(pkg, 'package.json'))?.version || '' : '';
if (!pkg || !version) {
  add('npm package', 'FAIL', '未找到全局安装的 @boyingliu01/xp-gate');
} else {
  add('npm package', 'PASS', `${version} @ ${pkg}`);
}

if (!quick && version) {
  const configured = npmLatestDetail('@boyingliu01/xp-gate');
  // Ask the official registry too: the configured registry may be a mirror that
  // has not synced the newest release yet, and "mirror latest" is not "latest".
  const officialResult = npmLatestOfficialDetail('@boyingliu01/xp-gate');
  const official = officialResult.version;
  const latest = official || configured.version;
  if (official && cmpVersion(version, official) < 0) {
    const mirrorNote = configured.version && cmpVersion(configured.version, official) < 0
      ? `；配置的镜像/源只到 ${configured.version}（已滞后，改用官方源或 npm view --registry 复核）`
      : '';
    add('registry latest', 'FAIL', `已安装 ${version}，官方源 latest ${official}${mirrorNote}`);
  } else if (!latest) {
    // A timeout is NOT evidence of being current: say so in those words, or the
    // next reader treats this WARN as "nothing to do". Naming the actual failure
    // (timeout vs E404 vs reset) is the difference between a debuggable report
    // and a dead end -- both lookups are reported when both failed.
    const why = [officialResult.error && `官方源: ${officialResult.error}`,
      configured.error && `配置源: ${configured.error}`].filter(Boolean).join('；');
    add('registry latest', 'WARN',
      `版本比对未完成（${why || '原因未知'}）。这不代表已是最新，请重跑或手工复核`);
  } else if (cmpVersion(version, latest) < 0) {
    add('registry latest', 'FAIL', `已安装 ${version}，latest ${latest}`);
  } else if (cmpVersion(latest, version) < 0) {
    // Installed is AHEAD of the newest release. That is a local build, an
    // unpublished branch, or a yanked release -- it is not a reason to
    // downgrade, so it passes, but saying "PASS" alone would hide that the
    // package is not a public release.
    add('registry latest', 'PASS',
      `已安装 ${version} 领先于 latest ${latest}（本地构建/未发布版本，非降级目标）`);
  } else if (official && configured.version && cmpVersion(configured.version, official) < 0) {
    // The configured source answers PASS but is behind the real release.
    add('registry latest', 'WARN',
      `已安装 ${version} = 配置源 latest ${configured.version}，但官方源已到 ${official}；此 PASS 未覆盖官方源`);
  } else {
    const source = official ? '官方源' : '配置源';
    add('registry latest', 'PASS', `已安装 ${version} = ${source} latest ${latest}`);
  }
}

const cfgDir = path.join(HOME, '.config', 'xp-gate');
const cfg = readJson(path.join(cfgDir, 'xp-gate.json'));
if (!cfg) {
  add('config', 'FAIL', `${path.join(cfgDir, 'xp-gate.json')} 不存在`);
} else if (cfg.mode !== 'global') {
  add('config', 'FAIL', `mode=${cfg.mode || '(空)'}，全局安装后应为 global（hint: xp-gate install --global）`);
} else {
  add('config', 'PASS', `mode=global templateDir=${cfg.templateDir || 'n/a'}`);
}

const hooksPath = gitConfig('core.hooksPath');
if (!hooksPath) {
  add('core.hooksPath', 'FAIL', '未设置；init 未生效');
} else if (!isDir(hooksPath)) {
  add('core.hooksPath', 'FAIL', `${hooksPath} 不存在`);
} else {
  const required = ['pre-commit', 'pre-push', 'post-merge'];
  const missing = required.filter((n) => !isFile(path.join(hooksPath, n)));
  if (missing.length) add('hooks', 'FAIL', `${hooksPath} 缺少 ${missing.join(', ')}`);
  else add('hooks', 'PASS', `${hooksPath} 含 ${required.join('/')}`);
}

/**
 * A doctor check that can only ever fail because an agent is not installed.
 *
 * `doctor-tui.js` requires `~/.config/opencode/tui.json` unconditionally and
 * reports "TUI registration: FAIL / Not registered" when it is absent, without
 * checking whether OpenCode exists. After OpenCode is removed that check is
 * unsatisfiable by design: the only way to pass it is to reinstall the editor
 * the user deleted. Reporting it as a failure would make this audit
 * permanently red for a correct configuration, and quietly PASSing it would
 * hide a real misconfiguration on a machine that DOES use OpenCode -- which is
 * why the branch is gated on the CLI actually being absent.
 */
/**
 * Is this doctor WARN about a NEWER RELEASE existing, rather than a fault?
 *
 * Such a line does not describe a broken install: it says a package has an
 * update, which is maintenance, not a verification result. Folding it into the
 * WARN count made `verify` permanently amber on a correct machine, which is the
 * fastest way to teach an operator to ignore the whole column.
 *
 * Reported as INFO instead, and only raised to WARN by `--network`. What this
 * does NOT do is excuse an OUTDATED GATE TOOL: a gate tool's version decides
 * which rules its gate applies, so a newer release there is reported by
 * `gateToolsVerdict` as a WARN, with or without `--network`. "Newer or equal is
 * fine" applies to xp-gate the package, not to the tools it runs.
 */
function isFreshnessAdvisory(check) {
  return /version freshness|latest \d|有新版本|update available/i.test(`${check.name} ${check.detail}`);
}

function isVacuousForMissingAgent(check) {
  return /TUI registration/i.test(String(check.name)) && !agentInstalled('OpenCode');
}

/**
 * `doctor` is run in full, every time (issue #9, decided).
 *
 * WHAT WAS MEASURED, AND WHY THE OBVIOUS FIX WAS REJECTED
 * -------------------------------------------------------
 *   doctor with its plugin-freshness probe needing the network : 6.7 s
 *   doctor with that probe cached (pure local work)             : 3.8-4.1 s
 *   `verify` total, and everything in it EXCEPT doctor          : 0.199 s
 *
 * So verify spends most of its time inside doctor, much of it on two ADVISORY
 * probes -- "a newer release exists" and "the OpenCode plugin has an update" --
 * that change no verdict.
 *
 * Cutting doctor short with a timeout would have made `--quick` fast, and was
 * rejected: on a slow machine it silently drops doctor's FAIL detail, which is
 * the part of the report that matters. Re-implementing doctor's offline checks
 * inside verify was rejected too -- that is duplication, and it drifts.
 *
 * What is fixed instead is the DIAGNOSIS: a freshness line is no longer counted
 * as a fault (see `isFreshnessAdvisory`). `verify --quick` therefore stays
 * honest about what it checked and reports the version-only findings as INFO.
 */
/**
 * `--doctor-from <file>`: reuse a doctor result that was ALREADY produced.
 *
 * WHY (issue #15): `reinstall --apply` runs `collectBaseline()` in stage 0,
 * which runs `doctor` -- and then calls `verify` as its last stage, which runs
 * `doctor` again. Measured 2026-12-09: doctor costs 3.8-6.7 s, so a reinstall
 * paid for the same subprocess twice in one round for the same reason.
 *
 * What is reused is the DOCTOR OUTPUT, not a weaker check: every judgement
 * verify makes is still made, against the same evidence. Only the cost of
 * producing that evidence a second time is removed.
 *
 * The reuse is labelled in the report, because a result that was measured
 * earlier is not the same as one measured now -- and a reader must be able to
 * tell which they are looking at.
 */
const doctorFrom = argValue('--doctor-from');
const doctor = doctorFrom ? loadDoctorSnapshot(doctorFrom) : xpJson(['doctor', '--json'], { timeout: XP_GATE_SLOW_OP_TIMEOUT_MS });
if (doctorFrom) {
  add('doctor (reused)', doctor.json?.checks ? 'INFO' : 'FAIL',
    doctor.json?.checks
      ? `复用阶段 0 的 doctor 结果：${doctorFrom}`
      : `无法复用 ${doctorFrom}：${String(doctor.stderr || '').slice(0, 200)}`);
}
if (!doctor.json?.checks) {
  add('doctor', 'FAIL', `doctor --json 无输出: ${String(doctor.stderr || '').slice(0, 200)}`);
} else {
  const fails = doctor.json.checks
    .filter((c) => String(c.status).toUpperCase() === 'FAIL')
    .filter((c) => !isVacuousForMissingAgent(c));
  const allWarns = doctor.json.checks.filter((c) => String(c.status).toUpperCase() === 'WARN');
  const fresh = allWarns.filter(isFreshnessAdvisory);
  const warns = allWarns.filter((c) => !isFreshnessAdvisory(c));
  if (fresh.length) {
    // Named, never silently dropped -- and never counted as a fault.
    const detail = fresh.map((c) => `${c.name}: ${c.detail}`).join(' | ');
    if (network) add('doctor (freshness)', 'WARN', detail);
    else add('doctor (freshness)', 'INFO', `${detail}——仅提示有更新，不影响验收；--network 视为 WARN`);
  }
  const dropped = doctor.json.checks
    .filter((c) => String(c.status).toUpperCase() === 'FAIL')
    .filter((c) => isVacuousForMissingAgent(c));
  if (dropped.length) {
    // Named out loud rather than silently dropped: "we ignored a FAIL" must be
    // visible, or the next reader cannot tell a tolerated gap from a clean run.
    add('doctor (not applicable)', 'SKIP', dropped.map((c) => `${c.name}: ${c.detail} — OpenCode 未安装`).join(' | '));
  }
  if (fails.length) add('doctor', 'FAIL', fails.map((c) => `${c.name}: ${c.detail}`).join(' | '));
  else add('doctor', warns.length ? 'WARN' : 'PASS', warns.length ? warns.map((c) => `${c.name}: ${c.detail}`).join(' | ') : `ok=${doctor.json.ok}`);
}

const delphi = readJson(path.join(cfgDir, '.delphi-config.json'));
if (!delphi) {
  add('delphi config', 'FAIL', `${path.join(cfgDir, '.delphi-config.json')} 不存在（purge 后未恢复？）`);
} else {
  const channels = delphi.channels || [];
  // Seats come from profiles[active_profile].experts, which is the shipped
  // shape; a legacy top-level `pinned_models` is still accepted. See
  // lib/delphi.mjs for why reading only `pinned_models` reported "0 席" for a
  // valid config and left every verify run permanently red.
  const seats = delphiSeats(delphi);
  const distinct = distinctModels(seats);
  const where = delphi.active_profile
    ? `profiles.${delphi.active_profile}.experts`
    : 'pinned_models';
  if (!channels.includes('external')) add('delphi channels', 'FAIL', `channels=${JSON.stringify(channels)}，缺少 external`);
  else add('delphi channels', 'PASS', JSON.stringify(channels));
  if (seats.length < 3) add('delphi pinned seats', 'FAIL', `只有 ${seats.length} 席（期望 3 席，取自 ${where}）`);
  else if (distinct.size < 3) add('delphi pinned seats', 'FAIL', `${seats.length} 席但只有 ${distinct.size} 个不同模型`);
  else add('delphi pinned seats', 'PASS', seats.map(([k, v]) => `${k}=${seatModel(v)}`).join(', '));
}

const natives = nativeDelphiAgents();
if (natives.length) add('native delphi agents', 'FAIL', `${natives.length} 个原生 agent 仍在: ${natives.join(', ')}（external-only 下应为 0）`);
else add('native delphi agents', 'PASS', '0');

const allRoots = discoverSkillRoots();
const roots = allRoots.filter((r) => r.live);
const deadRoots = allRoots.filter((r) => !r.live);
if (!pkg) {
  add('skills parity', 'FAIL', '无发布包，无法比对');
} else if (roots.length === 0) {
  add('skills parity', 'FAIL', '没有判定为活的 agent skills 根');
} else {
  // A source checkout is not an install: its skills legitimately differ from the
  // published package (unreleased edits, unpackaged tests). Comparing it
  // byte-for-byte made parity unsatisfiable -- it only passed while the
  // developer had nothing uncommitted. See `isSourceCheckout` in agents.mjs.
  const parityRoots = roots.filter((r) => !r.sourceCheckout);
  const sourceRoots = roots.filter((r) => r.sourceCheckout);
  const { names, rows } = planSkillCopies(pkg, parityRoots);
  const summary = summarizeRows(rows);
  const bad = [...summary.entries()].filter(([, s]) => s.drift || s.missing);
  // `extra` is not damage: every shipped file matched, the copy simply carries
  // files the package does not ship.
  const extraneous = rows.filter((r) => r.state === 'extra');
  const excluded = sourceRoots.length
    ? `（已排除源码仓库: ${sourceRoots.map((r) => r.dir).join(', ')}）`
    : '';
  if (bad.length) {
    add('skills parity', 'FAIL', `${bad.map(([a, s]) => `${a}(drift=${s.drift},missing=${s.missing})`).join('; ')}`);
  } else if (extraneous.length) {
    const detail = extraneous.map((r) => `${r.agent}/${r.name}: ${r.extra.join(', ')}`).join('; ');
    add('skills parity', 'WARN', `${names.length} skills × ${parityRoots.length} agents 内容一致，但副本多了包内没有的文件: ${detail}${excluded}`);
  } else {
    add('skills parity', 'PASS', `${names.length} skills × ${parityRoots.length} agents 全部一致${excluded}`);
  }

  // Same exclusion as parity: the source checkout is not an install target
  // (`INSTALL_ROOTS` never includes `~/xp-gate/skills`), so counting it here
  // made a healthy install warn forever.
  const selfRoots = roots.filter((r) => !r.sourceCheckout);
  const selfMissing = selfRoots.filter((r) => !isFile(path.join(r.dir, 'reinstall-xp-gate', 'SKILL.md')));
  if (selfMissing.length) add('reinstall-xp-gate copy', 'WARN', `以下 agent 未分发: ${selfMissing.map((r) => r.agent).join(', ')}`);
  else add('reinstall-xp-gate copy', 'PASS', `${selfRoots.length} 个 agent 根均已分发`);
}

if (deadRoots.length) {
  add('inactive agent roots', 'WARN', `${deadRoots.length} 个配置目录已判残留（未计入验收）: ${deadRoots.map((r) => `${r.agent}(${r.reason})`).join(', ')}`);
} else {
  add('inactive agent roots', 'PASS', '无残留配置目录');
}

const opencodeRoot = roots.find((r) => r.dir === path.join(HOME, '.config', 'opencode', 'skills'));
const opencodePkg = path.join(HOME, '.config', 'opencode', 'node_modules', '@boyingliu01', 'opencode-plugin', 'package.json');

/**
 * Verdict for one agent plugin against ITS OWN latest release.
 *
 * These used to be compared against the xp-gate CLI version, which only worked
 * while the package versions happened to march in lockstep. Measured
 * 2026-12-01: CLI was 0.41.10 while both plugins were 0.41.51, so the equality
 * check reported two FAILs on a perfectly current install. The plugins do not
 * even depend on the CLI package (their `dependencies` is empty; they peer-dep
 * on the DSH runtime), so their version numbers are independent by design.
 *
 * The question worth asking is "is this plugin behind its own newest release",
 * not "does it equal an unrelated package's version".
 */
/** Compare against the plugin's OWN latest release -- see lib/pluginverdict.mjs. */
function pluginVerdict(label, installed, pkgName) {
  const looked = quick ? { version: '', error: '' } : npmLatestDetail(pkgName);
  return decidePlugin({ label, installed, latest: looked.version, pkgName, lookupError: looked.error });
}

if (isFile(opencodePkg)) {
  const v = readJson(opencodePkg)?.version || '';
  const { status, detail } = pluginVerdict('plugin', v, '@boyingliu01/opencode-plugin');
  add('opencode plugin', status, `${detail}; cli ${version}`);
} else if (opencodeRoot) {
  add('opencode plugin', 'WARN', `未安装 ${opencodePkg}（该 agent 的插件能力不可用）`);
} else {
  add('opencode plugin', 'SKIP', '未检测到 OpenCode');
}

const dshBase = path.join(HOME, '.dsh', 'profiles');
const dshHits = [];
if (isDir(dshBase)) {
  for (const entry of fs.readdirSync(dshBase, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(dshBase, entry.name, 'node_modules', '@boyingliu01', 'dsh-plugin-xp-gate', 'package.json');
    if (isFile(file)) dshHits.push({ profile: entry.name, version: readJson(file)?.version || '', file });
  }
}
if (!dshHits.length) add('dsh plugin', 'SKIP', '未检测到 DSH profile 插件');
else {
  const looked = quick ? { version: '', error: '' } : npmLatestDetail('@boyingliu01/dsh-plugin-xp-gate');
  const latest = looked.version;
  const stale = dshHits.filter((h) => latest && cmpVersion(h.version, latest) < 0);
  const listed = dshHits.map((h) => `${h.profile}=${h.version}`).join(', ');
  if (!latest) {
    add('dsh plugin', 'WARN',
      `${listed}；无法确认最新版，未完成比对${looked.error ? `（${looked.error}）` : ''}`);
  } else if (stale.length) {
    add('dsh plugin', 'FAIL', `${listed}；落后于 latest ${latest}`);
  } else {
    add('dsh plugin', 'PASS', `${listed} (latest ${latest}); cli ${version}`);
  }

  // Whether the RUNNING process picked the install up. There is no API for the
  // live version, so this compares when the plugin was written against when the
  // process started -- see lib/pluginload.mjs for what that can and cannot prove.
  const runtime = readRuntimeState({ home: HOME, readFileSync: fs.readFileSync });
  if (runtime.pid) {
    // ONE target, deliberately: `package.json` is what changes with a version.
    // The plugin DIRECTORY's mtime does not -- a pnpm store hardlink keeps the
    // original timestamp -- so measuring the directory instead flipped this
    // verdict for the same pid between two runs (issue #11, measured
    // 2026-12-09: WARN then PASS on pid 1334520).
    const pluginMtime = Math.max(...dshHits.map((h) => {
      try { return fs.statSync(h.file).mtimeMs; } catch { return 0; }
    }));
    const load = pluginLoadVerdict({
      startedAt: runtime.startedAt,
      pluginMtime,
      hmrEnabled: isHmrEnabled(runtime),
    });
    // Both raw values are printed: a verdict nobody can check is a verdict
    // nobody should trust, and these two numbers are all the evidence there is.
    add('dsh plugin loaded', loadStatus(load.verdict),
      `pid ${runtime.pid}: ${load.detail}`
      + `（进程启动 ${formatMs(runtime.startedAt)}，插件 package.json ${formatMs(pluginMtime)}）`);
  } else {
    add('dsh plugin loaded', 'SKIP', '未找到 ~/.dsh/web.pid —— 当前不是 DSH web 会话');
  }
}

if (quick || noCheckTools) {
  // SKIP, not PASS: nothing was compared, and this row must not read as if it
  // had been. `--quick` skips the version comparison; `--no-check-tools` skips
  // existence and version both, which is the stronger claim to give up.
  add('gate tools', 'SKIP', noCheckTools
    ? '--no-check-tools 跳过：未核对门禁工具的存在性与最新版'
    : '--quick 跳过：未比对工具最新版');
} else {
  // Every tool is looked up, binaries included. This flag used to opt the
  // binary rows back in (#14); leaving it out is what let a stale hadolint
  // report PASS, and the verdict itself now lives in `lib/gate-tool-verdict.mjs`.
  const rows = await toolReport({ checkBinaries: true });
  const [rowName, status, detail] = gateToolsVerdict(rows, quick ? null : coveredGateFiles());
  add(rowName, status, detail);
}

/**
 * Did the complexity gate have anything to see in this repository?
 *
 * MEASURED 2026-12-11: `verify --quick` said PASS while Gate 3 said
 * `SKIP (no changed .ts/.js files)` and `lib/tool-upgrade.mjs` had reached CCN
 * 9. A toolchain row that reads "all current" next to a gate that measured
 * nothing is read as "the machine is verified", so the row fails closed instead.
 *
 * The count comes from xp-gate's OWN extension list, read out of the installed
 * `gates/common.ts` (`lib/regressions.mjs`), not from a list this skill
 * maintains -- that is what makes it able to notice a regression: if upstream
 * drops `mjs` again, this count falls to 0 and the row warns, where the deleted
 * `hp-gate.mjs` would still have counted 83 files from its own regex.
 *
 * Zero (or an unreadable list) means "nothing to measure", which is the fact
 * this row has to report; it is not the same as "measured and clean".
 */
function coveredGateFiles() {
  const { gatePattern } = readGatePattern();
  if (!gatePattern) return 0;
  return listFiles(skillRoot).filter((rel) => gatePattern.test(rel)).length;
}

const uninstallBackup = path.join(cfgDir, '.uninstall-backup');
if (isDir(uninstallBackup)) {
  const count = fs.readdirSync(uninstallBackup).length;
  add('uninstall residue', 'FAIL', `${uninstallBackup} 仍有 ${count} 份历史快照`);
} else {
  add('uninstall residue', 'PASS', '无 .uninstall-backup');
}
const skillBackup = path.join(cfgDir, 'backup');
if (isDir(skillBackup)) {
  add('skill backup dir', 'WARN', `${skillBackup} 存在（install-skill 覆盖备份，可人工清理）`);
} else {
  add('skill backup dir', 'PASS', '无覆盖备份残留');
}

if (asJson) {
  console.log(JSON.stringify({ ok: !checks.some((c) => c.status === 'FAIL'), checks }, null, 2));
} else {
  section('验收结果');
  table(['status', 'check', 'detail'], checks.map((c) => [c.status, c.name, c.detail]));
  const fails = checks.filter((c) => c.status === 'FAIL').length;
  const warns = checks.filter((c) => c.status === 'WARN').length;
  console.log(`\n  FAIL=${fails} WARN=${warns} PASS=${checks.filter((c) => c.status === 'PASS').length} SKIP=${checks.filter((c) => c.status === 'SKIP').length}`);
  if (fails === 0) console.log('  结论：静态验收通过；真实提交与 delphi-review 冒烟仍需人工各跑一次。');
  else console.log('  结论：存在 FAIL，按上面 detail 修复后重跑 verify。');
}

// `process.exit()` does not wait for stdout to drain; `--json` is large
// enough that a pipe reader used to receive a truncated document.
process.exitCode = checks.some((c) => c.status === 'FAIL') ? 1 : 0;
