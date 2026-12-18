# Changelog

All notable changes to this skill are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning is [Semantic Versioning](https://semver.org/).

## [2.5.1] - 2026-12-18

### Fixed

- **`upgradeChecked` ignored the injected `upgradeLatestFor` seam.** It called
  the module-level function directly instead of the resolved bag's, so every
  injected lookup was bypassed and the real npm/pip/GitHub sources were hit --
  two tests failed against the live network (`jscpd` answered 5.4.4 while the
  test stub said 5.4.3) and `upgradeAll`'s merged seams were silently dropped
  one layer down, the exact regression `resolveDeps` was written to prevent.
  Now the resolved bag's seam runs, with its own default standing in when no
  caller injected one. Validated 2026-12-18: 452/452 tests, 35/35 mutations
  killed, full-tree Gate 3 PASSED.

## [2.5.0] - 2026-12-17

### Added

- **`--no-check-tools`: skip the check, not just the upgrade.** The flag this
  skill already had (`--no-upgrade-tools`, 2.2.0) was skipping the FREE step.
  MEASURED 2026-12-17 on this machine (load 0.32-0.84, three samples), splitting
  stage 3 inside one process against one run cache:

  | what | cost |
  |---|---|
  | cold `toolReport({checkBinaries: true})` | **11.57 / 10.27 s**, 7 network queries |
  | the same call with the run cache warm | 4.2 s (local probes only) |
  | `upgradeAll` over a toolchain already current, dry | **1 ms** |

  The upgrade costs 1 ms because every lookup it needs was already written into
  the run cache by the check that ran immediately before it -- so the older flag
  left the ten-second half running and stopped the one that cost nothing. The
  seven queries are `npm:jscpd`, `pip:{lizard,checkov,semgrep}` and
  `github:{hadolint,gitleaks,jqlang/jq}` (`npx` rides with node).

  The flag skips `toolReport` in stage 3 **and** passes itself to the closing
  `verify`; without that second half the cost would only move, because a stage 3
  that never queries leaves nothing in the cache for verify to hit. Worth about
  **14-16 s** across the two. The dry-run hint names it, because a flag nobody
  is told about at the moment they choose how to run is not a flag.

  **The price, chosen deliberately:** no `toolRows` means no `missing` row, and
  `verify`'s `gate tools` reports SKIP rather than FAIL. `xp-gate doctor` still
  probes every tool, but upstream `doctor-tool-checks.js` grades an absent tool
  `WARN`, never `FAIL` -- so a missing gate tool no longer fails a reinstall.
  `--no-upgrade-tools` remains the slower option that keeps that FAIL.

- **`verify --no-check-tools`** on its own: `gate tools` reports SKIP instead of
  comparing. SKIP, not PASS -- nothing was compared, and the row must not read
  as if it had been.

## [2.4.0] - 2026-12-17

### Removed

- **`scripts/hp-gate.mjs`, `scripts/lib/ccn.mjs` and `tests/ccn.test.mjs` — the
  duplicate complexity gate.** `hp-gate.mjs` ran lizard over this repository's
  `.mjs`/`.cjs` at CCN 5 with its own CSV parser and its own extension list,
  because xp-gate#732 made Gate 3 skip those files (measured: the same code as
  `src/a.js` was checked, renamed `src/a.mjs` and it was skipped while reporting
  a pass). Upstream fixed #732 in 0.41.108 — `LIZARD_EXTENSIONS` now begins
  `mjs|cjs|mts|cts`, re-read from the live install for this change — so the same
  tool at the same threshold over the same files was a second implementation, not
  a second opinion. The CCN lessons it carried go with it: `scanBroken` becomes
  `measured` (see below), and lizard's CSV column order is upstream's parser to
  get right, not a rule this repository has to keep re-learning.

### Changed

- **Whole-tree complexity now runs xp-gate's own Gate 3.** New
  `scripts/full-tree.mjs` (`npm run full-tree`) runs `xp-gate check --all` and
  judges only Gate 3's section, sliced out by `lib/gate3-full-tree.mjs`. There is no
  "one gate, whole tree" switch — `check --gates 3` is diff scope (empty on a
  clean tree) and `gate-3 --all` parses `--all` as a path — so the whole report is
  read and the rest is discarded. `check --all` is report-only and exits 0
  whatever the gates said, and a Gate 3 with no gradable file prints `SKIPPED`,
  which reads exactly like a pass: so the verdict comes from the transcript.
  `PASSED`/`BLOCKED` are measurements; `SKIPPED`, a missing Gate 3 section, a
  timeout and a spawn failure are all "measured nothing" and fail. The section
  ends at the next `━━━ Gate N` heading or at the `[xp-gate check` tally — that
  tally says `10 passed`, and letting it in would let the run answer for a gate
  that printed no verdict.
- **`audit`'s third layer reads that report instead of hp-gate's JSON**, and its
  `--json` key is now `complexity` (was `blindSpot`).
- **`verify`'s `coveredGateFiles` counts files against the extension list read
  from the live `gates/common.ts`**, not against a regex this skill maintains. An
  upstream regression now drops the count to 0 and the `gate tools` row warns,
  where hp-gate would still have counted 83 files from its own list and said
  nothing was wrong. It also no longer spawns a subprocess, so `verify --quick`
  lost one.
- **`check.mjs` tiers**: `lib` runs `full-tree.mjs`; `entry` and `full` get the
  same scan from `audit --gates` (layer 3) rather than running it twice — the
  same answer twice is not more verification. CI's `hp-gate` job became a
  `full-tree` job, which installs xp-gate and runs the same script.
