#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  HOME, packageDir, resetPackageDir, runNpm, xp, gitConfig, XP_GATE_SLOW_OP_TIMEOUT_MS,
} from './lib/proc.mjs';
import { discoverSkillRoots, hookTemplateDirs, nativeDelphiAgents } from './lib/agents.mjs';
import { isInstallTarget } from './lib/agent-paths.mjs';
import {
  bundledSkills, planSkillCopies, applySkillCopies, summarizeRows, skillsBackupRoot,
} from './lib/skills.mjs';
import {
  makeRunDir, snapshotConfig, collectBaseline, writeBaseline,
} from './lib/baseline.mjs';
import { toolReport, cmpVersion } from './lib/tools.mjs';
import { upgradeAll } from './lib/tool-upgrade.mjs';
import { npmLatestDetail, OFFICIAL_REGISTRY } from './lib/probes.mjs';
import { defaultSource, syncSelf } from './lib/selfsync.mjs';
import {
  backupThenRemove, hasXpGateMarker, scanSkillResidue, pruneDeadRoots, prunableRoots, deadRootsAfter,
} from './lib/residue.mjs';
import { hashTree, isDir, isFile, rmrf, readJson } from './lib/util.mjs';
import { section, item, table, note } from './lib/report.mjs';
import { enableLatestCache, disableLatestCache } from './lib/latest-cache.mjs';

const skillRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const noUpgradeTools = args.includes('--no-upgrade-tools');
// Skips the CHECK as well as the upgrade -- see stage 3 for the measurement
// that makes the distinction worth its own flag.
const noCheckTools = args.includes('--no-check-tools');
const cleanProjectHooks = args.includes('--clean-project-hooks');
const skipVerify = args.includes('--no-verify');
const noCache = args.includes('--no-cache');
const dryRun = !apply;
const tag = dryRun ? '[dry]' : '[apply]';
const PKG = '@boyingliu01/xp-gate';

/** A full re-verification runs every check in turn: its own, longer budget. */
const VERIFY_TIMEOUT_MS = 600000;

function log(text) {
  console.log(`${tag} ${text}`);
}

function tail(result, max = 400) {
  const text = `${result.stdout || ''}${result.stderr || ''}`.trim();
  return text.length > max ? `...${text.slice(-max)}` : text;
}

function abort(why) {
  console.error(`\n${tag} 中止：${why}`);
  process.exit(1);
}

/** Hooks xp-gate installs into a repo; only these are candidates for cleanup. */
const PROJECT_HOOK_NAMES = ['pre-commit', 'pre-push', 'post-merge', 'post-checkout', 'prepare-commit-msg'];

/** xp-gate hooks in THIS repo's .git/hooks (a bare xp-gate marker is the proof). */
function scanProjectHooks() {
  const hooksDir = path.join(process.cwd(), '.git', 'hooks');
  if (!isDir(hooksDir)) return [];
  return PROJECT_HOOK_NAMES.map((name) => path.join(hooksDir, name)).filter(isXpGateHook);
}

