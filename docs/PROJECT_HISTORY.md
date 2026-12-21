# 项目全景与架构档案（`magpie-agent-tianshu-harness`）

> 本文档作为长期维护参考档案，记录 `magpie-agent-tianshu-harness` 当前整体架构、核心技术不变量、模块清单、关键演进节点与维护检查点（逐版明细见 [CHANGELOG.md](../CHANGELOG.md)）。

---

## 一、项目定位与当前全景

| 维度 | 当前状态 |
| :--- | :--- |
| **npm 包名** | `magpie-agent-tianshu-harness`（当前版本：`2.6.1`） |
| **GitHub 仓库** | `LUMOGRESS/magpie-agent-Tianshu-harness`（默认分支 `master`） |
| **发现与分发渠道** | 通过 GitHub topic `magpie-plugin` 与 npm `package.json`（`magpie.agent` 自动识别为 `kind: "agent"`）由 Magpie 原生发现；注：`magpie-community/plugins` 已于 `2026-12-18`（`812a8c0`）改为仅收录其自有仓库包。 |
| **目标兼容版本** | **Tianshu·Lyra 1.0+**（Windows / macOS / Linux 桌面端与 CLI 全覆盖） |
| **Magpie 能力适配** | 支持 Magpie 原生 `agent.settings` 与 Agents Details 官网/简介卡片（兼容至 `0.1.69xx+`，向下兼容旧版环境变量） |
| **运行环境与依赖** | Node.js `>= 20`（兼容 Magpie 内置 Bun 宿主）、**0 外部依赖**、13 个发布文件 |
| **自动化验证** | `npm run check`（9 模块）+ `npm test`（单元/集成/契约全量测试）+ GitHub Actions 跨平台 CI（Ubuntu/Windows × Node 20/22/24 + macOS × Node 24，共 7 项） |

---

## 二、架构与核心模块清单

项目采用 **Magpie 官方双模块模式**，将“沙盒意图采集”与“多端磁盘原子同步”彻底解耦：

```text
Magpie Agents / CLI
   │
   ▼  (moejs 纯沙盒，零 Node API)
tianshu.agent.js ──► ~/.config/magpie-tianshu/connection.json
                              │
                              ▼  (fs.watch + 750ms stat 守卫)
index.mjs ──► bridge.mjs ◄── fs-txn.mjs / schema.mjs / targets.mjs
   │               │
   │               ├──► Windows 桌面便携: <installDir>\TianshuData\.rivet
   │               ├──► 桌面存储设置:     app.tianshu.desktop/launcher.json
   │               ├──► 环境变量覆盖:     MAGPIE_TIANSHU_* / RIVET_*
   │               └──► 平台默认目录:     %LOCALAPPDATA%\.rivet (Win) | ~/.rivet (Unix)
   │
   └──► 运维与体检 CLI: cli.mjs (status | sync | restore [--disconnect] | doctor [--json] [--no-network])
```

### 发布包内文件（npm 包共 13 个，含 `package.json`）

