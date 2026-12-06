# 项目全景与架构档案（`magpie-agent-tianshu-harness`）

> 本文档作为长期维护参考档案，记录 `magpie-agent-tianshu-harness` 当前整体架构、核心技术不变量、模块清单、关键演进节点与维护检查点（逐版明细见 [CHANGELOG.md](../CHANGELOG.md)）。

---

## 一、项目定位与当前全景

| 维度 | 当前状态 |
| :--- | :--- |
| **npm 包名** | `magpie-agent-tianshu-harness`（当前版本：`2.5.3`） |
| **GitHub 仓库** | `LUMOGRESS/magpie-agent-Tianshu-harness`（默认分支 `master`） |
| **社区注册状态** | 已合并入 `magpie-community/plugins` `registry.json`（PR #1440，`kind: "agent"`，不锁版本号，自动拉取 npm `latest`） |
| **目标兼容版本** | 天枢（Tianshu / rivet harness）**`4.1.54+`**（Windows / macOS / Linux 桌面端与 CLI 全覆盖） |
| **Magpie 能力适配** | 支持 Magpie `0.1.51xx+` 原生 `agent.settings` 图形化配置（向下兼容旧版 Magpie 环境变量） |
| **运行环境与依赖** | Node.js `>= 20`（兼容 Magpie 内置 Bun 宿主）、**0 外部依赖**、12 个发布文件（约 `41 kB`） |
| **自动化验证** | `npm run check`（8 模块）+ `npm test`（单元/集成/契约全量测试）+ GitHub Actions 跨平台 CI（Win/macOS/Linux × Node 20/22） |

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
index.mjs ──► bridge.mjs ◄── schema.mjs / targets.mjs / proc.mjs
   │               │
   │               ├──► Windows 桌面便携: <installDir>\TianshuData\.rivet
   │               ├──► 桌面存储设置:     app.tianshu.desktop/launcher.json
   │               ├──► 环境变量覆盖:     MAGPIE_TIANSHU_* / RIVET_*
   │               └──► 平台默认目录:     %LOCALAPPDATA%\.rivet (Win) | ~/.rivet (Unix)
   │
   └──► 运维与体检 CLI: cli.mjs (status | sync | restore [--disconnect] | doctor [--json] [--no-network])
