# AGENTS.md — reinstall-xp-gate

本仓库是 xp-gate 的**生命周期维护**技能：卸载、重装、重装后的验收。
它本身不随 xp-gate 发布包分发，因为它必须在 `uninstall --purge` 之后仍然存在。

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