| 文件 | 职责 |
| :--- | :--- |
| `tianshu.agent.js` | Magpie moejs 沙盒入口（零导入、零 Node API）：仅导出 `CONTROL_FILE`、`agent`、`connect`；声明 `id: "tianshu"`、`aliases: ["rivet", "tianshu-lyra"]`、`model: "model"`、官网与双语简介（`website` / `description` / `descriptions`）及 3 项中英文原生 `settings`，输出干净控制意图 JSON（含顶层 `gatewayKey` 供 Magpie 追踪接入标记）与多模态元数据。 |
| `index.mjs` | Magpie 共享 Bun 插件宿主单例入口：仅导出 `default` 返回 `{}`（不产生伪供应商），启动后台桥接并在正常退出时同步刷新。 |
| `bridge.mjs` | 多根配置同步编排引擎：孤立 `*-magpie` 清理、`provider-keys.json` 单一事实源校验、`keyRef` 迁移零循环收敛、空闲轮询指纹缓存、遵循 `settingsKept` 的无损断开还原与只读诊断接口 `diagnoseTarget()`。 |
| `fs-txn.mjs` | 稳定底层磁盘事务与锁原语：原子 temp+rename 写入（含 Windows 句柄重试）、叶节点软链接/NTFS 联接点拒绝、跨进程 PID 锁回收（依赖 `proc.mjs`）与崩溃恢复日志（`state.json.pending`）。 |
| `schema.mjs` | Tianshu·Lyra Schema 映射与契约规则：按订阅前缀自动分渠道（`<software>-magpie` / 非 ASCII `ch-<hash8>-magpie` / `auto-magpie`，永不占用 `magpie` 键）、`endpointNetworkPolicy` 私网白名单（含 `net.BlockList` + IPv4-mapped IPv6 + Fake-IP `fc00::/18` + CGNAT）、推理能力、美元/百万 token 换算、多模态字段与三级优先级渠道策略（env > GUI settings > default）。 |
| `targets.mjs` | 跨平台数据根发现：复刻 Tianshu·Lyra 优先级并支持 `settings.customHomes`；Windows 注册表中英文（`Tianshu`/`天枢`）扫描 + UTF-8/GB18030 解码 + 非阻塞 SWR 异步刷新；Windows 引号清洗；macOS `.app` 与 Linux AppImage/`.desktop`/Flatpak 探测。 |
| `proc.mjs` | 跨平台 PID 存活检测（含 Linux `/proc/<pid>/stat` 僵尸进程识别），支撑安全回收过期锁文件。 |
| `doctor.mjs` | 只读、零密钥泄露的一键体检模块：检查控制文件与生效策略来源（`env`/`settings`/`auto`）、恢复日志、桥接状态文件、多目标权限与软链接、配置/缓存漂移、本地网关 TCP 连通性与冲突天枢插件。 |
| `cli.mjs` | `magpie-tianshu` CLI 入口，严格校验子命令参数，支持 `status`、`sync`、`restore [--disconnect]`、`doctor [--json] [--no-network]`。 |
| `package.json` / `README.md` / `LICENSE` / `NOTICE` | 包元数据（`bin` 遵循 npm 11 规范无 `./` 前缀、双语 `magpie.summary` ≤ 300 UTF-8 字节）、图文文档与图标版权声明。 |

### 仓库内研发与测试文件（不打入 npm 包）

| 文件 / 目录 | 作用 |
| :--- | :--- |
| `tianshu.test.mjs` | `tianshu.agent.js` 纯沙盒约束、模型规范化、`schema.mjs` 分渠道/私网策略/推理/定价与 `providerEquivalent` 单测。 |
| `bridge.test.mjs` | 多根完整生命周期（迁移收敛与网关密钥轮换）、热切换、跨进程锁重试、崩溃日志恢复、孤立渠道清理、`restore --disconnect`、`doctor` 与 CLI 参数校验测试。 |
| `contract.test.mjs` | Tianshu·Lyra 1.0+ Provider / Model / Pricing / Capabilities / EndpointPolicy 字段白名单、Magpie `checkSettings()`、`Desc.check()`、渠道策略、跨平台路径优先级与打包清单契约快照测试。 |
| `.github/workflows/ci.yml` | 跨平台 CI 工作流（`ubuntu-latest` / `windows-latest` × Node 20/22/24 + `macos-latest` × Node 24）。 |
| `assets/` | `hero-banner.jpg`、`architecture.svg`、`channel-sync.svg`（README 图示源资产）。 |
| `CHANGELOG.md` / `docs/PROJECT_HISTORY.md` | 变更日志与本文档。 |

---

## 三、天枢配置与桥接核心技术不变量（升级维护红线）

后续适配 Tianshu·Lyra 后续版本时，以下 6 条契约不变量不可破坏：

