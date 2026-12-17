/**
 * The mutation table: one entry per property the suite must actually prove.
 *
 * Kept in its own module so it can be imported without running the mutator.
 * MEASURED, and it is why this file exists: refactoring `util.mjs` into
 * `fs-tree.mjs` and moving `cmpVersion` to `version.mjs` left eight entries
 * whose anchor text no longer existed in the file they named. The mutator
 * printed "[skip] anchor not found" for each, then reported "every mutated
 * defect was caught" and exited 0 -- so a refactor could delete eight of
 * nineteen property checks and make the gate look healthier than before.
 *
 * `tests/mutation-anchors.test.mjs` now reads this table and fails when an
 * anchor is gone, which turns that silent decay into a red build.
 */

/**
 * Each mutation: file, an exact substring to replace, its replacement, and the
 * behaviour that breaking it should cost.
 */
export const MUTATIONS = [
  {
    name: "an installer exit code is ignored",
    file: 'scripts/lib/tool-upgrade.mjs',
    from: "    const code = (deps.upgradeTool || upgradeTool)({ ...row, latest }, { log: deps.log || say });\n    return { ok: code === 0, code };",
    to: "    (deps.upgradeTool || upgradeTool)({ ...row, latest }, { log: deps.log || say });\n    return { ok: true, code: 0 };",
    breaks: "a failed upgrade is reported as upgraded -- the reinstall claims a tool is current when it is not",
  },
  {
    name: "a failed lookup counts as current",
    file: 'scripts/lib/tool-upgrade.mjs',
    from: "  if (found.version) return null;\n  const status = NOT_UPGRADABLE[row.kind] ? 'not-upgradable' : 'failed';",
    to: "  if (!found.version) return null;\n  const status = NOT_UPGRADABLE[row.kind] ? 'not-upgradable' : 'failed';",
    breaks: "a tool whose newest version could not be fetched is certified current on a failed call",
  },
  {
    name: "a behind binary installs nothing",
    file: 'scripts/lib/tool-upgrade.mjs',
    from: "  const behind = found.version && cmpVersion(installedVersion(row), found.version) < 0;",
    to: "  const behind = found.version && cmpVersion(installedVersion(row), found.version) <= 0;",
    breaks: "a current binary is planned/upgraded on every run, re-downloading a 56 MB asset for nothing",
  },
  {
    name: "the installer gets the parsed version instead of the release tag",
    file: 'scripts/lib/tool-upgrade.mjs',
    from: "  const done = await runInstaller(row, found.raw || found.version, deps);",
    to: "  const done = await runInstaller(row, found.version, deps);",
    breaks: "the download URL loses its `v` prefix and 404s, reported as a network failure",
  },
  {
    name: "a dry-run installs anyway",
    file: 'scripts/lib/tool-upgrade.mjs',
    from: "  return deps.dryRun ? { name: row.name, status: 'planned', from: row.version, to: found.version, ok: true } : null;",
    to: "  return null;",
    breaks: "the default (dry-run) mode downloads and replaces binaries, so 'what would you do' changes the machine",
  },
  {
    name: "a dry-run claims the upgrade happened",
    file: 'scripts/lib/tool-upgrade.mjs',
    from: "  return deps.dryRun ? { name: row.name, status: 'planned', from: row.version, to: found.version, ok: true } : null;",
    to: "  return { name: row.name, status: 'upgraded', from: row.version, to: found.version, ok: true };",
    breaks: "a run that changed nothing reports upgrades it never made",
  },
  {
    name: "a binary's raw banner is compared as a version",
    file: 'scripts/lib/tool-upgrade.mjs',
    from: "  return row.kind === 'binary' ? semverOf(row.version) || row.version : row.version;",
    to: "  return row.version;",
    breaks: "'gitleaks version 8.30.1' never parses, so every binary reads as behind and is re-downloaded",
  },
  {
    name: "the tool report reads advisory as nothing to say",
    file: 'scripts/lib/gate-tool-verdict.mjs',
    from: "  if (behind.length) return ['gate tools', 'WARN', `落后: ${behind.map(behindText).join(', ')}`];",
    to: "  if (behind.some((r) => !r.advisory)) return ['gate tools', 'WARN', `落后: ${behind.filter((r) => !r.advisory).map(behindText).join(', ')}`];",
    breaks: "an outdated hadolint is PASS on a row that prints '2.15.1 -> 2.16.1' (the silent pass of 2026-12-11)",
  },
  {
    name: "a complexity check that scanned nothing reports PASS",
    file: 'scripts/lib/gate-tool-verdict.mjs',
    from: "  if (!coveredFiles) return blindVerdict(rows);",
    to: "  if (coveredFiles === -1) return blindVerdict(rows);",
    breaks: "verify says PASS while Gate 3 skipped every .mjs file in the repository",
  },
  {
    name: "the upgrade is skipped by default",
    file: 'scripts/reinstall.mjs',
    from: "  if (noUpgradeTools) {",
    to: "  if (!apply || noUpgradeTools) {",
    breaks: "'reinstall leaves the tools current' -- the exact regression this release reverses",
  },
  {
    name: "the check runs even when --no-check-tools is given",
    file: 'scripts/reinstall.mjs',
    from: "const toolRows = noCheckTools ? [] : await toolReport({ checkBinaries: true });",
    to: "const toolRows = await toolReport({ checkBinaries: true });",
    breaks: "the flag costs the same 10 s and seven network queries it exists to save (measured 2026-12-17)",
  },
  {
    name: "the closing verify re-buys the lookups",
    file: 'scripts/reinstall.mjs',
    from: "  if (noCheckTools) reuse.push('--no-check-tools');",
    to: "",
    breaks: "verify runs its own toolReport and pays the seven queries again -- the cost moves instead of going",
  },
  {
    name: "dead roots come from the scan taken before install-skill ran",
    file: 'scripts/lib/residue.mjs',
    from: "  return prunableRoots(rootsNow.filter((root) => !installDirs.has(root.dir)));",
    to: "  return prunableRoots(rootsNow.filter((root) => false));",
    breaks: "a root the CLI creates mid-run is never pruned, so a dead agent gets twelve skill copies on every reinstall (measured 2026-12-12)",
  },
  {
    name: "a source checkout is pruned as residue",
    file: 'scripts/lib/residue.mjs',
    from: "  return roots.filter((root) => !root.sourceCheckout);",
    to: "  return roots;",
    breaks: "reinstall deletes TRACKED skill files from the upstream checkout -- measured 2026-12-11: 27 files gone from ~/xp-gate",
  },
  {
    name: "an emptied agent root is left behind",
    file: 'scripts/lib/residue.mjs',
    from: "  removeIfEmpty(root.dir, remove);",
    to: "",
    breaks: "an empty skills root survives the prune and doctor reports every bundled skill missing for an agent that is not installed (measured 2026-12-11: 12 FAILs)",
  },
  {
    name: "the release tag is dropped before the download URL is built",
    file: 'scripts/lib/probes.mjs',
    from: "return { version: outcome.version, reason: outcome.reason, channel: outcome.channel, raw: outcome.raw || '', cached: false };",
    to: "return { version: outcome.version, reason: outcome.reason, channel: outcome.channel, cached: false };",
    breaks: "every binary download URL loses its `v` prefix and 404s, reported as a network failure (measured 2026-12-11)",
  },
  {
    name: 'hashTree ignores filenames',
    file: 'scripts/lib/fs-tree.mjs',
    from: "    h.update(rel);\n    h.update('\\0');",
    to: "    h.update('\\0');",
    breaks: 'a renamed file hashes the same as the original, so drift is invisible',
  },
  {
    name: 'hasXpGateMarker always true',
    file: 'scripts/lib/residue.mjs',
    from: '    return XP_GATE_MARKER.test(fs.readFileSync(abs, \'utf8\'));',
    to: '    return true;',
    breaks: 'any directory looks like ours, so unrelated user dirs get deleted',
  },
  {
    name: 'backupThenRemove skips the backup',
    file: 'scripts/lib/residue.mjs',
    from: '  else fs.cpSync(abs, dest, { recursive: true, force: true });',
    to: '  else fs.mkdirSync(dest, { recursive: true });',
    breaks: 'the original is deleted with no copy kept -- unrecoverable data loss',
  },
  {
    name: 'scanSkillResidue treats every copy as identical',
    file: 'scripts/lib/residue.mjs',
    from: '    same: hashFn(dir) === oldHashes.get(entry.name),',
    to: '    same: true,',
    breaks: "user-edited skills are queued for deletion",
  },
  {
    name: 'classifyCopy hashes skills the user wrote',
    file: 'scripts/lib/residue.mjs',
    from: '  if (!entry.isDirectory() || !oldHashes.has(entry.name)) return null;',
    to: '  if (!entry.isDirectory()) return null;\n  if (!oldHashes.has(entry.name)) return { same: false, row: {} };',
    breaks: 'a user skill absent from the old package is reported as residue of ours',
  },
  {
    name: 'pruneDeadRoots drops the hash comparison',
    file: 'scripts/lib/residue.mjs',
    from: '  return isDir(dest) && hashFn(dest) === expected;',
    to: '  return isDir(dest);',
    breaks: 'every copy is deleted, including ones the user edited',
  },
  {
    name: 'sameTree compares existence instead of content',
    file: 'scripts/lib/fs-tree.mjs',
    from: '  return hashTree(a) === hashTree(b);',
    to: '  return true;',
    breaks: 'drifted skill copies report as up to date',
  },
  {
    name: 'copyTree leaves stale files behind',
    file: 'scripts/lib/fs-tree.mjs',
    from: '  rmrf(dest);',
    to: '  ;',
    breaks: 'files removed from the package survive in every agent copy forever',
  },
  {
    name: 'cmpVersion compares the first component only',
    file: 'scripts/lib/version.mjs',
    from: '    const delta = (pa[i] || 0) - (pb[i] || 0);\n    if (delta !== 0) return Math.sign(delta);',
    to: '    const delta = (pa[i] || 0) - (pb[i] || 0);\n    if (i > 0) return 0;\n    if (delta !== 0) return Math.sign(delta);',
    breaks: '1.0.1 vs 1.0.0 compares equal, so a patch upgrade never fires',
  },
  {
    name: 'cmpVersion compares versions as strings',
    file: 'scripts/lib/version.mjs',
    from: '    const delta = (pa[i] || 0) - (pb[i] || 0);',
    to: '    const delta = pa[i] === pb[i] ? 0 : String(pa[i]).localeCompare(String(pb[i]));',
    breaks: '"1.10" ranks below "1.9", so the upgrade never fires for double-digit minors',
  },
  {
    name: 'a Gate 3 SKIP is read as a measurement',
    file: 'scripts/lib/gate3-full-tree.mjs',
    from: "  const measured = status === 'passed' || status === 'blocked';",
    to: "  const measured = true;",
    breaks: 'a complexity gate that found no gradable file certifies the whole tree as scanned',
  },
  {
    name: 'the run tally answers for Gate 3',
    file: 'scripts/lib/gate3-full-tree.mjs',
    from: '  return NEXT_HEADING.test(line) || TALLY.test(line);',
    to: '  return NEXT_HEADING.test(line);',
    breaks: "`xp-gate check --all] 10 passed` leaks into Gate 3's section, so a gate that printed no verdict reads as a pass",
  },
  {
    name: 'colour codes hide the end of the section',
    file: 'scripts/lib/gate3-full-tree.mjs',
    from: "  return String(text || '').replace(/\\u001b\\[[0-9;]*m/g, '');",
    to: "  return String(text || '');",
    breaks: 'a painted next-gate heading is not recognised, so another gate SKIP is read as Gate 3\'s verdict',
  },
  {
    name: 'verdictOf reads a clean Gate 2 run as broken',
    file: 'scripts/lib/verdict.mjs',
    from: "  if (/Found 0 clones/i.test(text)) return 'passed';",
    to: '',
    breaks: 'the audit reports a failure on a clean tree and is ignored from then on',
  },
  {
    name: 'summarize ignores the invalid-control state',
    file: 'scripts/lib/gatecheck.mjs',
    from: '    pass: invalid.length === 0 && judged.every((r) => r.ok),',
    to: '    pass: judged.every((r) => r.ok),',
    breaks: 'an audit that measured nothing still reports a pass',
  },
  {
    name: 'pruneBackups caps the whole directory instead of each agent',
    file: 'scripts/lib/backups.mjs',
    from: '  const doomed = [...groupByLabel(root).values()].flatMap((names) => names.slice(keep));',
    to: '  const doomed = stampedNames(root).slice(keep);',
    breaks: 'one install run backs up all 9 agents at once, so 6 are deleted instantly and cannot be rolled back',
  },
  {
    name: 'pruneBackups keeps the oldest stamps',
    file: 'scripts/lib/backups.mjs',
    from: 'names.sort((a, b) => STAMP_TAIL(b).localeCompare(STAMP_TAIL(a)))',
    to: 'names.sort((a, b) => STAMP_TAIL(a).localeCompare(STAMP_TAIL(b)))',
    breaks: 'the most recent install is discarded and the stale copies survive',
  },
  {
    name: 'stampedNames accepts any directory',
    file: 'scripts/lib/backups.mjs',
    from: "    .filter((d) => d.isDirectory() && STAMPED.test(d.name))",
    to: "    .filter((d) => d.isDirectory())",
    breaks: "an operator's own directory under the backup root is deleted without warning",
  },
  {
    name: 'regression probe inverts its verdict',
    file: 'scripts/lib/regressions.mjs',
    from: '  return !exts.some((ext) => gatePattern.test(`a.${ext}`));',
    to: '  return exts.some((ext) => gatePattern.test(`a.${ext}`));',
    breaks: 'a fixed upstream #732 is reported as still broken, and a live blind spot as fixed',
  },
];
