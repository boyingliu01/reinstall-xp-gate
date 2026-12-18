# AGENTS.md — reinstall-xp-gate

本仓库是 xp-gate 的**生命周期维护**技能：卸载、重装、重装后的验收。
它本身不随 xp-gate 发布包分发，因为它必须在 `uninstall --purge` 之后仍然存在。

## 质量定义（用户定义，检查时照此判定）

质量检查分**内部**与**外部**两条。两者都达标，才叫「达标」。

### 内部质量达标

> **全仓代码全部符合 xp-gate 的质量门禁要求。**

判据是**门禁自己说的**，不是本地测试绿了。具体表示：

- `node scripts/check.mjs` 通过（分档：`tests` / `lib` / `entry` / `full`）；
- `node scripts/full-tree.mjs` 通过（xp-gate 自己的 Gate 3 扫全树，CCN ≤ 5，
  且**真的量过**——`SKIPPED` 按未测量判失败，不当通过）；
- `node scripts/audit.mjs` 通过（灰盒：门禁真的拦得住注入的缺陷，且对照组干净；
  第 3 层就是上面的全树复杂度）；
- 发版前 `node scripts/mutation.mjs`，当前为 35/35（以 `scripts/lib/mutations.mjs` 的 `MUTATIONS` 为准，全部被测试抓到）；
- 工作树被 xp-gate 的 pre-commit / pre-push 钩子放行，无 FAIL 门禁。

**「全仓」的含义**：不接受「只检查了改动文件」。`full-tree` 与 `audit` 扫全量，
`check` 的档位只决定跑得多重，不决定是否豁免某个文件。

### 外部质量达标

> **没有 open issue，没有未关闭的已知缺陷。**

判据：

- `gh issue list --state open` 为空；
- 仓库里没有未关闭的已知缺陷记录——包括 `TODO.md` 中未标为完成/否决的条目、
  `CHANGELOG` 的「Unreleased」里挂着的待修项、以及代码中指向未修复缺陷的
  `TODO`/`FIXME`/`XXX` 注释；
- 依赖（xp-gate CLI、两个插件、门禁工具）没有已知的落后版本带来的缺陷。

**注意区分「缺陷」与「已否决的方案」**：`TODO.md` 里明确写了被否决/不再做的条目
不算未关闭缺陷，它们是决策记录。

## 检查频率与方式

用户会**频繁**要求检查内外部质量。标准做法：

```bash
# 内部
node scripts/check.mjs          # 按改动分档，最常用的入口
node scripts/full-tree.mjs      # 全树复杂度（xp-gate Gate 3, GATE_SCOPE=all）
node scripts/audit.mjs          # 灰盒，确认门禁仍有效
node scripts/mutation.mjs       # 仅发版前

# 外部
gh issue list --state open      # 必须为空
grep -rn "TODO\|FIXME\|XXX" scripts/ tests/   # 逐个确认是否真有未修缺陷
cat TODO.md                     # 未完成项与已否决项分开看
git status --short              # 工作树干净，否则等于有未提交的「已知缺陷」
```

### 报告格式

按内部、外部两块分别给出结论，每块先给**达标/不达标**，再给证据。
不达标必须点名具体门禁或具体 issue，不能只说「有问题」。

**禁止为了让检查变绿而修改证据或配置。** 失败即如实报告。

## 本仓库的既有陷阱（会误导质量判断）

以下是实测踩过的，检查时先排除，不要从头重查：

| 陷阱 | 表现 | 处置 |
|---|---|---|
| 代理掐断 TLS | `https_proxy` 指向的代理 CONNECT 返回 200 后掐断握手，`gh`/`curl`/`pip`/`npm` 全部间歇失败；pnpm 还会**静默回退到旧缓存**并报「最新版是旧版本」，看起来像镜像源没同步 | 已由 `scripts/lib/cross-egress.mjs` 自动绕过；判定网络问题时先跑 `env -i curl` 对照 |
| 测试断言的是机器而非代码 | 本地全绿、CI 全红。已发生 4 次：`no_proxy` 存在性、读「已安装的 xp-gate」、stub 错 seam（`pythonBin` vs `pipToolRuntime`） | 用干净环境验：`env -u https_proxy -u HTTPS_PROXY -u http_proxy -u HTTP_PROXY -u no_proxy -u NODE_USE_ENV_PROXY node --test tests/*.test.mjs` |
| 裸 `git` 没有 hook 子命令 | `bash -c` 不读启动文件，裸 `git` 解析到系统老版本 | 用 `/home/bull/.local/git-2.56/usr/bin/git` |
| `verify.mjs` 只读文件不比行为 | 能在门禁已失效的机器上报告「12 skills × 3 agents 全部一致」 | 内部质量必须同时跑 `audit.mjs`，它才真正执行门禁 |
| 清空的 skill 目录 | 卸载后留下空目录会让 doctor 报 12 个 FAIL | `rmdir <root>/skills`，2.2.2 起脚本自动处理 |
| doctor 报的「插件最新版」 | 可能是 CLI 的版本串味（上游缓存只按时间不按包名） | 以 `npm view <pkg> version` 为准 |
