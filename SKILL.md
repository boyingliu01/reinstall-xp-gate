---
name: reinstall-xp-gate
version: 2.5.1
description: >
  跨 agent 全新重装 xp-gate：快照用户配置 → 用 xp-gate 命令卸载并清理历史残留 →
  安装 npm 最新版 → 依赖工具升级到可达最新 → 逐 agent 校验 skill、插件、钩子真实生效。
  当用户说「重装 xp-gate」「升级 xp-gate」「全新安装」「清理 xp-gate 旧版残留」
  「确保门禁真实有效」，或换了 agent/机器要重新部署 xp-gate 时使用。
---

# XP-Gate Reinstall

本 skill 是 xp-gate 自身的**生命周期维护**，不随 xp-gate 发布包分发，因为它要在
`uninstall --purge` 之后仍然存在。事实源（canonical）：

```
~/.local/share/xp-gate/skills/reinstall-xp-gate/
```

其他 agent 的 skills 目录里是**独立副本**，由 `scripts/install.mjs` 同步；每个副本
自带脚本，可单独运行。

## 三条硬规则

1. **只用 xp-gate 自己的命令完成卸载/安装/分发**。不 `git clone`，不手改安装目录里的文件，
   不凭记忆写死子命令——每阶段先跑 `xp-gate --help` / `xp-gate doctor --json` 发现当前版本，
   结构变了按当前版本执行并在报告里写明差异。
2. **先快照，再卸载**。`--purge` 会整目录删除 `~/.config/xp-gate/`，连普通卸载标记为
   「用户数据」的 `.delphi-config.json` 一起删。没有外部快照就没有回滚，而且会重新打开
   native Delphi 通道。
3. **失败即停**。不带着失败继续下一步；禁止为了让检查变绿去改证据或改配置。

## 为什么不能只跑两条命令

以下行为按当前 0.37.2 的实现核对过，每次执行仍要复核（上游可能已修）：

| 陷阱 | 实际行为 | 补偿动作 |
|---|---|---|
| `xp-gate install` 退出码 | 即使 doctor 报问题也返回 0 | 用 `scripts/verify.mjs` 验收，不看退出码 |
| `--purge` 与用户配置 | `rmSync(~/.config/xp-gate)`，`.delphi-config.json` 一起消失 | preflight 外部快照，安装前恢复 |
| `uninstall` 与 skill | 0.37.2 里 `planSkillRemovals` 只有定义、无调用点，所有 agent 的 skill 副本都留下 | 对比旧发布包逐字节清理；改动过的副本保留并备份 |
| `uninstall` 与 Qoder 模板 | 只硬编码清理 opencode 的 `git-hooks-template` | 清理其他 agent 的同名目录（先验证含 xp-gate 标记） |
| `uninstall` 与 npm 包 | 只反向执行 init，不删全局包 | 显式 `npm uninstall -g` |
| `bootstrap` / `doctor --fix` | 只补缺失，不升级；`doctor` 报落后工具时只给命令，不执行 | 阶段 3 的升级**每次都跑、默认开启**，见下方「依赖工具升级」 |
| `install-tools` | 当前版本已能补齐缺失 + 升级 outdated + 去重（`check-tools --all --json` 可先看哪些落后）；不带 `--all` 只看项目语言集 | 阶段 3 可直接委托 `xp-gate install-tools --all --yes`，自研升级逻辑与它重复 |
| `update-skill --all` | 只更新「已部署过」的 skill，补不了缺失项 | 缺失/漂移项逐个 `install-skill <name> --force` |
| 非官方 agent | CLI 只认 qoder/claude/opencode/dsh | Trae/WorkBuddy/CodeBuddy/Codex/Cline/DWS/Pi 等直接按目录复制 |
| PATH 陈旧 | 工具已安装但当前进程 PATH 看不到，doctor 报 Not found | 脚本从注册表合并 PATH 后再探测；必要时 `xp-gate doctor --refresh-env` |
| 清空的 skill 目录 | `doctor` 判断要不要比对某 agent 的 skill，看的是**目录存在**而不是有没有内容，所以清空但保留的空目录会让它把 12 个 skill 全报 `Installed SKILL.md missing`（实测 2026-12-11：删掉空目录后 12 FAIL → 0 FAIL） | 2.2.2 起 `pruneDeadRoots` 连空目录一起删；手工遇到就 `rmdir <root>/skills` |
| doctor 报的「插件最新版」 | 可能是 **CLI 的版本**：`check-version.js` 的缓存只按时间、不按包名（实测缓存里是 CLI 的 `0.41.126`，而插件真实 latest 是 `0.41.125`），于是不同组件看起来版本号不一致 | 以 `npm view <pkg> version` 为准；这是上游缓存串味，不是发布不一致 |
| DSH 擦除凭据环境变量 | 名字含 `KEY`/`PASSWORD`/`SECRET`/`TOKEN` 的变量在 bash 工具里恒为空，`delphi-review` 报「引用了未导出的环境变量」 | 见下方「凭据环境变量在 DSH 里读不到」——不是配置错误，不要去改注册表或 `.bashrc` |

