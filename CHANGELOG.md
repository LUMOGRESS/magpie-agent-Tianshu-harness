# Changelog

All notable changes to `magpie-agent-tianshu-harness` will be documented in this file.

## [2.6.1] - 2026-12-21

### Added
- **Magpie Agent Details metadata** (`tianshu.agent.js`): declared `website`, `description`, and `descriptions.zh` (`yetone/magpie` `7edfc28`, Magpie `>= 0.1.66xx`) so Agents → Details displays Tianshu·Lyra's official homepage and bilingual introduction, with full contract & unit test coverage.

### Changed
- **Reliable cross-platform CI matrix** (`.github/workflows/ci.yml`): kept full Node `20 / 22 / 24` coverage on Ubuntu and Windows while running `macos-latest` on Node `24` (7 jobs total) to avoid GitHub macOS arm64 queue timeout cancellations.
- **Updated plugin discovery docs** (`docs/PROJECT_HISTORY.md`): reflected `magpie-community/plugins` moving external plugins to GitHub `magpie-plugin` topic + npm auto-discovery (`812a8c0`).
- **Refocused documentation and metadata on Tianshu·Lyra 1.0+**: removed legacy 4.x framing from `README.md`, `assets/architecture.svg`, `package.json`, `tianshu.agent.js`, `doctor.mjs`, and `docs/PROJECT_HISTORY.md`.

## [2.6.0] - 2026-12-16

### Added
- **First-class Tianshu·Lyra 1.0+ alignment** (`tianshu.agent.js`, `targets.mjs`, `doctor.mjs`):
  - Added `tianshu-lyra` CLI alias alongside `rivet` (`magpie tianshu-lyra <model>`).
  - Extended macOS (`Tianshu-Lyra.app`) and Linux (`Tianshu-Lyra.AppImage`, `/opt/Tianshu-Lyra/tianshu-desktop`, `tianshu-lyra.desktop`, `~/.local/bin/tianshu-desktop`) O(1) pre-first-launch Desktop auto-detection.
  - Added contract and unit test coverage for `Tianshu-Lyra` Windows registry uninstall entries, `usageCalibrationFactor` provider field, and Lyra 1.0 IPv6 Fake-IP (`fc00::/18`) `endpointNetworkPolicy`.
- **Magpie local gateway key-rotation test** (`bridge.test.mjs`): verifies clean re-sync (`apiKey` rewrite + `provider-keys.json` eviction + post-migration convergence) when `gatewayKey` rotates after `keyRef` secrets migration.

### Changed
- **Refreshed branding & documentation for Tianshu·Lyra 1.0+**: updated [README.md](./README.md), [assets/architecture.svg](./assets/architecture.svg), [assets/channel-sync.svg](./assets/channel-sync.svg), `package.json` metadata/bilingual summary, `doctor.mjs` diagnostics, and [docs/PROJECT_HISTORY.md](./docs/PROJECT_HISTORY.md) to lead with **Tianshu·Lyra 1.0+ (compatible with v4.1.54+)** and removed stale v4.1.54-only open-source maintenance wording.
- **Extracted `fs-txn.mjs` transaction layer**: moved low-level atomic file I/O, symlink/junction guards, PID-lock reclamation, and crash-recovery journal primitives out of `bridge.mjs` into `fs-txn.mjs` for cleaner modularity and lower maintenance cost.
- **Upgraded CI Node matrix**: added Node.js `24` to `.github/workflows/ci.yml` (`[20, 22, 24]`).

## [2.5.3] - 2026-12-06

### Added
- **Native Magpie `agent.settings` support** (`tianshu.agent.js`, `schema.mjs`, `targets.mjs`, `bridge.mjs`, `doctor.mjs`): exposes bilingual GUI/CLI settings (`channel-mode`, `exclude-prefixes`, `custom-homes`) directly inside Magpie's Agents settings drawer (`>= 0.1.51xx`) with precedence **explicit env vars > Magpie GUI settings > defaults** and `~` home expansion for custom paths, while staying 100% backward-compatible with older Magpie versions.
- **Magpie `agentplug.checkSettings()` contract tests** (`contract.test.mjs`) and end-to-end GUI setting precedence, live `startBridge()` switching, and `settingsKept` rollback regression tests (`tianshu.test.mjs`, `bridge.test.mjs`).

### Changed
- **Aligned `restore --disconnect` with Magpie `settingsKept`**: preserves valid user `settings` in `connection.json` when clearing active connection fields (empty/invalid `settings` or corrupt JSON resets to `{}`), and re-validates `customHomes` targets under `bridge.lock` to prevent TOCTOU drift.
- **Codebase & documentation cleanup**: removed dead `_resetCaches`/`registryGeneration` code, tightened unused internal exports, deduplicated `provider-keys.json` inspection and Windows retry helpers, cached `connection.json` settings by stat fingerprint in `startBridge()` (with error-safe cache invalidation) to eliminate idle polling disk reads, removed obsolete `docs/ROADMAP.md`, and trimmed legacy 1.x keywords from `package.json`.