```

### 发布包内模块（`package.json` `files[]`，共 12 文件）

| 文件 | 职责 |
| :--- | :--- |
| `tianshu.agent.js` | Magpie moejs 沙盒入口（零导入、零 Node API）：仅导出 `CONTROL_FILE`、`agent`、`connect`；声明 `id: "tianshu"`、`model: "model"` 与 3 项中英文原生 `settings`（`channel-mode` / `exclude-prefixes` / `custom-homes`），输出干净控制意图 JSON（含顶层 `gatewayKey` 供 Magpie 追踪接入标记）与多模态元数据。 |
| `index.mjs` | Magpie 共享 Bun 插件宿主单例入口：仅导出 `default` 返回 `{}`（不产生伪供应商），启动后台桥接并在正常退出时同步刷新。 |
| `bridge.mjs` | 核心多根同步引擎：原子 temp+rename 写入（含 Windows 句柄重试）、跨进程 PID 锁与退避重试、崩溃恢复日志（`state.json.pending`）、叶节点软链接/NTFS 联接点拒绝、孤立 `*-magpie` 清理、`provider-keys.json` 单一事实源校验、4.1.54 `keyRef` 迁移零循环收敛、空闲轮询指纹缓存、遵循 `settingsKept` 的无损断开还原与只读诊断接口 `diagnoseTarget()`。 |
| `schema.mjs` | 4.1.54+ Schema 映射与契约规则：按订阅前缀自动分渠道（`<software>-magpie` / 非 ASCII `ch-<hash8>-magpie` / `auto-magpie`，永不占用 `magpie` 键）、`endpointNetworkPolicy` 私网白名单（含 `net.BlockList` + IPv4-mapped IPv6 + CGNAT）、推理能力、美元/百万 token 换算、多模态字段（`supportsVision` / `supportsVideo` / `supportsImageGen`）与三级优先级渠道策略（env > GUI settings > default）。 |
| `targets.mjs` | 跨平台数据根发现：复刻天枢 4.1.54 `paths.ts` 优先级并支持 `settings.customHomes`；Windows 注册表中英文（`Tianshu`/`天枢`）扫描 + UTF-8/GB18030 解码 + 非阻塞 SWR 异步刷新；Windows 引号清洗；macOS `.app` 与 Linux `.desktop`/Flatpak 探测。 |
| `proc.mjs` | 跨平台 PID 存活检测（含 Linux `/proc/<pid>/stat` 僵尸进程识别），支撑安全回收过期锁文件。 |
| `doctor.mjs` | 只读、零密钥泄露的一键体检模块：检查控制文件与生效策略来源（`env`/`settings`/`auto`）、恢复日志、桥接状态文件、多目标权限与软链接、配置/缓存漂移、本地网关 TCP 连通性与冲突天枢插件。 |
| `cli.mjs` | `magpie-tianshu` CLI 入口，严格校验子命令参数，支持 `status`、`sync`、`restore [--disconnect]`、`doctor [--json] [--no-network]`。 |
| `package.json` / `README.md` / `LICENSE` / `NOTICE` | 包元数据（`bin` 遵循 npm 11 规范无 `./` 前缀、双语 `magpie.summary` ≤ 300 UTF-8 字节）、图文文档与图标版权声明。 |

### 仓库内研发与测试文件（不打入 npm 包）

| 文件 / 目录 | 作用 |
| :--- | :--- |
| `tianshu.test.mjs` | `tianshu.agent.js` 纯沙盒约束、模型规范化、`schema.mjs` 分渠道/私网策略/推理/定价与 `providerEquivalent` 单测。 |
| `bridge.test.mjs` | 多根完整生命周期（模拟 4.1.54 迁移）、热切换、跨进程锁重试、崩溃日志恢复、孤立渠道清理、`restore --disconnect`、`doctor` 与 CLI 参数校验测试。 |
| `contract.test.mjs` | 天枢 4.1.54+ Provider / Model / Pricing / Capabilities / EndpointPolicy 字段白名单、多模态字段、渠道策略、跨平台路径优先级与打包清单契约快照测试。 |
| `.github/workflows/ci.yml` | 跨平台 CI 工作流（`ubuntu-latest` / `macos-latest` / `windows-latest` × Node 20 / 22）。 |
| `assets/` | `hero-banner.jpg`、`architecture.svg`、`channel-sync.svg`（README 图示源资产）。 |
| `CHANGELOG.md` / `docs/PROJECT_HISTORY.md` | 变更日志与本文档。 |

---

## 三、天枢 4.1.54+ 核心技术不变量（升级维护红线）

后续适配天枢 4.2+ / 5.x 时，以下 6 条不变量不可破坏：

1. **`provider.name === mapKey`**：4.1.54 `stripProviderKeys()` 按 `provider.name` 写入 `provider-keys.json`，而 `injectProviderKeys()` 与凭证解析按 map key 读取，两者必须严格一致。
2. **`provider-keys.json` 防遮蔽与零循环收敛**：首次加载后天枢界面只读 `provider-keys.json` 且会将 `apiKey` 加密迁移到 `secrets.json`（改写为 `keyRef`）。桥接层在写入新配置时需清除托管渠道的旧 `provider-keys.json` 缓存条目，并在下次扫描时将已迁移的 `keyRef` 识别为等价收敛（`up_to_date`）。
3. **本地/私网网关必须注入 `endpointNetworkPolicy`**：`origin` 必须严格等于 `new URL(baseUrl).origin` 且 `allowPrivateNetwork: true`，否则 4.1.54 探测与多模态请求会触发 `endpoint_private_network_denied`。
4. **Windows 路径不得指向 `%USERPROFILE%\.rivet`**：4.1.54 Windows 桌面端便携模式在 `<installDir>\TianshuData\.rivet`，CLI 默认在 `%LOCALAPPDATA%\.rivet`。
5. **绝不占用字面量 `magpie` 键且保留 `null` 墓碑**：所有插件托管渠道使用 `<slug>-magpie` / `auto-magpie` / `ch-<hash8>-magpie` 命名空间，不覆盖用户手配供应商、不复活已删除的预设（`null`）。
6. **`tianshu.agent.js` 保持纯 moejs 零导入**：不能出现 `import`、`require`、`process.` 或 `node:` 引用；`index.mjs` 仅导出 `default` 返回 `{}`。

---

## 四、关键架构演进里程碑

> 详细逐版本变更列表见 [CHANGELOG.md](../CHANGELOG.md)，此处仅保留影响架构决策的关键节点。

- **`v1.0.x` ～ `v2.0.x`（早期单文件阶段）**：仅用单文件 moejs 静态写入 `~/.rivet/config.json`，完成了 `magpie-community/plugins`（PR #1440）社区登记；天枢升级至 `4.1.54+` 后因 Windows 路径变化、`provider-keys.json` 缓存遮蔽与 `endpointNetworkPolicy` 私网校验而被双模块架构取代。
- **`v2.5.0` ～ `v2.5.1`（2026-11-28，双模块重建与脱敏）**：引入零依赖 Bun 伴生桥接层，解决天枢 4.1.54+ 多端发现、缓存联动、私网策略与无损回滚，并在真实 4.1.54 桌面端及 `tianshu-runtime.exe serve` 上完成热加载实测；完成全仓脱敏与图文文档重塑。
- **`v2.5.2`（2026-11-29，稳定性加固与工程闭环）**：经两轮独立代码审查修复 16 项边界缺陷（孤立渠道收割、收敛自愈、Windows 注册表解码/非阻塞刷新、非 ASCII 分渠道等）；新增 `magpie-tianshu doctor`、Linux 桌面探测、多模态透传、渠道策略环境变量、`contract.test.mjs` 与 6 矩阵跨平台 CI。
- **`v2.5.3`（2026-12-06，Magpie 原生 `agent.settings` 适配与代码精简）**：
  - 跟进 `yetone/magpie` `v0.1.5810`（`4c790a6`），在 `tianshu.agent.js` 声明 3 项中英文原生界面设置，并打通 **环境变量 > GUI 设置 > 默认值** 优先级与 `settingsKept` 断连保留；在 `magpie 0.1.5793` 隔离沙箱完成实机加载与读写验收（`huiliyi37/Tianshu-harness` 同周无源码 schema 变更）；
  - 全仓代码审查清理死代码与多余导出、抽离 `provider-keys.json` 单一事实源校验、为 `startBridge` 增加 `controlStamp` 缓存消除空闲轮询读盘、并剔除过期路线图文档。

---

## 五、后续维护检查清单

1. **天枢发布新版本（4.2+ / 5.x）时**：核对上游 `src/config/schema.ts`、`src/config/paths.ts`、`provider-keys.ts` 与 `endpoint-policy.ts`，先更新 `contract.test.mjs` 契约白名单再调整 `schema.mjs` / `targets.mjs`。
2. **Magpie 更新插件协议时**：核对上游 `internal/agentplug/agentplug.go`（`Desc` / `checkSettings`）与 `internal/agent/plugged.go`，同步更新 `contract.test.mjs` 并在真实 Magpie 隔离沙箱回归验证。
3. **每次发版前**：
   - 运行 `npm run check && npm test && npm pack --dry-run`（确认零告警、测试/文档未混入 tarball）；
   - 确认全仓无本机路径或个人订阅信息泄漏，且 `git status` 仅包含预期变更；
   - 更新 `package.json` 版本号与 `CHANGELOG.md`，打 `vX.Y.Z` Tag、创建 GitHub Release 并完成 `npm publish --access public`。
4. **社区商店同步（按需）**：`magpie-community/plugins` 注册表不锁版本，仅在希望更新商店卡片双语简介时向该仓库提只改 `registry.json` `summary` 的小 PR 即可。