### 凭据环境变量在 DSH 里读不到

2026-11-17 查明的**误诊陷阱**，值得单独写：因为它看起来像配置错误，实际是安全设计，方向错了会白折腾很久。

**现象**：`delphi-external-review` 报
`provider "whalecloud" 的 api_key 引用了未导出的环境变量：WHALECLOUD_API_KEY`，
而注册表里这个变量有值、`[Environment]::GetEnvironmentVariable(...,'User')` 也读得到。

**真因**：`@deepseek-ai/dsh-subprocess/lib/index.js` 里

```js
const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i;
```

DSH 在 spawn 子进程时**主动擦除**所有「凭据形状」的环境变量，防止它们隐式泄漏进子进程。
这是有意设计，不是 bug。判别方法很直接——同一个注册表键下：

| 变量 | 含敏感词 | 能否在 bash 工具里读到 |
|---|---|---|
| `JAVA_HOME`、`NODE_COMPILE_CACHE`、`UV_HTTP_TIMEOUT` | 否 | 能 |
| `WHALECLOUD_API_KEY`、`XIAOMI_API_KEY`、`WEREAD_API_KEY` | 是 | **不能（整个键不存在）** |

**已经排除、不要重试的方向**（都实测过）：

- 改 `.bashrc` / `.bash_profile` —— 工具调用是非交互 shell，**根本不读**；实测追加标记后当前会话和新起的 `bash -c` 都读不到
- 设 `BASH_ENV` —— 机制本身有效（非交互 bash 确实会读它），但它自己也得先存在于 DSH 进程环境，同样被擦掉
- 重启 DSH —— **试过，无效**。这个方向最容易误判成「进程启动早于设变量」，但重启后照样读不到
- 强制广播 `WM_SETTINGCHANGE` —— 广播返回成功，子进程仍读不到

**能用的补偿**：该模块注释自己写了正规出口——「显式提供的 env 层在擦除之后合并」，
所以在 spawn 时自己带 `env` 就能穿过。本机已按此修好 `delphi-review`，入口在程序启动时
就把缺失的凭据补回 `process.env`，而不是只在 spawn 处补：

```
~/.local/share/xp-gate/bin/delphi-env-bridge.mjs  # hydrateCredentials()：从 .zshrc/.bashrc/.profile/.bash_profile 补回凭据
~/.local/bin/delphi-review                        # shim：--self-report 查运行中插件版本，其余参数透传给 bridge
```

要点：**注入必须放在程序入口**。`delphi-review` 有配置校验、席位解析、子进程 spawn 三处都读
`process.env`，只在 spawn 处补会漏——这是第一版修法失败的原因。

换了机器或重装后要复验两件事，**第一件不花钱、先做**：

1. 运行中插件版本：`~/.local/bin/delphi-review --self-report` —— 打印 `disk=X.Y.Z` 与
   `verdict=...`。`verdict=stale` 说明运行中的 DSH 还挂着旧插件（`dsh plugin add` /
   pnpm 装包不触发 profile 重新组合），需重启 DSH 或改 `cordis.patch.yml` 触发重载。
2. 三席真实路由：跑一次真实评审（会产生外部模型调用），确认返回真实 `model_used`。
   **当前 CLI 要 `--expert`、`--input`（或 `--input-file`）、`--round`、`--config` 四个参数，
   `--subject` 已不被接受**（上游接口会变，不确定时直接跑 `delphi-review` 看
   `Missing required arguments` 提示，不要凭记忆写死子命令）。


## 运行方式

在任意 agent 里（命令里的 `<skill>` 指本 skill 目录）：