- **The gray box's Gate 3 case plants `src/complex.mjs`, not `.js`.** Planting
  `.js` proved the harness while leaving the case #732 actually broke untested;
  now a blind Gate 3 fails the audit instead of passing it.
- **Cost, measured 2026-12-17 (load 0.7–1.2, three samples):** `full-tree`
  16–26 s against hp-gate's 4.5 s, and `audit --gates` 25–28 s against ~5 s. The
  scan is slower because it now runs the real gate, and therefore its whole
  report. That is the price of not keeping a second implementation, and it is
  recorded rather than hidden.

## [2.3.0] - 2026-12-15

### Added

- **`scripts/lib/cross-egress.mjs`: every registry lookup is now corrected for a
  broken egress proxy.** Measured 2026-12-15 on this machine, ABBA with ten calls
  per arm: with the proxy variables removed, `gh api` answered 10/10; inheriting
  them, 2/10. `curl` to the same URL: 0/8 proxied, 8/8 direct. `pip index` and
  `npm view` inherited the same broken route.

  The proxy completes TCP and answers `CONNECT 200`, then drops the TLS handshake
  (`curl: (35) SSL routines::unexpected eof while reading`, `gh: EOF`). The
  consequence was not a hard failure but a **silent downgrade**: three binary
  tools reported `unverified` forever, and `pnpm` fell back to its own cached
  metadata and announced "the latest release is 0.41.139" for a package whose
  actual latest was 0.41.140 -- indistinguishable from a stale mirror.

  A probe now decides once per process whether each host answers directly, and
  GitHub, npm and PyPI children get an environment with the proxy-routing
  variables removed when it does. `no_proxy` is deliberately left alone: a
  mistyped one is its own configuration bug, and overriding it would trade one
  silent failure for another.

### Fixed

- **`npm run check` crashed on every invocation that reached `git status`.**
  `parseStatus` sliced porcelain output by `STATUS_PREFIX_LENGTH`, a constant
  that was never defined -- a `ReferenceError` introduced in 2.1.1 when the
  function was extracted. Nothing noticed for four releases because every test
  called `chooseTier`/`planFor` with a hand-written file list, and the code that
  reads git had no test at all. The advertised verification entry point was
  dead while `npm test` stayed green.

- **A renamed file selected the wrong check tier.** `git status --porcelain`
  reports a rename as `old -> new`; slicing at column 3 yields the whole
  sentence, which matches no tier rule and fell into "unclassifiable" -- for a
  change that edits a library module shares the cheapest-looking path.

- **`npm view` took 69 s per lookup instead of 0.8 s.** Same root cause as the
  registry correction above: a single `npm view` inherited the proxy and spent
  its whole budget on a TLS handshake that never completed. This is what made
  the `tool-upgrade` suite take 138 s on some runs and 2 s on others.

- **`pip` and PyPI lookups answered nothing at all.** `lizard` and `checkov`
  reported "cannot determine the latest version" on every run. Node 24's global
  `fetch` honours `NODE_USE_ENV_PROXY` with no per-call opt-out, so the PyPI
  fallback now runs over `curl` through the same direct path.

## [2.2.4] - 2026-12-12

### Fixed

- **A dead agent's skill directory was repopulated by the very next reinstall.**
  2.2.2 made an emptied root removable; 2.2.3 stopped deleting the upstream
  checkout. Both were still computed from a scan taken BEFORE
  `xp-gate install-skill` ran -- and that command has no `--agents` option, so it
  writes into every path it knows. A root that did not exist at scan time could
  therefore never be pruned: `~/.claude/skills` was emptied, then came back with
  twelve copies (measured 2026-12-12, `doctor` then compares skills in an agent
  that is not installed).

  Dead roots are now recomputed from a scan taken AFTER the CLI writes, matched
  by directory path rather than object identity -- two scans build different
  objects for the same root, and comparing objects would have inverted the
  decision and pruned the live copies instead. Three tests cover the new root,
  the identity trap, and the source-checkout exemption that 2.2.3 added.

## [2.2.3] - 2026-12-11

### Fixed

- **A reinstall deleted 27 TRACKED files from the upstream checkout.**
  `~/xp-gate` is the source repository, and its `skills/*` are byte-identical to
  the published package because the package is built from them. The residue scan
  classified that identity as "copies of ours" and removed them, so a reinstall
  left `git status` with 27 `D` entries in the user's working tree.

  `verify` had excluded source checkouts from skills parity since 2.0.4; the
  DELETE path had no such filter, which is the part that mattered. A new
  `prunableRoots()` removes them from both the residue scan and the dead-root
  prune, keyed on the same evidence `verify` uses (`.git` plus a `package.json`
  named `xp-gate`). Three tests pin it, including the counter-case: identical
  bytes in a dead agent root are still pruned.

  The files themselves were restored with `git restore`; nothing was committed in
  that repository.

## [2.2.2] - 2026-12-11

### Fixed

- **Pruning a dead agent root left an EMPTY skills directory, and that made
  `doctor` red forever.** `doctor` decides whether to compare named skills in
  an agent root by the DIRECTORY EXISTING, not by it having content. After the
  twelve copies were pruned from `~/.claude/skills`, it reported twelve FAILs --
  `Skill [claude-code]: admin-template-guidelines: Installed SKILL.md missing` --
  for an agent that is not installed at all: no CLI, no app. Measured with only
  that empty directory renamed aside: 12 FAILs -> 0. `pruneDeadRoots` now removes
  the root once its last copy is gone, and only when nothing else is in it.

### Documentation