1. **`provider.name === mapKey`**：`stripProviderKeys()` 按 `provider.name` 写入 `provider-keys.json`，而 `injectProviderKeys()` 与凭证解析按 map key 读取，两者必须严格一致。
2. **`provider-keys.json` 防遮蔽与零循环收敛**：首次加载后天枢界面只读 `provider-keys.json` 且会将 `apiKey` 加密迁移到 `secrets.json`（改写为 `keyRef`）。桥接层在写入新配置或轮换密钥时需清除托管渠道的旧 `provider-keys.json` 缓存条目，并在下次扫描时将已迁移的 `keyRef` 识别为等价收敛（`up_to_date`）。
3. **本地/私网网关必须注入 `endpointNetworkPolicy`**：`origin` 必须严格等于 `new URL(baseUrl).origin` 且 `allowPrivateNetwork: true`，否则回环/私网/Fake-IP 探测与多模态请求会触发 `endpoint_private_network_denied`。
4. **Windows 路径不得指向 `%USERPROFILE%\.rivet`**：Windows 桌面端便携模式在 `<installDir>\TianshuData\.rivet`，CLI 默认在 `%LOCALAPPDATA%\.rivet`。
5. **绝不占用字面量 `magpie` 键且保留 `null` 墓碑**：所有插件托管渠道使用 `<slug>-magpie` / `auto-magpie` / `ch-<hash8>-magpie` 命名空间，不覆盖用户手配供应商、不复活已删除的预设（`null`）。
6. **`tianshu.agent.js` 保持纯 moejs 零导入**：不能出现 `import`、`require`、`process.` 或 `node:` 引用；`index.mjs` 仅导出 `default` 返回 `{}`。

---

## 四、架构演进摘要

> 完整逐版变更记录详见 [CHANGELOG.md](../CHANGELOG.md)，以下仅保留影响架构方向的关键转折点：

- **单文件阶段（`v1.0.x` ～ `v2.0.x`）**：早期 moejs 单文件静态写入 `~/.rivet/config.json` 并完成社区商店登记（PR #1440）；随天枢演进出多根便携目录、`provider-keys.json` 缓存与私网校验后停止扩展。
- **双模块全面重建与工程闭环（`v2.5.0` ～ `v2.5.3`）**：拆分为 `tianshu.agent.js` + Bun 伴生桥接层，解决多端自动发现、缓存收敛、无损回滚与 `magpie-tianshu doctor` 体检，接入 Magpie 原生 `agent.settings` 图形化配置。
- **Tianshu·Lyra 1.0+ 与长期可维护架构（`v2.6.0`）**：全面对齐闭源正式版 **Tianshu·Lyra 1.0.0** 与 `yetone/magpie` `0.1.65xx`（新增 `tianshu-lyra` 别名、macOS/Linux Lyra 探测、Fake-IP 与本地网关密钥轮换回归测试），将底层事务与锁原语抽离至 `fs-txn.mjs`，并升级 CI 矩阵至 Node `20 / 22 / 24`。

---

## 五、后续维护检查清单

1. **Tianshu·Lyra 发布新版本时**：（公开源码仓 `huiliyi37/Tianshu-harness` 已停更于 `v3.37.4`，Lyra 采用在线引导器闭源增量更新）通过实机观察脱敏后的 `config.json` / `provider-keys.json` / `launcher.json` 与前端更新说明核对字段变化，先更新 `contract.test.mjs` 契约白名单再调整 `schema.mjs` / `targets.mjs`。
2. **Magpie 更新插件协议时**：核对上游 `internal/agentplug/agentplug.go`（`Desc` / `checkSettings`）与 `internal/agent/plugged.go`，同步更新 `contract.test.mjs` 并在真实 Magpie 隔离沙箱回归验证。
3. **每次发版前**：
   - 运行 `npm run check && npm test && npm pack --dry-run`（确认零告警、测试/文档未混入 tarball）；
   - 确认全仓无本机路径或个人订阅信息泄漏，且 `git status` 仅包含预期变更；
   - 更新 `package.json` 版本号与 `CHANGELOG.md`，打 `vX.Y.Z` Tag、创建 GitHub Release 并完成 `npm publish --access public`。
4. **插件发现元数据维护**：保持 GitHub 仓库 topic 包含 `magpie-plugin`、仓库 About/Website 与 `package.json` 的 `magpie.agent` / `magpie.summary` 准确同步，以便 Magpie 的 GitHub 与 npm 自动发现正确展示本插件。