```bash
node "<skill>/scripts/install.mjs" --dry-run   # 看会同步到哪些 agent
node "<skill>/scripts/install.mjs"             # 同步到所有已识别的 agent skills 根
node "<skill>/scripts/preflight.mjs"           # 只读基线：快照配置 + 记录版本/doctor/agent 清单
node "<skill>/scripts/reinstall.mjs"           # 默认 dry-run，打印完整计划
node "<skill>/scripts/reinstall.mjs" --apply   # 真正执行
node "<skill>/scripts/verify.mjs"              # 验收，FAIL 时退出码 1
```

常用参数：

| 脚本 | 参数 | 作用 |
|---|---|---|
| install | `--dry-run` | 只打印每个 agent 的 live/new/update/ok/source，不改盘 |
| install | `--include-all` | 连判定为残留的配置目录也分发（默认跳过） |
| preflight | `--dry-run` | 不写 run 目录，只打印基线 |
| reinstall | `--apply` | 默认 dry-run；加它才执行卸载/安装 |
| reinstall | `--no-upgrade-tools` | 只跳过**升级**；查询照跑——真正花钱的是检查，见下「检查才是花钱的那步」 |
| reinstall | `--no-check-tools` | 连**检查**一起跳过（隐含 `--no-upgrade-tools`）：阶段 3 不跑 `toolReport`，收尾 `verify` 的 `gate tools` 行 = SKIP；约省 14–16 s |
| reinstall | `--check-binaries` | 兼容保留：二进制工具的最新版现在**默认就查**，这个参数不再改变行为 |
| reinstall | `--clean-project-hooks` | 删除当前仓库 `.git/hooks` 里含 xp-gate 标记的钩子（默认保留） |
| reinstall | `--no-verify` | 跳过最后的 verify（不推荐） |
| verify | `--quick` | 跳过网络探测（npm latest / PyPI / GitHub）与工具版本比对 |
| verify | `--no-check-tools` | `gate tools` 行报 SKIP（`reinstall --no-check-tools` 会自动带上，也可单独用） |
| verify | `--json` | 输出机器可读结果 |

退出码：`reinstall` 只有在中止或 verify FAIL 时非 0；`verify` 有任一 FAIL 即返回 1。

Windows 下若 `node` 不在 PATH，用 `"/c/Program Files/nodejs/node.exe"` 加 Windows 形式
绝对路径调用（Git Bash 的 `/d/...` 会被 MSYS 转换）。

产物目录：`~/.local/share/xp-gate/reinstall-runs/<时间戳>/`
（`.delphi-config.json` 快照、`baseline.json`、`residue/` 里卸载前备份的 skill/模板/钩子）。
该目录在 xp-gate 管理面之外，purge 不会删。

## 六个阶段与验收

| 阶段 | 动作 | 通过标准 |
|---|---|---|
| 0 快照 | 版本三件套、`doctor --json`、hooksPath、`.delphi-config.json` 外部快照 | 快照文件存在且非空 |
| 1 卸载 | `uninstall --global --purge`；补清 skill 副本 / `git-hooks-template` / 项目钩子；`npm uninstall -g` | 配置目录、`.uninstall-backup`、旧 skill 副本均不存在 |
| 2 安装 | 恢复 `.delphi-config.json` → `npm i -g @latest` → `install --global` → `update-hooks --global` | 安装版本 = registry latest；`mode=global` |
| 3 工具 | 解析真实 PATH，比对 jscpd/lizard/checkov/hadolint/gitleaks/semgrep/npx/jq；随后**升级到可达最新**（npm/pip/二进制）。`--no-check-tools` 时整段跳过 | 全部存在；每个工具要么已是最新，要么已升级成功，要么在 WARN 里点名（不会静默当最新）。跳过时报一条 WARN，且 `verify` 的 `gate tools` 行为 SKIP |
| 4 skill | 发布包 `skills/*` 为唯一事实源，逐个 agent 比对 | 每个 agent 根下集合 = 发布包集合，内容哈希一致 |
| 5 插件 | Qoder 钩子、OpenCode 包、DSH profile 包、Claude 插件（如启用）；**运行中的 DSH 是否已加载新插件** | 插件版本 = **插件自己的** latest（与 CLI 版本无关）；Qoder 原生 `delphi-*.md` 数量为 0；`dsh plugin loaded` 不 FAIL |
| 6 行为 | `doctor`、`doctor delphi`、**灰盒注入测试**、`delphi-review` 冒烟 | 无 FAIL；SKIP 有解释；门禁真拦住注入的缺陷 |