function isXpGateHook(file) {
  if (!isFile(file)) return false;
  try {
    return /xp-gate/i.test(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
}

/** `--force`: rebuild even when the version already matches. */
const force = args.includes('--force');

/**
 * The newest published version, or '' when it cannot be determined.
 *
 * '' means "cannot tell", which must NOT count as "already current": an
 * unreachable registry would otherwise skip the rebuild on a machine that
 * genuinely needs it.
 */
function lookupLatestForRebuild() {
  const r = npmLatestDetail(PKG);
  if (r.error) log(`无法查询 latest（${r.error}）：按需要重装处理`);
  return r.version || '';
}

/**
 * Whether the destructive rebuild has anything to accomplish.
 *
 * Written to be obviously conservative: it takes an explicit version match to
 * skip, and every other state falls through to the full rebuild.
 */
export function needsRebuild({ installedVersion, latestVersion, force }) {
  if (force) return true;
  if (!installedVersion || !latestVersion) return true;
  return cmpVersion(installedVersion, latestVersion) !== 0;
}

section('0/6 基线快照');
let runDir = '';
if (apply) {
  runDir = makeRunDir();
  // Issue #12: the round's cache lives in THIS run directory, so the scripts
  // this reinstall shells out to (`verify`, `audit`) share the answers instead
  // of each paying for them again. Set before any lookup runs.
  process.env.XP_SKILL_RUN_DIR = runDir;
  if (noCache) disableLatestCache();
  else enableLatestCache();
  const copied = snapshotConfig(runDir);
  const baseline = collectBaseline();
  writeBaseline(runDir, baseline);
  log(`run 目录: ${runDir}`);
  log(`快照: ${copied.join(', ') || '(无配置文件)'}`);
  if (!copied.includes('.delphi-config.json')) {
    item('WARN', '没有 .delphi-config.json 快照 —— purge 后 Delphi 外部三席配置会丢失');
  }
} else {
  const baseline = collectBaseline();
  log(`当前 xp-gate ${baseline.xpGate.version || '(未安装)'} @ ${baseline.xpGate.packageDir || 'n/a'}`);
  log(`mode=${baseline.config.mode || 'n/a'} hooksPath=${baseline.config.hooksPath || '(未设置)'}`);
  log(`bundled skills=${baseline.bundledSkills.length} agents=${baseline.agents.length} nativeAgents=${baseline.nativeAgents.length}`);
}

/**
 * Does this round need the destructive rebuild at all? (issue #10)
 *
 * "Reinstall" used to mean unconditional: uninstall --purge, npm uninstall,
 * npm install, install --global, re-dispatch every skill, re-install every
 * plugin. Measured 2026-12-09, that is ~113 s of work whose only purpose is to
 * move a machine from version A to version B -- and when A is already B, every
 * second of it reproduces the state it started from.
 *
 * The decision is deliberately narrow, because `--purge` DELETES the config
 * directory and re-dispatches every skill copy:
 *   - equal versions and no --force  -> skip the destructive stages
 *   - anything else (unknown, older, newer, forced) -> full rebuild
 *
 * Skipping is not "less verification": `verify` still runs at the end and is
 * exactly what reports residue and drift. What is skipped is the rewriting.
 */
const installedVersion = packageDir() ? readJson(path.join(packageDir(), 'package.json'))?.version || '' : '';
const latestVersion = lookupLatestForRebuild();
const rebuild = needsRebuild({ installedVersion, latestVersion, force });
const skipReason = rebuild
  ? ''
  : `已安装 ${installedVersion} 与 latest ${latestVersion} 相同，跳过破坏性重装（--force 可强制全量）`;

const oldPkgDir = packageDir();
const oldNames = bundledSkills(oldPkgDir);
const oldHashes = new Map(oldNames.map((n) => [n, hashTree(path.join(oldPkgDir, 'skills', n))]));
// A source checkout's `skills/` is the PUBLISHED SOURCE, byte-identical to the
// package by construction -- deleting it there removes tracked files from a
// working tree (measured 2026-12-11: 27 files in ~/xp-gate).
const rootsBefore = prunableRoots(discoverSkillRoots());
const residue = scanSkillResidue(rootsBefore, oldHashes);
const templateDirs = hookTemplateDirs(rootsBefore).filter(hasXpGateMarker);
const projectHooks = scanProjectHooks();

section('1/6 卸载旧版 + 清理残留');
if (!rebuild) {
  log(`跳过：${skipReason}`);
} else {
log(`计划: xp-gate uninstall --global --purge --force`);
if (oldPkgDir) {
  log(`旧包: ${oldPkgDir} (${oldNames.length} 个 skills)`);
  log(`skill 残留: ${residue.identical.length} 个与旧包逐字节一致（可删），${residue.modified.length} 个已改动（保留并备份）`);
  for (const r of residue.modified) note(`${r.agent}: ${r.dir} 内容与旧包不同，保留`);
  log(`git-hooks-template 残留: ${templateDirs.length} 个`);
  for (const dir of templateDirs) note(dir);
  const natives = nativeDelphiAgents();
  log(`Qoder 原生 Delphi agent: ${natives.length} 个`);
  for (const file of natives) note(file);
  log(`项目内 xp-gate 钩子: ${projectHooks.length} 个${cleanProjectHooks ? '（--clean-project-hooks 将删除）' : '（默认保留，需 --clean-project-hooks）'}`);
  for (const file of projectHooks) note(file);
} else {
  log('未安装 xp-gate，按全新安装处理');
}

if (apply) {
  const un = xp(['uninstall', '--global', '--purge', '--force'], { timeout: XP_GATE_SLOW_OP_TIMEOUT_MS });
  log(`uninstall 退出码 ${un.status}`);
  if (un.status !== 0) {
    item('WARN', `uninstall 非 0 退出：${tail(un, 600)}`);
    if (!/uninstall|not installed|no .* config/i.test(tail(un, 2000))) {
      log('继续执行清理（卸载失败可能留下未清理项，verify 会复核）');
    }
  }

  for (const r of residue.identical) {
    backupThenRemove(r.dir, runDir, path.join('skills', `${r.agent}-${r.name}`));
  }
  log(`已删除并备份 skill 残留 ${residue.identical.length} 个`);

  for (const dir of templateDirs) {
    if (!isDir(dir)) continue;
    backupThenRemove(dir, runDir, path.join('templates', path.basename(path.dirname(dir)), 'git-hooks-template'));
  }

  for (const file of nativeDelphiAgents()) {
    backupThenRemove(file, runDir, path.join('qoder-agents', path.basename(file)), true);
  }

  if (cleanProjectHooks) {
    for (const file of projectHooks) {
      backupThenRemove(file, runDir, path.join('project-hooks', path.basename(file)), true);
    }
    log(`已删除项目钩子 ${projectHooks.length} 个`);
  }

  // purge 之后这两处应已消失；仍在说明卸载有缺口，先备份再删。
  const cfgDir = path.join(HOME, '.config', 'xp-gate');
  if (isDir(cfgDir)) {
    if (isFile(path.join(cfgDir, 'xp-gate.json'))) {
      backupThenRemove(cfgDir, runDir, 'leftover-config-dir');
      log(`清理 purge 未删除的 ${cfgDir}`);
    } else {
      item('WARN', `${cfgDir} 仍存在且无 xp-gate.json 标记，未删除，请人工确认`);
    }
  }
  const legacyDir = path.join(HOME, '.xp-gate');
  if (isDir(legacyDir)) {
    backupThenRemove(legacyDir, runDir, 'leftover-xp-gate-dir');
    log(`清理 purge 未删除的 ${legacyDir}`);
  }

  const unNpm = runNpm(['uninstall', '-g', PKG], { stdio: 'inherit', timeout: XP_GATE_SLOW_OP_TIMEOUT_MS });
  log(`npm uninstall -g 退出码 ${unNpm.status}`);
  resetPackageDir();
  if (oldPkgDir && isDir(oldPkgDir)) {
    rmrf(oldPkgDir);
    log(`npm 未删净，手动移除 ${oldPkgDir}`);
  }
}

}

section('2/6 安装最新版');
log(rebuild ? `npm install -g ${PKG}@latest` : `跳过：${skipReason}`);
if (apply && rebuild) {
  const snapDelphi = path.join(runDir, '.delphi-config.json');
  if (isFile(snapDelphi)) {
    const dest = path.join(HOME, '.config', 'xp-gate', '.delphi-config.json');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(snapDelphi, dest);
    log(`先恢复 ${dest}（init 依赖其中的 channels 决定是否部署原生 agent）`);
  }

  // Install from the OFFICIAL registry, not whatever `~/.npmrc` points at. A
  // mirror that has not synced the newest release would otherwise make
  // `@latest` install the previous version while reporting success -- measured
  // 2026-11-27, when 0.39.0 existed upstream but npmmirror still served 0.38.126.
  const latest = String(runNpm(['view', PKG, 'version', `--registry=${OFFICIAL_REGISTRY}`, '--prefer-online'], { timeout: 60000 }).stdout || '').trim();
  if (latest) log(`官方源 latest = ${latest}`);

  const inst = runNpm(
    ['install', '-g', `${PKG}@latest`, `--registry=${OFFICIAL_REGISTRY}`],
    { stdio: 'inherit', timeout: 900000 }
  );
  log(`npm install 退出码 ${inst.status}`);
  if (inst.status !== 0) abort('npm 安装最新版失败，旧版已被卸载；.delphi-config.json 在 ' + path.join(runDir, '.delphi-config.json'));
  resetPackageDir();

  const pkg = packageDir();
  const version = pkg ? JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version : '(未知)';
  log(`已安装 ${version} @ ${pkg}`);
  if (latest && version !== latest) item('WARN', `安装版本 ${version} 与 registry latest ${latest} 不一致`);

  const init = xp(['install', '--global'], { timeout: 900000 });
  log(`xp-gate install --global 退出码 ${init.status}（该命令恒返回 0，正确性由 verify 判定）`);
  if (init.status !== 0) log(tail(init, 800));

  const hooks = xp(['update-hooks', '--global'], { timeout: XP_GATE_SLOW_OP_TIMEOUT_MS });
  log(`xp-gate update-hooks --global 退出码 ${hooks.status}`);
  if (hooks.status !== 0) log(tail(hooks, 600));
}

section('3/6 依赖工具');
/**
 * `--no-check-tools`: skip this stage's `toolReport` entirely.
 *
 * MEASURED 2026-12-17 (load 0.32-0.84, three samples): the CHECK is the
 * expensive half of this stage, not the upgrade.
 *
 *   cold `toolReport({checkBinaries: true})`   11.57 / 10.27 s  (7 network queries)
 *   the same call with the run cache warm       4.2 s            (local probes only)
 *   `upgradeAll` over a toolchain already current, dry    1 ms
 *
 * The upgrade costs 1 ms because every lookup it needs was already written into
 * the run cache by the check that ran immediately before it. So
 * `--no-upgrade-tools` -- the flag this skill shipped in 2.2.0 -- skipped the
 * FREE step while leaving the 10-second one running; `--no-check-tools` is what
 * skips the paid one. Across this stage and the closing verify it is worth about
 * 14-16 s.
 *
 * WHAT IS GIVEN UP, chosen deliberately: without `toolReport` there is no
 * `missing` row, and the closing `verify` gets `--no-check-tools` too, so its
 * `gate tools` row reports SKIP instead of FAIL. `xp-gate doctor` still probes
 * every tool, but `doctor-tool-checks.js` grades an absent tool `WARN`, never
 * `FAIL` -- so a missing gate tool no longer fails a reinstall. That is the
 * price of this flag; use it when the toolchain is known good and the network
 * is the thing being avoided.
 */
const toolRows = noCheckTools ? [] : await toolReport({ checkBinaries: true });
if (noCheckTools) {
  item('WARN', '已跳过门禁工具的检查与升级（--no-check-tools）：未核对存在性，也未查询最新版；收尾 verify 的 gate tools 行同样为 SKIP');
} else {
  // Every tool's newest version is looked up, binaries included. `--check-binaries`
  // used to opt that in because a binary's newest version was labelled advisory
  // (issue #14); it is now the default, and the flag only exists as the documented
  // way to say it out loud.
  table(
    ['tool', 'kind', 'installed', 'latest', 'status', 'interpreter'],
    toolRows.map((r) => [
      r.name,
      r.kind,
      r.present ? r.version || '?' : '(missing)',
      r.latest || '?',
      r.status,
      // ISSUE #7: the interpreter the gate actually runs this tool under. It is
      // routinely NOT the first `python` on PATH, and an upgrade aimed at the
      // wrong one reports success while changing nothing.
      (r.interpreter || '').replace(HOME, '~'),
    ])
  );
  // A split install (two interpreters, two versions) is a real defect the old
  // report could not express: it silently picked one and called the tool current.
  for (const r of toolRows.filter((row) => row.versionConflict)) item('WARN', `${r.name}: ${r.versionConflict}`);
  const missing = toolRows.filter((r) => r.status === 'missing');
  const unverified = toolRows.filter((r) => r.status === 'unverified');
  const advisory = toolRows.filter((r) => r.status === 'advisory');
  if (missing.length) item('FAIL', `缺失 ${missing.length} 个: ${missing.map((r) => r.name).join(', ')}（运行 xp-gate install-tools 或手工安装）`);
  if (unverified.length) {
    // Issue #8: name the actual reason when the probe could report one -- "quota
    // exhausted, resets at 18:12" and "network unreachable" are different facts.
    const why = unverified.map((r) => `${r.name}${r.latestReason ? `（${r.latestReason}）` : ''}`).join('; ');
    item('WARN', `无法判定最新版 ${unverified.length} 个：${why}`);
  }
  if (advisory.length) {
    // Only reachable for a tool this skill has no release layout for (jq). It is
    // advisory about INSTALLING, not about being current: the upgrade pass below
    // still looks its version up and reports it.
    item('INFO', `advisory（本 skill 不自动安装，仅报告）: ${advisory.map((r) => r.name).join(', ')}`);
  }
}
/**
 * Stage 3's second half: bring every tool to the newest reachable release.
 *
 * WHY THIS IS UNCONDITIONAL (reversed 2026-12-11)
 * -----------------------------------------------
 * "Reinstall leaves the gate tools on their newest release" is a requirement of
 * this skill, and it used to hold. A performance round made the upgrade opt-in
 * (`--upgrade-tools`) after measuring the DOWNLOAD of one release at 206 s, so
 * a default reinstall stopped upgrading anything -- which is why reinstalls got
 * faster, and not because the expensive step was optimised. See
 * `lib/tool-upgrade.mjs` for the measurement that was misread.
 *
 * A tool that cannot be upgraded right now is reported and does not abort the
 * run: the old version still works, and Gate 7 runs whatever is installed.
 */
async function upgradeStage({ apply, rows }) {
  // Already reported once at the top of stage 3; a second line here would read
  // as two separate problems when it is one decision.
  if (noCheckTools) return [];
  if (noUpgradeTools) {
    item('WARN', '已跳过依赖工具升级（--no-upgrade-tools）：本次重装后工具可能不是最新版');
    return [];
  }
  // `dryRun` is passed through so the plan is measured without anything being
  // downloaded: this script's default mode changes nothing, and a "check" that
  // fetched a 56 MB release would make the safe mode the expensive one.
  const results = await upgradeAll(rows, { dryRun: !apply });
  reportUpgrades(results, apply);
  return results;
}

/**
 * Stage 3's report, once every tool has been checked.
 *
 * Kept apart from the upgrade loop so the decision ("skip" vs "run") and the
 * wording of its consequence are in different functions: "nothing was
 * upgraded" and "nothing NEEDED upgrading" must not print the same sentence.
 */
function reportUpgrades(results, apply) {
  const say = { upgraded: upgradedLine, failed: failedLine, planned: plannedLine, 'not-upgradable': skippedLine };
  for (const r of results) say[r.status]?.(r);
  const count = (status) => results.filter((r) => r.status === status).length;
  // The counts name what HAPPENED. A dry-run reaches `current`/`failed` the same
  // way a real run does; only `upgraded` vs `planned` differs, and saying
  // "会升级 N 个" by subtracting `current` would count a failed lookup as a
  // planned upgrade.
  log(apply
    ? `依赖工具：${count('upgraded')} 个已升级，${count('current')} 个已是最新，${count('failed')} 个未升级（见上方 WARN）`
    : `依赖工具：dry-run 不升级；实际执行会升级 ${count('planned')} 个，${count('current')} 个已是最新，${count('failed')} 个无法判定最新版`);
}

/** One line per outcome that is worth a line; `current` says nothing. */
function upgradedLine(r) {
  log(`已升级 ${r.name} ${r.from} → ${r.to}`);
}

/** A tool this skill cannot upgrade at all (npx belongs to node). */
function skippedLine(r) {
  log(`${r.name}: 不升级（${r.reason}）`);
}

/** What a dry-run would upgrade. Never worded as if it had happened. */
function plannedLine(r) {
  log(`将升级 ${r.name} ${r.from} → ${r.to}`);
}

/**
 * A tool that was checked and could not be upgraded.
 *
 * A WARN, not a FAIL: the old version still works and the reinstall itself
 * succeeded, but a silent pass here would be the same lie as reporting a
 * failed lookup as "current".
 */
function failedLine(r) {
  item('WARN', `${r.name} 未升级到 ${r.to || '最新版'}：${r.reason || `安装器退出码 ${r.code}`}`);
}

await upgradeStage({ apply, rows: toolRows });

section('4/6 分发 skills');
if (apply && !rebuild) {
  // Skipping the redistribution is the point of `rebuild === false`: the copies
  // already match the package, and `verify` at the end is what proves it. The
  // table below is not printed because nothing was planned or applied.
  log(`跳过：${skipReason}`);
} else if (apply) {
  const pkg = packageDir();
  const allRoots = discoverSkillRoots();
  const roots = allRoots.filter(isInstallTarget);
  const installDirs = new Set(roots.map((r) => r.dir));
  const { names } = planSkillCopies(pkg, roots);
  // `xp-gate install-skill` has no --agents option (only --verbose/--force), so
  // it writes to whichever roots IT knows about -- measured 2026-12-09 it had
  // re-created ~/.trae and ~/xp-gate/skills. `pruneDeadRoots` below removes the
  // copies it leaves outside the install set; that is what keeps the two views
  // from drifting apart.
  for (const name of names) {
    const r = xp(['install-skill', name, '--force'], { timeout: 240000 });
    log(`install-skill ${name} → 退出码 ${r.status}${r.status === 0 ? '' : ` (${tail(r, 200)})`}`);
  }

  const plan = planSkillCopies(pkg, roots);
  const pending = plan.rows.filter((row) => row.state !== 'ok');
  const touched = applySkillCopies(pending, { backupRoot: skillsBackupRoot(), dryRun: false });
  const summary = summarizeRows(planSkillCopies(pkg, roots).rows);
  table(['agent', 'total', 'ok', 'drift', 'missing'], [...summary.entries()].map(([a, s]) => [a, s.total, s.ok, s.drift, s.missing]));
  log(`直接补齐 ${touched.length} 个副本（漂移副本已备份到 ${skillsBackupRoot()}）`);

  // Rescanned AFTER `install-skill`: the CLI creates roots it knows about
  // whether or not they existed a moment ago, and a root that was not in the
  // pre-scan can never be pruned (measured 2026-12-12: `~/.claude/skills` came
  // back with twelve copies the run after it was emptied).
  const deadRoots = deadRootsAfter(discoverSkillRoots(), installDirs);
  const pruned = pruneDeadRoots(pkg, deadRoots);
  if (deadRoots.length) {
    log(`已跳过 ${deadRoots.length} 个残留配置目录，并清掉 ${pruned} 个被 CLI 误写入的副本`);
    for (const r of deadRoots) note(`${r.agent}: ${r.reason}`);
  }

  const selfRes = syncSelf({ source: defaultSource(skillRoot), roots, dryRun: false });
  log(`reinstall-xp-gate 同步: ${selfRes.filter((r) => r.state === 'new' || r.state === 'update').length} 个副本更新`);
} else {
  const pkg = packageDir();
  const allRoots = discoverSkillRoots();
  const roots = allRoots.filter(isInstallTarget);
  if (!rebuild) note(`实际执行时将跳过 skill 分发：${skipReason}`);
  const { rows } = planSkillCopies(pkg, roots);
  const summary = summarizeRows(rows);
  table(['agent', 'total', 'ok', 'drift', 'missing'], [...summary.entries()].map(([a, s]) => [a, s.total, s.ok, s.drift, s.missing]));
  // Same helper as the apply path, for the same reason: match on the directory
  // path, never on object identity, so the two views cannot drift apart.
  const deadRoots = deadRootsAfter(allRoots, new Set(roots.map((r) => r.dir)));
  if (deadRoots.length) {
    note('以下目录不会分发，实际执行时还会清掉其中被 install-skill 误写入的副本：');
    for (const r of deadRoots) note(`${r.agent}: ${r.reason} (${r.dir})`);
  }
  log('dry-run 未执行 install-skill / 直拷');
}

section('5/6 插件与钩子（静态检查）');
console.log(`  core.hooksPath: ${gitConfig('core.hooksPath') || '(未设置)'}`);
for (const [label, file] of [
  ['OpenCode plugin', path.join(HOME, '.config', 'opencode', 'node_modules', '@boyingliu01', 'opencode-plugin', 'package.json')],
  ['DSH plugin', path.join(HOME, '.dsh', 'profiles', 'web', 'node_modules', '@boyingliu01', 'dsh-plugin-xp-gate', 'package.json')],
]) {
  if (!isFile(file)) {
    console.log(`  ${label}: 未安装`);
    continue;
  }
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8')).version;
    console.log(`  ${label}: ${v} (${file})`);
  } catch {
    console.log(`  ${label}: package.json 不可解析 (${file})`);
  }
}

section('6/6 验收');
if (skipVerify) {
  log('已跳过 verify（--no-verify）');
} else if (apply) {
  const verify = path.join(skillRoot, 'scripts', 'verify.mjs');
  // Issue #15: stage 0 already ran doctor, and it is part of the baseline this
  // run wrote. Handing it to verify removes one doctor subprocess (3.8-6.7 s)
  // from every `--apply` without weakening a single judgement -- the same
  // evidence is examined, it was just collected once.
  const snapshot = path.join(runDir, 'baseline.json');
  const reuse = isFile(snapshot) ? ['--doctor-from', snapshot] : [];
  if (!reuse.length) log('没有 baseline.json，收尾 verify 将自行运行 doctor');
  // The closing verify must not re-buy what this run chose not to check: it
  // would otherwise run its own `toolReport` and pay the seven lookups again --
  // they are only free when THIS stage is what put them in the run cache.
  if (noCheckTools) reuse.push('--no-check-tools');
  const r = spawnSync(process.execPath, [verify, ...reuse], { stdio: 'inherit', timeout: VERIFY_TIMEOUT_MS });
  log(`verify 退出码 ${r.status}`);
  if (r.status !== 0) process.exit(r.status ?? 1);
} else {
  log(`dry-run：实际执行后会运行 node "${path.join(skillRoot, 'scripts', 'verify.mjs')}"`);
}

if (!apply) {
  console.log('\n当前为 dry-run。确认无误后加 --apply 执行（依赖工具会自动升级到最新版；');
  console.log('加 --no-check-tools 可连检查一起跳过，省约 14-16 s 的网络与本地探测）。');
}
if (apply && !rebuild) {
  console.log('\n本次未做破坏性重装（版本已是最新）。配置目录里的残留与手工改动因此原样保留；');
  console.log('要让它们回到发布版，加 --force 做一次全量重装。');
}