- SKILL.md records the two version traps found while doing this round's
  upgrades, because both read as "the release is broken" and neither is:
  **an emptied agent root makes `doctor` fail** (fixed above), and **the
  plugin's "latest" in `doctor` can be the CLI's version** -- `check-version.js`
  caches the registry answer without keying it by package name
  (`~/.xp-gate/version-cache.json` held `0.41.126`, the CLI's latest, while the
  plugin's real latest was `0.41.125`). That is why different components appear
  to disagree about the newest version; it is a cache leak, not a publication
  problem. Upstream, not fixed here.

## [2.2.1] - 2026-12-11

Found by running 2.2.0 for real: a `reinstall --apply` upgraded the tools, and
two of the answers it printed were wrong.

### Fixed

- **Every binary upgrade 404'd.** The download URL is built from the release tag
  as published (`v2.16.1`), and `githubRelease` / `githubLatestDetail` each
  dropped that tag on the way up, so the URL used the parsed `2.16.1`. The
  failure surfaced as `curl: (22) ... 404`, which reads like a network problem.
  The unit tests injected those layers, so nothing saw it; a new test drives the
  real probe with only the GitHub channel faked, and a mutation drops the tag
  back out.

- **The `gate tools` row printed as `gate tools gate tools`.** `verify` spread a
  tuple that already carried the row name into `add()`, so the name landed in
  the status column, the status in the detail column, and `--json` lost the
  detail. The call now passes each field; the row name is pinned by a test.

- **`--quick` no longer skips the coverage question.** The tool row now asks
  `hp-gate --json --files-only` (0.2 s) in both modes: `--quick` skips network
  probing, not the check that a complexity gate measured anything. An unasked
  question fails closed.

## [2.2.0] - 2026-12-11

The theme: **an optimisation from yesterday had removed a requirement, and the
measurement behind it answered a narrower question.**

### Fixed

- **A default reinstall no longer upgraded the gate tools. That is reverted.**

  The requirement is unchanged and was in 1.0.0: reinstall leaves every gate
  tool on the newest release it can reach. The 2026-12-10 performance round
  removed three things at once, and only one of them was the slow part:

  1. it measured the DOWNLOAD of one release -- hadolint, 206 s at 20-50 KB/s,
     13% of a 33.7-minute reinstall;
  2. from that it made all binary tools `advisory` (#14), which stops the
     read-only REPORT from looking up their newest version and saves 1-2 s. It
     downloads nothing, so it cannot make an install faster;
  3. it left the upgrade opt-in behind `--upgrade-tools`, so a default reinstall
     upgraded nothing -- npm and pip tools included, whose upgrades cost seconds.

  Re-measured 2026-12-11 on the same machine: hadolint's 56.7 MB asset arrives
  in 8.3 s and gitleaks' 8.2 MB in 4.6 s (~7 MB/s against the earlier
  20-50 KB/s). The 206 s was the network, not the design.

  The upgrade now runs on every reinstall, binaries included. It is bounded by
  asking BEFORE downloading: the run cache (#12) makes a repeat lookup free and
  "nothing newer" never touches the network. A failed download or install WARNs
  and does not abort the run -- the old binary still works and Gate 7 runs what
  is installed -- but it is never reported as current. `--no-upgrade-tools`
  turns the pass off; `--check-binaries` is kept so existing scripts keep
  running, and no longer changes anything (every tool's newest version is looked
  up). A dry-run plans and downloads nothing.

  Everything about this pass is new in `scripts/lib/tool-upgrade.mjs`.

- **`verify` reported PASS on a gate tool that was behind.** The `gate tools`
  row read `advisory` as "nothing to say", so this machine showed `hadolint
  2.15.1 -> 2.16.1` in the report and `PASS` in the verdict, on the same line.
  A gate tool's version decides which rules its gate applies. The verdict is now
  `scripts/lib/gate-tool-verdict.mjs` (testable: importing `verify.mjs` runs the
  whole verification), and being behind is a WARN for advisory rows too.

- **`verify` PASSed while the complexity gate had seen nothing.** Measured while
  fixing the above: the new module reached CCN 9, `gate 3` printed `SKIP (no
  changed .ts/.js files)` -- this repository is ESM, xp-gate's gates filter by
  extension -- and `verify` said PASS. It now asks `hp-gate` how many source
  files it covered (`--json --files-only`, 0.2 s) and reports a WARN when the
  answer is 0, which covers `reinstall --apply`, whose last stage is `verify`.

- **`verify --quick` got faster, not slower, from the above**: 42 s -> 10 s.
  The 42 s was `hp-gate --json` writing 188 KB through a pipe inside lizard;
  the coverage probe is the bare file count.

### Added

- 37 tests: the upgrade pass end to end (`tests/tool-upgrade.test.mjs`) and the
  tool verdict (`tests/verify-gate-tools.test.mjs`).
- 10 mutation entries for the new invariants -- an ignored installer exit code,
  a failed lookup counted as current, a dry-run that installs, an advisory row
  that passes, an upgrade skipped by default -- so none of them can be removed
  quietly. Total 31.

### Changed

- `scripts/hp-gate.mjs --json --files-only` answers the coverage count without
  running lizard.

---

## [2.1.1] - 2026-12-10

### Fixed

- **Gate 4 reported 28 warnings against a baseline of 24.** All of them are now
  gone, and none of them by suppressing the rule.

  Fifteen calls did filesystem work with no error path at all -- `writeJson`,
  `copyTree`, `makeRunDir`, `gatecheck.tmpRepo`, the version cache, and the
  three scripts that write their own artefacts. They now go through
  `scripts/lib/safe-io.mjs`, which returns `{ ok, error }` rather than throwing
  and lets each caller decide: a cache that cannot be written is a miss, a
  backup that cannot be created is fatal. Swallowing the error would have been
  the same bug with better manners.

  The `spawnSync` sites got the error path Gate 4 was asking for, and it is not
  a formality: `spawnSync` reports a missing binary through `r.error` rather
  than throwing, and the bundled `@archlinter/cli` shim is exactly the kind of
  thing that can be present but not runnable. A failed spawn now produces
  `status: null` with the reason, which every caller already branches on.

- **Three modules were split to satisfy the export ceiling**, along seams that
  were already there: `probes.mjs` (19 exports) into `npm-probe.mjs`,
  `registries.mjs` and `interpreter.mjs`; `baseline.mjs` into `run-paths.mjs`.
  `tools.mjs` lost a re-export block that no caller used.

- **`versionConflict` moved to `version.mjs`**, where the other pure version
  comparisons live.

### Fixed (tests)

- **`tests/proc.test.mjs` asserted something the code never promised.** It
  required the running node's directory to be on PATH; that passed only while
  the box used `/usr/bin/node`. Under nvm the interpreter lives elsewhere and
  `pathPrefixes()` deliberately does not add it on POSIX (doing so is what once
  shadowed a newer jq). The test now pins the real invariant: Windows must
  have node first, POSIX must not be reordered.

- **`runCase leaves no temporary repo behind` measured its neighbours.** It
  compared the TOTAL count of `xgr-gate-*` directories in the system temp dir
  before and after, so any test running in parallel created a fixture that made
  it fail. It now compares the set of names, which is what the assertion meant.

### Known limitation

Gate 4 still reports 69 `info`-level findings (magic numbers and similar). They
are non-blocking by design and are not counted as debt by `gate-coverage`.

## [2.1.0] - 2026-12-10

Closes the nine open issues (#7-#16). Every number below was measured on this
machine, before and after, and the measurements are in the commit messages.

### Fixed

- **The tool report described a build the gate never runs (#7).** `pythonBin()`
  is the first `python` on PATH; the gate runs whatever the tool's shebang
  names. Measured: lizard reported 1.26.1 while the gate executed 1.25.1, and
  semgrep 1.188.0 against 1.183.0. `upgradeTool` had the same defect one step
  further on: it upgraded the interpreter the gate does not use and reported
  success. Both now follow the shebang, and `upgradePip` names the interpreter
  it touched and fails loudly instead of silently falling back.
- **`detect` spent 8.1 s asking tools their version (#7).** `versionLine` tried
  `--version`, `-v`, `-V` and a bare `version` until one answered. Measured per
  flag: `semgrep -v` runs 1074 rules (4.6 s) and `semgrep version` is taken as a
  scan target (4.4 s, "Invalid scanning root"). Only `--version` is tried now:
  detect 8078 ms -> 4601 ms.
- **GitHub answers depended on whether a credential was used (#8).** Anonymous
  REST is capped at 60/h and was measured exhausted while `gh api` had 4944
  left, so all three binary tools reported `unverified` forever. They now use
  `gh api` / `GH_TOKEN` first, and a 403 rate-limit is reported as a QUOTA with
  its reset time and the command to fix it -- not as "network unreachable".
- **A newer release existing counted as a verification fault (#9).** `verify`
  was permanently amber on a correct machine for two advisory probes that change
  no verdict. They are now `INFO`, raised to `WARN` only by `--network`.
- **`dsh plugin loaded` could not be checked (#11).** The verdict is unchanged,
  but it now prints both raw timestamps it was derived from, and the issue's
  fixture (package.json newer than the process, directory older) is pinned:
  one measurement, one answer, the same answer twice.

### Changed

- **Installation writes to a NAMED set of agents (1+N).** Measured: seven copies
  of this skill on one machine -- four real agents plus the upstream source
  repo, a canonical copy no agent loads, and a CLI uninstalled long ago. Each
  was a full git checkout frozen on the same commit. `INSTALL_ROOTS` decides who
  gets a copy, liveness is judged by the CLI/app rather than a directory mtime
  the installer itself refreshes, and `copyTree` no longer carries `.git`,
  `.xp-gate/` or the quality history into an installation.
- **Version lookups are cached for one run (#12)**, in the run directory so the
  several scripts of a round share them. Bounded on four sides (one run, a
  5-minute TTL, failures never cached, `--no-cache`); `--prefer-online` still
  applies on every miss.
- **Binary tools are `advisory` by default (#14).** Measured 206 s of hadolint
  download for a number that changes no gate verdict -- Gate 8 runs the gitleaks
  bundled in xp-gate's own package. `--check-binaries` opts back in.
- **`reinstall --apply` reuses its own baseline doctor (#15)**, removing one
  doctor subprocess (3.8-6.7 s) per reinstall. Measured: the final verify drops
  from 6.2 s to 215 ms. The reuse is labelled; a result measured earlier is not
  a result measured now.
- **`reinstall` rebuilds only when the version changes (#10).** Equal versions
  skip the destructive stages unless `--force`. Conservative: an unknown latest
  version, a version mismatch in either direction, or no install at all still
  rebuilds.

### Added

- **`npm run check` tiers the verification by what changed (#16).** Measured: one
  round ran the full suite four times (394 s) to validate two small changes.
  Documentation changes run nothing, test-only changes run just those files,
  library changes run the full suite plus hp-gate, entry scripts add the gray
  box, and `--full` adds mutation. A mixed change takes the strictest tier.
- `scripts/lib/github.mjs` (channels and failure diagnoses), `scripts/lib/latest-cache.mjs`,
  `scripts/check.mjs`, and tests for each.

### Fixed (tooling)

- **A mutation run killed part-way left an injected defect in the sources.**
  Measured 2026-12-10: `backups.mjs` was found holding
  `stampedNames(root).slice(keep)` -- which deletes every agent's backups
  instead of the oldest per agent -- sitting in the working tree as ordinary
  work. The runner now records what it is about to change and restores it on
  SIGINT/SIGTERM/SIGHUP, and repairs a stale marker at startup.

### Known limitation

`verify --quick` remains about 4 s, not the "< 2 s" issue #9 asked for. The
remainder is doctor's own local work (measured 3.8-4.1 s steady, not the 1.8 s
seen in one quiet window). Reaching 2 s would require re-implementing doctor's
offline checks inside verify, which is duplication by definition; the
freshness-probe cost was removed instead.

## [2.0.4] - 2026-12-09

> **进入仓库的方式（补记）**：2.0.3 与 2.0.4 是先在安装副本
> `~/.local/share/xp-gate/skills/reinstall-xp-gate` 上写好并验证的，**从未提交到 git**。
> 本条目之后由 `2.0.4` 的工作树整体并入仓库（`origin/main` 当时仍停在 2.0.2），
> 因此这两个版本的历史在 git 里是**一个提交**，不是两个。工作树内容与当时实际安装
> 并跑通 303 条测试的那棵树逐字节一致（`diff -r` 校验）。

### Fixed

- **The live upstream check only worked from the canonical copy.** 2.0.3 found
  `gates/common.ts` by climbing three directories from its own location, which is
  right for `~/.local/share/xp-gate/skills` and wrong for every agent copy
  (`~/.config/opencode/skills`, `~/.qoder/skills`, …): there the climb lands in
  `~/.config/.npm-global` and the check measures nothing. Caught by running the
  test from the OpenCode copy -- 6 pass, 1 fail -- before it shipped. The path now
  comes from `packageDir()` in `lib/xp-cli.mjs`, and the "something to read"
  guard asserts the path it got instead of skipping, so `could not look` can no
  longer be spelled the same as `fixed`. All 7 roots verified at 8/8.

### Added

- `~/.local/share/xp-gate/bin/delphi-plugin-version.mjs`, reachable as
  `delphi-review --self-report`: the installed plugin version, the directory it
  lives in, the running `dsh web` start time, and the verdict implied by the two.
  It deliberately does **not** claim a live version: the only authoritative
  evidence is the `plugin: X.Y.Z` line `delphi-review` prints, which costs a real
  model call. On this box the last app `runCli` finished on 2026-12-04, so the
  0.41.108 upgrade needs a restart -- the same conclusion the app's own boot path
  reaches from the other direction.

## [2.0.3] - 2026-12-09

### Fixed

- **The skill described a gate blind spot that had already been fixed.** SKILL.md
  said Gates 3/4/9/10 cannot see `.mjs`/`.cjs` and that a pure-ESM project is
  therefore invisible to Gate 3. Measured on this box: xp-gate 0.41.91 still had
  `xp-gate#732`, and 0.41.108 (= npm latest) lists `mjs|cjs|mts|cts` first in
  `LIZARD_EXTENSIONS`, with the deployed `hooks/lib/file-classifier.sh` carrying
  the same list. The gates were tested directly -- CCN 8 in `src/ax.mjs` blocked,
  the same file renamed `.js` blocked, a clean control tree passing Gate 3 -- so
  the paragraph would have sent the next maintainer hunting a hole that is gone.

### Added

- **`scripts/lib/regressions.mjs`: a table of the upstream defects still being
  compensated for, each with a lister that reads the live install** and answers
  "is it still broken". `tests/regressions.test.mjs` fails when the answer is no,
  so a compensation cannot outlive its defect and keep reading as coverage.
  `hp-gate.mjs` stays as a second opinion, no longer the only one.
- One mutation (`regression probe inverts its verdict`), verified to be caught:
  the table now has 20 mutations and all 20 are killed.

### Changed

- **SKILL.md now records which package manager each plugin upgrade needs.** The
  DSH profile depends on a `link:` protocol package, so `npm install` there exits
  with `EUNSUPPORTEDPROTOCOL` while `pnpm add --save-exact` succeeds in seconds.
  The failure looks like a broken upgrade and is really the wrong tool.

## [2.0.2] - 2026-11-24

### Fixed

- **An uninstalled agent stayed "live" because xp-gate's own writes looked like
  the user coming back** (issue #4). `probeLiveness` falls through to a recency
  check once the app directory and the CLI are both gone, and that check reads
  the config directory's mtime. xp-gate itself writes `tui.json` and `skills/`
  there, and creating either refreshes the mtime -- so the evidence of use was
  the checker's own output, and a removed OpenCode kept receiving twelve skills
  on every install forever.

  A home holding only those two entries is now treated as residue. A home that
  also contains something the agent or its user made still counts as live, and
  so does an empty home: that is a fresh install with no skills yet, which is
  the machine that most needs them.

  This release exists because 2.0.1 was tagged before the fix landed; the six
  installed copies on this machine were verified to move to it.

## [2.0.1] - 2026-11-24

### Fixed

- **The mutation gate reported a clean run while silently skipping eight of its
  own checks.** Refactoring `util.mjs` into `fs-tree.mjs`, and moving
  `cmpVersion` to `version.mjs`, left eight mutations anchored to text that had
  moved. Each printed `[skip] anchor not found`, and the script still ended with
  "every mutated defect was caught" and exit code 0 -- so eight of nineteen
  property checks disappeared and the gate looked healthier than before. Since
  this project exists to catch exactly "the gate passed but measured nothing",
  that was the worst possible failure mode for it to have.

  Fixed at both ends: the table moved to `scripts/lib/mutations.mjs` so it can
  be imported (the mutator has top-level side effects and cannot be), and
  `tests/mutation-anchors.test.mjs` now fails when an anchor or its target file
  is gone. A skipped mutation also exits 1 and no longer prints the all-clear.
  Verified by planting a bogus anchor and watching the run fail.

- **`pipLatest` exceeded the CCN ceiling while being moved.** Spelling its
  injectable defaults as `deps.x || realX` cost three branches and reached CCN 7
  against a limit of 5; they are a lookup table now.

### Changed

- **Four modules were split by responsibility**, which cleared Gate 4's last
  four `many-exports` findings (4 -> 0):
  `proc.mjs` -> `platform.mjs` / `spawn.mjs` / `xp-cli.mjs`;
  `util.mjs` -> `fs-tree.mjs` / `json-file.mjs` / `backups.mjs`;
  `tools.mjs` -> `version.mjs` / `probes.mjs`;
  `agents.mjs` -> `agent-paths.mjs`.

  The original four remain the import surface and re-export everything, so no
  import site changed and the public API is byte-for-byte the same. That is
  pinned by `tests/proc-contract.test.mjs` rather than left to review.

### Documentation

- Corrected the quality overview's Gate 3 claim. It said Gate 3 cannot see this
  repo because `LIZARD_EXTENSIONS` lacks `mjs`/`cjs`; a control experiment shows
  the opposite -- with one staged `.mjs` it prints "All functions within
  complexity threshold", and a fixture containing only an over-complex `.mjs` is
  BLOCKED. The `SKIPPED` on a clean tree means "nothing changed", not "cannot
  see". No upstream issue was filed for it.

## [2.0.0] - 2026-11-23

### Changed (BREAKING)

- **Renamed the skill and the repository `xp-gate-reinstall` ->
  `reinstall-xp-gate`.**

  The old name read as if this skill belonged to xp-gate, and that reading is
  not harmless: the whole point of the skill is to uninstall and reinstall
  xp-gate, so shipping it as part of xp-gate would mean the tool removes itself
  mid-run. It has to live outside. The name now says what it does instead of
  what it acts on.

  What changed: the `name:` in `SKILL.md`, the directory `install.mjs` writes
  into each agent root, the canonical copy under
  `~/.local/share/xp-gate/skills/`, the repo URL, and the `.bashrc` block
  markers written by `setup-wsl.sh`.

### Added

- **Automatic cleanup of the pre-2.0.0 copies.** Renaming the directory would
  otherwise leave an `xp-gate-reinstall/` in every agent root on every machine
  that had run the old installer, and nothing would ever update it again -- the
  package no longer ships anything under that name -- so each box would
  accumulate a permanent stale skill that still looks live.
  `pruneDeadRoots` now sweeps both names.

  The sweep matches on the `SKILL.md` `name:` marker, not on the directory name
  alone. The previous version deleted `xp-gate-reinstall/` unconditionally, so a
  user who had edited their copy would have lost those edits with no warning;
  that is now covered by a test.

- `setup-wsl.sh` recognises the old `# >>> xp-gate-reinstall >>>` block in
  `~/.bashrc` as already present. Without it, a re-run on an existing machine
  would append a second block with competing `EDITOR` and alias definitions.

### Notes

- `setup-wsl.sh` claimed xp-gate's package had shipped this skill since v1.2.2.
  Measured on 0.38.125: its `skills/` holds 12 skills and this is not one of
  them. The comment now records that, while keeping the "sync last" ordering so
  machines still on an older package are unaffected.

## [1.3.3] - 2026-02-21

### Fixed

- **A doctor FAIL that could only be fixed by reinstalling the editor the user
  deliberately removed.** `doctor-tui.js` requires `~/.config/opencode/tui.json`
  unconditionally and reports `TUI registration: FAIL / Not registered` when it
  is absent, without ever asking whether OpenCode exists. Once OpenCode was
  uninstalled the check became unsatisfiable by design, and `verify.mjs` passed
  every doctor FAIL straight through — so a correct configuration reported as a
  broken one.

  `agentInstalled` (new, in `lib/agents.mjs`) resolves the agent's CLI, and
  `verify.mjs` now reports this one check as `SKIP` with the reason attached
  rather than `FAIL`. The branch is gated on the CLI actually being absent, so a
  machine that still uses OpenCode keeps failing loudly when its TUI is
  unregistered. Dropping the FAIL silently was the alternative and was rejected:
  the SKIP names the check and says why, so a tolerated gap is distinguishable
  from a clean run.

## [1.3.2] - 2026-02-21

### Fixed

- **The audit reported a stronger gate as broken.** xp-gate 0.38.75 added
  `--threshold 15` to Gate 2's jscpd invocation; before that jscpd was called
  without a threshold, returned 0 no matter how much duplication it found, and
  the gate passed unconditionally — which is why the case could only ever expect
  `detected`. Once the gate started failing, the stale expectation reported it as
  FAILED. Verified on 0.38.75 with the planted fixture: `Found 1 clones`, then
  `ERROR: jscpd found too many duplicates (50.0%) over threshold (15.0%)`. The
  control tree still passes, so the case separates rather than failing always.

### Changed

- This closes the Gate 2 gap recorded in 1.3.0, where the audit called Gate 2
  permanently UNMEASURABLE on Windows with jscpd >= 5. It now measures, and
  measures correctly: audit 13/13 PASS with 3/3 cases separating.

## [1.3.1] - 2026-02-21

The theme: **the installer's own maintenance state had no bound.**

### Fixed

- **`install.mjs` grew its backup directory without limit.** Every run backs up
  each agent copy it is about to overwrite and nothing ever removed one.
  Measured before the policy existed: 50 backups / 11 MB dating back to v1.1.0,
  growing by one set per install. `pruneBackups` now keeps the newest 3 stamped
  backups **per agent**. The cap is per label rather than per directory because
  one run backs up all nine agents with the same timestamp, so a global cap of 3
  would delete six of the backups that run had just written — the retain count
  would be spent on simultaneity instead of history, and rolling back one agent
  would be impossible while its siblings survived.
- **`toolReport()` crashed with "lookup is not a function".** `rows.map(classify)`
  passes `(value, index, array)`, so the index landed in the `lookup` parameter.
  `verify.mjs` died outright while every unit test stayed green, because they all
  passed `lookup` explicitly. The map call is now an explicit arrow.

### Added

- `tests/cleanup.test.mjs`: 7 cases covering pruning (per-agent cap, name-stamp
  ordering over mtime, unrecognised directories spared, no-op guards) and the
  map-arity regression. An earlier version of the arity test called
  `toolReport()` and hung the suite for 60 s shelling out to npm/pip for all
  eight tools; it now drives `classify` through `map` with a fake lookup.
- 3 mutation entries for the pruning rules, so the retention policy cannot
  regress silently. 19/19 mutations killed.

## [1.3.0] - 2026-02-19

The theme: **make the quality claims measurable.** Three separate checks in this
repo reported "clean" while measuring nothing, and each was found only by
re-deriving the number by hand.

### Added

- **`scripts/hp-gate.mjs` — complexity for the files xp-gate cannot see.**
  xp-gate's `LIZARD_EXTENSIONS` and `SEMGREP_EXTENSIONS` (`gates/common.ts`)
  both omit `mjs`/`cjs`, so a pure-ESM project passes Gate 3 with the message
  "⏭️ SKIPPED – Complexity (no source files to check)" and no function measured
  (xp-gate#732). Measured control: the same CCN-22 file is checked as `src/a.js`
  and skipped as `src/a.mjs`. `hp-gate` runs lizard over `.mjs`/`.cjs` at the
  same CCN 5 threshold Gate 3 uses, plus `node --check` per file (Gate 1 also
  skips `.mjs`). Wired into CI and `npm run hp-gate`.

- **`scripts/lib/ccn.mjs` — the CSV contract, testable.** `parseLizardCsv`,
  `splitCsvLine`, `ccnViolations`, with `tests/ccn.test.mjs` pinning all three
  numeric columns. Field order verified against lizard 1.26.1
  `lizard_ext/csvoutput.py`: `nloc, cyclomatic_complexity, token_count, …`.

- **`tests/gatecheck-audit.test.mjs`** — pins the audit's own bookkeeping: a
  blocked control is `unmeasurable`, not a gate failure, and a known upstream
  gap neither counts as a pass nor turns the audit permanently red.

### Fixed

- **`hp-gate` passed a tree containing a CCN-22 function, twice.** First because
  lizard was run without `--csv` (empty stdout); then because the parser read
  column 0 (NLOC) instead of column 1 (CCN), yielding zero rows. Both surfaced
  as "every function within CCN 5". There is now a hard `scanBroken` failure
  when a non-empty source set parses to zero rows, plus a mutation for each of
  the three ways to misread the columns.

- **`audit.mjs` reported a blocking control as a gate failure.** Gate 2's clean
  tree prints `Gate 2 FAILED: spawnSync npx ENOENT` even with jscpd 5.4.3 on
  PATH, because `lib/gate-runner.js` probes `<root>/node_modules/jscpd/bin/jscpd`
  and jscpd 5.x moved its bin to `run-jscpd.js`; the three fallbacks fail on
  Windows for three different reasons (`jscpd.cmd` EINVAL, `jscpd` ENOENT,
  `npx` ENOENT) — all through `execFileSync` without a shell. Reported as
  `UNMEASURABLE` now; the root cause is documented in `lib/gatecheck.mjs`.

- **`cmpVersion` mutation was equivalent to the original** and could never be
  killed, so it tested nothing while looking like coverage. Replaced with two
  mutations that do change behaviour (first-component-only, string compare).

- **Four `residue.mjs` mutation anchors went stale** during refactoring and were
  silently reported as `SKIPPED`. Re-anchored, and the anchors now target the
  named helpers (`classifyCopy`, `isIdenticalCopy`) so a future split is more
  likely to fail loudly than to pass quietly.

- **Every production function in this repo was above CCN 5.** 14 functions
  exceeded the threshold the repo's own gates would enforce (had they looked);
  the worst was `runCase` at 27. All 414 functions are now within CCN 5,
  including the tests. The refactors split behaviour, they did not delete it —
  the suite grew from 97 to 114 cases and mutation coverage from 8 to 16
  mutations while the violation count went to zero.

- **Version bump to 1.3.0** and `VERSION` now matches `package.json`.

## [1.2.0] - 2026-11-17

### Added

- **`scripts/audit.mjs` — ask "are the gates still effective" without
  reinstalling.** `reinstall.mjs` used to be the only entry point, so the only
  way to check whether the gates still block was to tear down and rebuild the
  installation. Those are different questions. Two layers, reported separately:
  on-disk parity, and whether the gates actually reject a planted defect.

- **`scripts/lib/gatecheck.mjs` — gray-box gate verification.** Builds a
  throwaway git repo, plants a defect the gate is responsible for catching, and
  requires the gate to say so. Every case runs twice: the same gate on the same
  tree without the defect. Recall alone is not a verdict — a gate that blocks
  everything would otherwise score as perfect.

  Measured on 0.38.9:

  | Gate | clean | planted | verdict |
  |---|---|---|---|
  | 8 — secret scan | passed | blocked | ok |
  | 3 — complexity | skipped | blocked | ok |
  | 2 — duplicates | passed | detected | ok |

  `detected` is a separate verdict from `blocked` because the gates disagree
  about severity: Gate 8 exits 1 on a secret, while Gate 2 reports
  `Found N clones` and exits 0 with or without clones.

- **`scripts/mutation.mjs` — `npm run mutation`.** Eight injected defects that
  must all be caught, each tied to a property this skill exists to guarantee
  (wrong directory deleted, user's edit overwritten, outdated tool reported
  current). Turns the one-off mutation pass from 1.1.1 into a repeatable gate.
  Currently 8/8 killed.

- **CI** (`.github/workflows/test.yml`): tests on Node 18/20/22, the mutation
  gate on every push, and the gray-box gate audit weekly — the last one because
  it depends on the *installed* xp-gate release, which changes without this
  repository changing.

### Fixed

- `verdictOf` read `./failed-tests.js` as `blocked`: `FAILED` was matched as a
  substring, so a filename containing "failed" turned a clean gate run into a
  failure. Now matched as a standalone token. A false alarm is how an audit
  stops being read at all.
- `verdictOf` returned `unknown` for a clean Gate 2 run, because Gate 2 prints
  no is okay-marker at all. "Cannot read the output" and "the gate is fine" must
  not look the same.
- The mutation runner spawned the test suite through a shell, so
  `C:\Program Files\nodejs\node.exe` was split at the space and every mutation
  reported as SURVIVED because the suite never ran. Added a distinct `ERROR`
  outcome for "the runner failed", so a broken invocation is no longer
  indistinguishable from a missing test.
- The mutation runner could not read CI's test output. Node picks its reporter
  by whether stdout is a TTY, so a terminal prints `ℹ fail 0` and a piped run
  prints TAP `# fail 0`; the runner matched only the first, so every CI run
  reported "the runner failed" while the counts were right there under a
  different name. The parse now lives in `lib/testreport.mjs` with tests for both
  formats, instead of being a regex buried in the runner.
- `node --test "tests/*.test.mjs"` (quoted) only works on Windows: Node's test
  runner expands the glob there but not on Linux, where it fails with
  `Could not find '.../tests/*.test.mjs'`. Verified only on Windows before
  pushing, which is exactly the gap. The glob is now unquoted so the shell
  expands it, and `mutation.mjs` enumerates the files itself instead of relying
  on anyone to expand anything.

### Upstream

- Filed [xp-gate#840](https://github.com/boyingliu01/xp-gate/issues/840): on a
  machine without OpenCode, `doctor` reports `✗ TUI registration: Not
  registered` and exits 1, because the check never asks whether the platform
  exists. Found by the new audit — it was the only FAIL on an otherwise clean
  machine.

## [1.1.1] - 2026-11-17

### Fixed

- `tests/residue.test.mjs`: "pruneDeadRoots removes only copies identical to the
  published package" asserted nothing about the hash comparison it is named
  after. It deployed the untouched copy as `alpha` and the edited one as `beta`,
  but `contentHashes()` only iterates names present in the package, so `beta`
  was skipped before any hash was computed — the assertion held either way.

  Found by mutation testing: removing the hash check from `pruneDeadRoots`
  (`isDir(dest) && hashFn(dest) === expected` → `isDir(dest)`), which makes it
  delete user-edited skill copies, left the suite 84/84 green. The test now
  places the same skill name in two dead roots, one untouched and one edited.
  The same mutation now fails one test.

### Changed

- Extracted `tests/fixtures.mjs` with `tmpDir`, `fakePkg`, `deploySkill` and
  `editSkill`, previously copy-pasted into four test files. They track the
  package layout, temp-dir cleanup and drift simulation, all of which must
  change together. jscpd clone pairs: 3 → 0.

## [1.1.0] - 2026-11-17

### Added

- 84 tests across 8 files using the built-in `node:test` runner (zero
  dependencies, no `npm install`). Priority follows blast radius: the four
  destructive helpers in `lib/residue.mjs` are covered first.
- `lib/residue.mjs`, extracted from `reinstall.mjs` (364 → 292 lines) so that
  backup-then-delete, marker detection and dead-root pruning became testable.
- `package.json` with `test`, `install-skill`, `preflight`, `reinstall` and
  `verify` scripts; `node >= 18`.

### Changed

- Cyclomatic complexity brought below Gate 3's block threshold of 10:

  | function | before | after | how |
  |---|---:|---:|---|
  | `probeLiveness` | 13 | 7 | split into `appEvidence` / `cliEvidence` / `idleDays` |
  | `collectBaseline` | 11 | ~3 | split into `xpGateInfo` / `configInfo` / `delphiInfo` / `doctorInfo` |
  | `upgradeTool` | 10 | ~2 | if-chain replaced by an `UPGRADERS` dispatch table |

  Function rate 0.56 → 0.60.

### Fixed

- `SKILL.md` gained a note on DSH erasing credential-shaped environment
  variables (`KEY`/`PASSWORD`/`SECRET`/`TOKEN`) before spawning subprocesses,
  which makes `delphi-external-review` report a missing API key on a machine
  where it is set. It is a security design, not a misconfiguration.

## [1.0.0] - 2026-11-16

### Added

- Initial release: snapshot config → purge with residue cleanup → install the
  latest npm release → upgrade gate tools → verify each agent's skills, plugins
  and hooks.