### 升级插件后要不要重启 DSH

**skill 和 git hook 一定动态生效；插件代码不一定。**

| 部分 | 生效方式 | 需重启？ |
|---|---|---|
| skill | DSH 用 chokidar + `watchFile` 监听 skills 根，改文件即生效 | 否 |
| git hook | 每次 commit 由 git 新起进程执行，读磁盘最新文件 | 否 |
| 插件代码 | `dsh-hmr` **只在 profile 重新组合时**替换 | **看情况** |

**2026-12-07 实测推翻了一个错误结论。** 此前本文件写"插件升级无需重启"，
依据是 12-04 那次：进程 15:23 启动、插件 18:09 安装、`delphi-review` 报 0.41.79，
于是推断 HMR 生效。**这个推断是错的**——那次能生效是因为 `cordis.patch.yml`
恰好在 18:19 被改动过，触发了重新组合。

今天（12-07）`dsh plugin add` 把插件升到 0.41.85，HMR 仍启用，
但 `delphi-review` 报的仍是 **0.41.79**。`dsh-hmr` 文档写得很明确：

> manifest 通知仅在有序的 `dsh.profile.bundles` 列表变化时触发重载。

`dsh plugin add` 只改版本号，**不动 bundles 列表**，所以没有重新组合，也就没有重载。

**结论**：`dsh plugin add` 之后，运行中的插件**可能仍是旧版**。不要假设。

**不要用「Node ESM 模块缓存」推理这件事**（同进程二次 `import()` 确实不重读磁盘，
但 HMR 是停旧插件再导入新模块）；**也不要只看「HMR 已启用」就推断已生效**——
必须验证。两次推理我都错过一次。

**如何确认运行中的版本**：没有本地 API（唯一路由 `/api/plugin-manager/detail-file`
只回图片；ESM 不 mmap；inspector 未开）。唯一权威途径是插件的自报
——`delphi-review` 输出末尾的 `plugin: X.Y.Z`，代价是一次真实外部模型调用。

**如何让它生效**：改 `cordis.patch.yml`（哪怕只加一行注释）触发重新组合，
或重启 DSH。前者风险是可能连带重载其他插件。

**如何升级插件**：两行命令都不保证触发重新组合，但**必须用对的包管理器**：

```bash
cd ~/.config/opencode && npm install @boyingliu01/opencode-plugin@<version> --save-exact   # npm
cd ~/.dsh/profiles/web && pnpm add @boyingliu01/dsh-plugin-xp-gate@<version> --save-exact   # pnpm
```

DSH profile 的 `package.json` 里有 `link:` 协议依赖（本机是 `llmveto-session-header`），
**`npm install` 会直接报 `EUNSUPPORTEDPROTOCOL` 并退出**，看起来像「升级失败」，实际是
选错了包管理器——该 profile 用 `pnpm-lock.yaml`。2026-12-09 实测：`npm` 失败后
`pnpm add … --save-exact` 十秒完成，`node_modules` 里**实装版本立刻变成 0.41.108**。

**`verify` 的 `dsh plugin loaded` 回答的是较弱的问题**——进程**是否可能**加载了磁盘文件：

| 插件 mtime vs 进程启动 | HMR | 判定 | 状态 |
|---|---|---|---|
| 早于启动 | — | `loaded` | PASS |
| 晚于启动 | 启用 | `hot-swappable` | **WARN**（不保证已加载，需人工确认） |
| 晚于启动 | 未启用 | `stale-needs-restart` | FAIL |
| 时间戳缺失 | — | `unknown` | WARN |

进程启动时间取 `/proc/<pid>/stat` 第 22 字段 + `/proc/stat` 的 `btime`；
**`/proc/<pid>` 目录的 mtime 不是启动时间**（实测差 1.5 小时，曾导致过错判）。

`verify.mjs` 覆盖 0–5 与 6 的静态部分。**真实提交**和 **delphi 冒烟**必须人工做一次，
因为它们会产生副作用（提交、外部模型调用），脚本不代劳。

### 「装齐」和「有效」是两件事