## [2.5.2] - 2026-11-29

### Added
- **`magpie-tianshu doctor` diagnostics CLI** (`doctor.mjs`): read-only, secret-free health check covering control JSON validation, pending recovery journal, target directory permissions and symlink safety, `config.json` / `provider-keys.json` drift, lightweight TCP gateway reachability (`--no-network` to skip), and conflicting Magpie Tianshu plugins (`--json` supported).
- **Linux Desktop auto-discovery** (`targets.mjs`): detects Tianshu Linux desktop installations (`/opt/Tianshu`, `/usr/bin/tianshu-desktop`, `.desktop` entries, and Flatpak user/system paths) even before first launch.
- **Multimodal model capability passthrough** (`tianshu.agent.js`, `schema.mjs`): maps `video`/`supportsVideo` -> `supportsVideo: true` and `imageGen`/`supportsImageGen` -> `supportsImageGen: true` per Tianshu 4.1.54+ `modelConfigSchema`.
- **Optional channel organization policies** (`schema.mjs`, `bridge.mjs`):
  - `MAGPIE_TIANSHU_EXCLUDE_PREFIXES`: comma-separated subscription prefixes to exclude from syncing (while preserving the explicitly selected default model).
  - `MAGPIE_TIANSHU_CHANNEL_MODE=single`: consolidate all synced models into a single `auto-magpie` channel (never claiming literal `magpie`).
- **Tianshu 4.1.54+ schema & path contract test suite** (`contract.test.mjs`) and **cross-platform GitHub Actions CI** (`.github/workflows/ci.yml` across Windows, macOS, and Linux × Node 20/22).
- **`magpie-tianshu restore --disconnect`**: atomically clears active `connection.json` alongside restoring Tianshu roots so a running Magpie host does not re-sync channels back.

### Fixed
- **Orphaned managed channel cleanup**: when `state.json` is absent or recreated, pre-existing `*-magpie` entries are now reaped instead of snapshotted as user-owned config or resurrected on disconnect.
- **Convergence self-healing**: detects and repairs empty `[]` or disabled (`enabled: false`) `provider-keys.json` entries, `userSaved` drift, stale managed `capabilities` keys (without clobbering Tianshu defaults), and cleared `provider.default` / `agent.defaultModel`.
- **Windows registry discovery & shared-host responsiveness**: searches both `Tianshu` and `天枢` uninstall entries with UTF-8 / GB18030 decoding and uses non-blocking stale-while-revalidate async refresh in the background bridge loop.
- **Windows environment & watcher edge cases**: strips surrounding quotes on Windows env overrides before truthiness checks, compares `fs.watch` filenames case-insensitively on Windows, re-attaches closed watchers on every tick, and tolerates transient `CONCURRENT_EDIT` races alongside `LOCKED`.
- **Non-ASCII subscription prefixes**: maps pure non-ASCII prefixes to deterministic `ch-<hash8>-magpie` channel keys instead of collapsing distinct groups into `auto-magpie`.

## [2.5.1] - 2026-11-28

### Changed
- Sanitized all README examples, vector diagrams (`assets/channel-sync.svg`), and test fixtures to generic placeholders with zero local environment traces.
- Refined bilingual `package.json` `magpie.summary` and repository description.

## [2.5.0] - 2026-11-28

### Added
- Rebuilt architecture on Magpie's dual-module pattern (`tianshu.agent.js` moejs control descriptor + `index.mjs` / `bridge.mjs` Bun companion bridge) with zero external dependencies.
- Multi-root auto-discovery for Tianshu 4.1.54+ Desktop & CLI (Windows portable `TianshuData\.rivet`, `launcher.json`, `RIVET_HOME`, `%LOCALAPPDATA%\.rivet`, `~/.rivet`).
- Per-software channel splitting (`<software>-magpie` / `auto-magpie`) while preserving Magpie's Agents model picker and user-owned providers / `null` tombstones.
- Lockstep `config.json` + `provider-keys.json` synchronization with loop-free convergence after 4.1.54 `apiKey -> secrets.json (keyRef)` migration and automatic `endpointNetworkPolicy` for local/private gateways.
- Atomic temp+rename writes, crash-recovery journal (`state.json.pending`), cross-process lock retry, and `magpie-tianshu` CLI (`status`, `sync`, `restore`).
- Refreshed visual README with hero banner and vector architecture/channel diagrams.
