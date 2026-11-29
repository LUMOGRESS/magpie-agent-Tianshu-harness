# Changelog

All notable changes to `magpie-agent-tianshu-harness` will be documented in this file.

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