`verify.mjs` 的每个判据都是读文件、比哈希——它一次 `spawnSync` 都没有。所以它能在门禁
已经悄悄失效的机器上报告「12 个 skill × 5 个 agent 全部一致」。这不是假设：
上游 `xp-gate#732`（`mjs` 不在扩展名列表里）就让 Gate 3/4 对 `.mjs` 报 PASS/SKIP
却一个文件都没检查；该缺陷在 0.41.108 已修，但「装齐 ≠ 有效」这个判据照旧成立。

`audit.mjs` 补的是这一层：**建临时 git 仓库、种一个门禁该拦的缺陷、要求门禁自己说出来**，
并且同一条门禁在干净树上必须不拦（对照组）。只有对照组与实验组分开，才能证明这个「拦住」有意义。

十几行、三层分开报告：

| 层 | 查什么 | 靠什么 |
|---|---|---|
| 1 静态 | 磁盘一致性（版本、hooks、skill 副本、插件） | `verify.mjs --quick --json` |
| 2 灰盒 | 门禁是否真的拦住注入的缺陷 | `xp-gate check <id>`，实验组 + 对照组 |
| 3 全树 | 整棵树跑一遍 xp-gate 自己的 Gate 3（`GATE_SCOPE=all`），不看变更集；`SKIPPED` 判失败 | `hp-gate.mjs` 的后继：`full-tree.mjs`（见下） |

```bash
node scripts/audit.mjs          # 三层一起
node scripts/audit.mjs --gates  # 只跑灰盒
node scripts/audit.mjs --static # 只查磁盘一致性（等同 verify --quick）
```

判定里 `detected` 与 `blocked` 分开：Gate 8 遇密钥退出 1，Gate 2 报 `Found N clones`
但退出 0（实测有无克隆都是 0）。并成一个判定，不是冤枉 Gate 2 就是高估它。

**对照组自己被拦时判 `UNMEASURABLE`，不是 FAILED。** 实测环境：Gate 2 在本机控制组报
`Gate 2 FAILED: spawnSync npx ENOENT`——而 jscpd 5.4.3 明明在 PATH 上。根因在上游：
`lib/gate-runner.js` 探的是 `<root>/node_modules/jscpd/bin/jscpd`，但 jscpd 5.x 把 bin 改成了
`run-jscpd.js`；三条回退路径在 Windows 上全部失败，且失败原因各不相同——
`jscpd.cmd` → EINVAL（`.cmd` 必须有 shell）、`jscpd` → ENOENT（PATH 里是 shell 脚本）、
`npx` → ENOENT（同理）。也就是说 jscpd ≥ 5 + Windows 下 Gate 2 **永远**是这句话，
与代码好坏无关。把它当 FAILED 会让人以为「门禁坏了」，当 PASS 则是撒谎。
Gate 2 不阻塞构建，代价只是重复代码这条信号缺失。

### 依赖工具升级：默认每次都升（2026-12-11 反转了一次优化）

**需求**：每次重装都把门禁工具升到可达的最新版。

**它曾经消失过，而且消失理由是一次误读。** 2026-12-10 的性能优化做了三件事：

1. 测到 hadolint 的**下载**要 206 s（20–50 KB/s，占那次 33.7 分钟重装的 13%）；
2. 据此把全部二进制工具标成 `advisory`——这一步省掉的只是 1–2 s 的**查版本**，它根本不下东西；
3. 把升级改成**可选**（`--upgrade-tools`），于是默认重装不再升级任何东西。

所以重装变快是因为**不再升级**，不是因为哪里被优化了。同一台机器 2026-12-11
重测下载：hadolint 56.7 MB 用 8.3 s、gitleaks 8.2 MB 用 4.6 s（约 7 MB/s），
206 s 那个数字是带宽造成的，不是流程造成的。

**现在的规则**（`scripts/lib/tool-upgrade.mjs`）：

- 每个工具都查最新版，包括 `advisory` 的二进制——"报告要不要看这个数"和
  "要不要装新版本"是两个问题；
- 先查再下：已是最新就**不碰网络**，运行内缓存让阶段 2/6 的重复查询免费（issue #12）；
- 二进制装到**门禁正在执行的路径**（`which` 的结果），不制造第二份副本
  （xp-gate 的 `tool-audit.js` 记录过两个 56 MB 的 hadolint）；
- jq 不自动装：它来自发行版/包管理器，报告里只是存在性检查；它的落后会在
  `verify` 里报 WARN，但不会被本 skill 改写；
