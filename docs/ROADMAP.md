# 下一步演进计划（Roadmap）

本文档记录 `magpie-agent-tianshu-harness` 在完成 9 项 Bug 与边界缺陷修复之后，按优先级规划的后续功能演进、工程化建设与社区生态同步路线。

---

## 阶段一：工程化与稳定性基座（已落地本地，待发版）

### 1.1 跨平台 GitHub Actions CI — [x] 已完成
- 已创建 `.github/workflows/ci.yml`，覆盖 `windows-latest`、`macos-latest`、`ubuntu-latest` × Node `20`、`22` 矩阵，自动执行 `npm run check`、`npm test` 与 `npm pack --dry-run`。

### 1.2 变更日志与 GitHub Releases 规范 — [x] 已完成
- 已新增根目录 `CHANGELOG.md`，并随 `v2.5.2` 同步创建 GitHub Release。

### 1.3 发版同步（`v2.5.2`） — [x] 准备就绪
- 本轮 9 项 Bug 修复与全部阶段二/三新特性统一以 **`v2.5.2`** 发布至 GitHub（含 Release）与 npm；项目全景与历史沿革归档在 [docs/PROJECT_HISTORY.md](./PROJECT_HISTORY.md)。

---

## 阶段二：CLI 诊断增强与多端扩展（已全部落地本地）

### 2.1 `magpie-tianshu doctor` 一键体检命令 — [x] 已完成
- 已实现 `doctor.mjs` 并接入 `cli.mjs`（支持 `magpie-tianshu doctor [--json] [--no-network]`），零密钥输出，覆盖控制文件、未决恢复日志、多数据根权限与软链接、`config.json`/`provider-keys.json` 漂移、本地网关 TCP 连通性与冲突天枢插件检测。

### 2.2 Linux 桌面端首次启动前自动发现 — [x] 已完成
- 已在 `targets.mjs` 中补充 Linux 桌面二进制、`.desktop` 启动项与 Flatpak 安装痕迹检测。

### 2.3 透传更多天枢 4.1.54+ 模型元数据 — [x] 已完成
- 已在 `tianshu.agent.js` 与 `schema.mjs` 中完整透传 `supportsVideo` 与 `supportsImageGen` 字段并纳入收敛比对。

### 2.4 可选渠道编排策略 — [x] 已完成
- 已在 `schema.mjs` 与 `bridge.mjs` 中支持 `MAGPIE_TIANSHU_EXCLUDE_PREFIXES`（排除前缀）与 `MAGPIE_TIANSHU_CHANNEL_MODE=single`（单通道合并至 `auto-magpie`），并纳入 `want.hash` 与轮询指纹。

---

## 阶段三：Schema 契约守护与社区生态同步

### 3.1 天枢 4.1.54+ Schema 契约快照测试 — [x] 已完成
- 已新增 `contract.test.mjs` 并纳入 `npm test`，固化 4.1.54+ Provider / Model / Pricing / Capabilities / EndpointPolicy 字段白名单、跨平台路径优先级与打包清单契约。

### 3.2 同步 `magpie-community/plugins` 商店简介 — [ ] 按需触发（暂不提交）
- 保持暂不向社区提 PR；待 `v2.5.2` 正式发版并经你确认后再按需提交 `registry.json` 的 `summary` 更新 PR。

---

## 状态速览

| 优先级 | 任务项 | 当前状态 |
| :---: | :--- | :---: |
| **P0** | 跨平台 GitHub Actions CI + `CHANGELOG.md` + `docs/PROJECT_HISTORY.md` | 已完成 |
| **P1** | `magpie-tianshu doctor` 一键体检命令 | 已完成 |
| **P1** | Linux 桌面端探测 + `supportsVideo`/`supportsImageGen` 透传 | 已完成 |
| **P2** | 可选渠道过滤/单通道策略 + `contract.test.mjs` 契约测试 | 已完成 |
| **P0** | 统一 `v2.5.2` 发布至 GitHub（含 Release）与 npm | 执行中 |
| **P2** | `magpie-community/plugins` `registry.json` 简介同步 PR | 暂不提交（按需） |