- 下载/安装失败**不中止重装**（旧版还能用，Gate 7 用现有的），但一定在 WARN 里点名：
  查不到最新版 ≠ 已是最新；
- dry-run（不加 `--apply`，默认模式）只**计划**、不下载、不安装。

**看哪里知道它真的升了**：阶段 3 输出 `将升级/已升级 <tool> <from> → <to>`，
末行是 `依赖工具：N 个已升级，M 个已是最新，K 个未升级（见上方 WARN）`；
`verify` 的 `gate tools` 行只要有一个工具落后就是 WARN（`advisory` 也一样），
不再出现"行里印着 `2.15.1 -> 2.16.1`、判定却是 PASS"。

### 检查才是花钱的那步（`--no-check-tools`，2026-12-17 实测）

**`--no-upgrade-tools` 挡错了地方。** 同一进程、同一份运行内缓存下拆开测
（load 0.32–0.84，三次采样）：

| 实测项 | 数值 |
|---|---|
| 冷启动 `toolReport({checkBinaries: true})` | **11.57 / 10.27 s**（首跑 38.55 s 含预热），**7 个真实网络查询** |
| 同一调用、运行内缓存已热 | 4.2 s（只剩本地探测） |
| `upgradeAll`（全部已是最新，dry） | **1 ms** |

升级只要 1 毫秒，是因为它需要的每一次查询都已由**紧接着跑过的检查**写进了
运行内缓存。所以 2.2.0 那个开关省掉的是免费的一步，真正花 10 秒的一步照跑。

7 个查询是 `npm:jscpd`、`pip:{lizard,checkov,semgrep}`、
`github:{hadolint,gitleaks,jqlang/jq}`（`npx` 随 node 走，无查询）。

**`--no-check-tools` 挡的才是这一步**：阶段 3 不再跑 `toolReport`，并把同一个开关
传给收尾的 `verify`——不传的话成本只是从阶段 3 挪到 `verify`，因为阶段 3 一旦不查，
缓存里就没有可命中的条目。跨两处约省 **14–16 s**。

**代价（有意选择，不是疏漏）**：没有 `toolRows` 就没有 `missing` 行，`verify` 的
`gate tools` 也报 SKIP 而不是 FAIL。`xp-gate doctor` 照样探测每个工具，但上游
`doctor-tool-checks.js` 对缺失工具给的是 `WARN`、不是 `FAIL`——
**所以缺失门禁工具不再让重装失败**。工具链已知良好、只是不想付网络时用它；
否则用 `--no-upgrade-tools`，它省得少但不丢这条 FAIL。

dry-run 的结尾提示会点名这个开关，因为没人告诉你的参数等于不存在。

### `full-tree.mjs`：全树复杂度，问 xp-gate 而不是自己量

**先读这一条**：这个技能长期写着「Gate 3 看不见 `.mjs`」，并据此养了一个自己的复杂度检查
`hp-gate.mjs`。**那条已不成立，那份检查已删除（2026-12-17）。**

上游 `xp-gate#732`（"Gates 3, 4, 9 and 10 skip .mjs/.cjs/.mts/.cts files entirely"）在
0.41.108 修复，2026-12-09 在本机复核过。0.41.91 及更早的 `LIZARD_EXTENSIONS` 是
`/\.(ts|tsx|js|jsx|py|go|java|swift|cpp|c|hpp|h|m|mm|kt|cs)$/`——**没有 `mjs`/`cjs`**，
于是同一段 CCN 8 的代码叫 `src/a.js` 会被 Gate 3 真的量出来并拦下，改名 `src/a.mjs`
就变成 `⏭️ SKIPPED – Complexity (no source files to check)`，一个函数都没量。
0.41.108 起正则以 `mjs|cjs|mts|cts` 打头；**2026-12-09 实测**：CCN 8 写进 `src/ax.mjs`
的提交被拦，改名 `.js` 同样被拦，对照组（无害改动）干净通过。

**同一把尺子量两遍只是重复。** 所以删掉 `hp-gate.mjs`、`lib/ccn.mjs` 与
`tests/ccn.test.mjs`，全树扫描改成跑 xp-gate 自己的 Gate 3：

```bash
node scripts/full-tree.mjs           # xp-gate check --all，只判其中 Gate 3 那一段
node scripts/full-tree.mjs --json    # 给 audit 第 3 层与 CI 用
```

**判据不是退出码，是「有没有真的量」。** `check --all` 是 report-only，恒退出 0；而 Gate 3
找不到可量文件时打印的是 `SKIPPED`，读起来和通过一模一样。所以：

- `PASSED` / `BLOCKED` → `measured: true`（lizard 跑过非空文件集），再看有没有超标；
- `SKIPPED`、报告里没有 Gate 3、进程超时或起不来 → `measured: false` → **判失败**；
- 段落在下一个 `━━━ Gate N` 或 `[xp-gate check` 统计行处截断——统计行写着 `10 passed`，
  让它进段落就是让统计替门禁作答；标题被 ANSI 上色也照样截断。

**为什么是 `check --all` 而不是单跑一个门禁。** Gate 3 看哪些文件由 `GATE_SCOPE` 决定，
CLI 只有 `--all` 会把它设成 `all`：`xp-gate check --gates 3` 是 diff scope（干净树上为空），
`xp-gate gate-3 --all` 会把 `--all` 当成路径解析。没有「单门禁 + 全树」的开关，只能读整份
报告里 Gate 3 那一段，代价是其余门禁的运行时间——这是「让拥有答案的工具来回答」的价钱。
实测（2026-12-17，load 0.7–1.2，三次采样）：`full-tree` 16–26 s，`audit --gates` 25–28 s；
删掉前 `hp-gate` 只要 4.5 s，因为它只跑一把尺子、且只跑一个扩展名列表。

**「扫到 0 个」按失败处理**，这条规则换过两次载体、从没变过：`hp-gate` 第一版漏了 `--csv`
（lizard 什么都不输出），第二版读错列（`columns[0]` 是行数、`columns[1]` 才是 CCN），
两次都 0 条违规、报「全部达标」，而树里有一个 CCN 22 的函数。现在这个位置是 `measured`。
lizard CSV 的列序归 xp-gate 管，本仓库不再解析它的输出。

**补偿不会自己退休，所以有测试盯着上游。** `scripts/lib/regressions.mjs` 把「上游可能再犯的
缺陷」列成表，每行带一个 `lister`：它读**活装的** `gates/common.ts`，回答「这个洞还在吗」。
`tests/regressions.test.mjs` 今天是绿的（洞已关），**上游若再把 `mjs` 从正则里拿掉它就变红**，
并且失败信息会点名此刻真正兜底的两处（`full-tree.mjs` 与灰盒的 Gate 3 用例）。
2026-12-09 之前本节一直说门禁看不见 `.mjs`，而 0.41.108 早就修了——是这个读活装文件的测试
把陈旧结论挖出来的。

**上游若再退回，三处都不会静默放过**：`tests/regressions.test.mjs` 读正则直接变红；
灰盒第 2 层的 Gate 3 用例种的是 **`.mjs`** 缺陷（种 `.js` 证明不了 ESM 被看见）；
`full-tree.mjs` 会因为 `SKIPPED` 而失败。

### 改完跑什么：`npm run check`（不要凭感觉全量跑）

**验证成本必须跟改动规模匹配。** 实测：一轮为验证两处小改动跑了 **4 次全量测试（394 s）**，
其中 2 次树里什么都没改；`mutation` 4 次、`audit` 5 次、`hp-gate` 6 次。代价与改动无关，
结果就是让人**少验证**——而这套工具存在的理由恰恰是「不许跳过验证」。

```bash
npm run check                 # 按 git status 自动选档
npm run check -- --dry-run    # 只看会跑什么
npm run check -- --full       # 发版级：加 mutation
npm run check -- --base origin/main
```

| 改动范围 | 跑什么 | 实测代价 |
|---|---|---|
| 只改 `*.md` | 什么都不跑 | 0 |
| 只改 `tests/` | **只跑改动的测试文件** | 0.16 s / 文件 |
| 改 `scripts/lib/*.mjs` | 全量测试 + `full-tree` | 14–22 s + 16–26 s |
| 改 `scripts/*.mjs`（入口） | 再加 `audit --gates`（其第 3 层就是全树） | +25–28 s |
| 发版前 | 再加 `mutation` | +145 s |

代价是 2026-12-17 在 load 0.7–1.2 下采样；`hp-gate` 还在时同一档只要 4.5 s。
`entry` 档不再单独跑 `full-tree`——`audit --gates` 的第 3 层就是它，同一份答案跑两遍
不是更多验证。

**重的是 `mutation`、`audit --gates` 与 `full-tree`，不是单元测试。** 分级砍的是前者。
混改动取**最严**的一档：不能让一个文档改动把同一次提交里的库改动藏起来。

**`mutation` 被 Ctrl-C 会留下被注入缺陷的源码。** 实测发生过：`backups.mjs` 的
`pruneBackups` 停在 `stampedNames(root).slice(keep)`——一个会删掉所有 agent 备份的真实缺陷，
就躺在工作树里等着被提交。现在 `mutation.mjs` 会在启动时检查 `.mutation-state/` 并自动
还原，同时在 SIGINT/SIGTERM 上恢复后退出。

改这个 skill 的代码后跑 `node scripts/mutation.mjs`：往生产代码注入当前变异表里的全部缺陷
（2026-12-18 为 35 个，以 `scripts/lib/mutations.mjs` 的 `MUTATIONS` 为准），全部必须被测试抓到。
全绿只证明「测试和代码看法一致」，不证明「代码错了测试会知道」——
第一版 `pruneDeadRoots` 的测试就是这么假通过的。`error` 单独作为一种结果，避免
「测试跑不起来」被误报成「变异存活」；`SKIPPED`（锚点过期）同样单独报告，
因为锚点失配的变异什么也没验证，静默跳过会让门禁看起来还是绿的。

## 多 agent 矩阵

**只扫描「目录存在」会把已卸载的 agent 算进来**——配置目录和 `skills/` 在卸载后
通常原样保留（实测本机 15 个目录里 4 个是 79–271 天没动过的残留）。因此每个根都做
活性判定，三级证据依次为：

1. **桌面/IDE 安装目录存在**（Qoder CN、Trae CN、WorkBuddy、CodeBuddy、Doubao Work 等）；
2. **CLI 能从合并后的 PATH 解析到**（`opencode`、`dws`、`claude`、`codex`、`pi`、`dsh` 等）；
3. **agent 配置目录近 30 天有写入**（DSH 这类二进制不在 PATH 上的情况靠它兜底）。

`.agents/skills` 是多个 agent 共用的技能仓库（`skill-lock.json` 由技能安装器维护），
单独标记为 shared，不算 agent。判定为残留的根默认不分发；`verify` 只把它们列为 WARN，
不计入 skills 一致性。`--include-all` 可强制分发。

已知 agent 与集成方式：

| Agent | skills 根 | xp-gate 集成 |
|---|---|---|
| Qoder / Qoder CN | `~/.qoder/skills`、`~/.qoder-cn/skills` | 全局 hooks + skills；external-only 下不部署 agents |
| OpenCode | `~/.config/opencode/skills` | skills + `@boyingliu01/opencode-plugin` |
| DSH | `~/.dsh/skills` | skills + profile 里的 `@boyingliu01/dsh-plugin-xp-gate` |
| DWS | `~/.dws/skills` | skills |
| Trae CN | `~/.trae-cn/skills` | skills（CLI 不认，脚本直接分发） |
| WorkBuddy | `~/.workbuddy/skills` | skills（同上） |
| CodeBuddy / Doubao Work / Pi | 各自 `skills` 根 | skills（同上） |
| 共享仓库 | `~/.agents/skills` | shared，多 agent 的符号链接指向这里 |

新 agent 只要遵守 `<root>/<name>/SKILL.md` 约定，把根目录放进扫描范围即可，脚本无需改。

**本 skill 不删除残留的 agent 目录**：这些目录里有用户数据（`.dsh/sessions`、
`.dws/token.json`、`.codex/*.sqlite`、Cline 的 `secrets.json`）和共享技能符号链接，
批量删除属于另一个工具的职责。`reinstall` 只做两件事：不分发、以及清掉
`install-skill` 因「目录存在」而误写入残留目录的副本（逐字节比对后才删）。

## 维护

- 改内容只改 canonical 一处，再跑 `install.mjs` 同步；不要在某个 agent 副本里单独改。
- 上游修掉某个陷阱后，删掉 SKILL.md 表格与脚本里对应的补偿分支，并在提交信息里注明。
- 本 skill 不属于 xp-gate 发布包；`xp-gate uninstall` 和 `update-skill --all` 都不会碰它。
