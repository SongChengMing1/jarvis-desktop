# 14 Beta 安装包与跨机测试

**状态** 2026-12-21，进行中（已完成 Beta `0.9.0-beta.1` 工程准备、诊断日志、异常恢复与 CI 打包门禁；待 Windows 实机打包、干净 Windows 11 x64 与第二台电脑跨机验收）。

[开发路线图](../README.md) · [上一阶段 13 多主题与暖米白圆角主题](13-warm-ivory-theme.md)

## 阶段目标

构建带明确 Beta 版本号（`0.9.0-beta.1`）的 Windows x64 NSIS 安装包，补齐生产级持久化诊断日志与异常恢复兜底能力，并在**干净 Windows 11 x64 环境**与**另一台真实 Windows 电脑**上完成安装、覆盖升级、卸载、缺省环境降级、配置与常驻表现测试，集中收口遗留问题，为「阶段 15 · 首次发布 1.0」扫清障碍。

## 已确认决定

1. **Beta 版本号统一为 `0.9.0-beta.1`**：同步更新 `package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 与 `src-tauri/tauri.conf.json`，完善包元数据（`description` / `authors`），确保 `npm ci` 与 `cargo --locked` 一致通过。
2. **零新增依赖的本地脱敏轮转日志**：纯 Rust 标准库实现，写入 `%LOCALAPPDATA%\com.scm.jarvis-desktop\logs\hud.log`（单文件上限 `512 KB`，自动轮转至 `hud.prev.log`，最多保留 2 份）；自动脱敏 `Bearer`、`sk-`、`GOCSPX-`、`AIza`、`ya29.`、`ghp_` 及 `api_key`/`token`/`password`/`secret`/`code` 等键值，绝不落盘明文凭据。
3. **多层异常恢复兜底**：
   - **配置损坏自愈**：读取 `hud.json` 解析失败时自动备份原文件为 `hud.json.corrupt-<ms>-<seq>.bak`（最多保留最近 3 份）并重置为默认配置，避免卡死启动或保存失败，同时记录恢复状态并提示用户。
   - **桌面图标永不丢失**：引入会话隐藏标记 `desktop-icons-hidden.marker`；注册 `std::panic::set_hook` 在崩溃前同步尝试恢复桌面图标；在窗口子类监听 `WM_ENDSESSION`（系统关机/注销）与 `WM_CLOSE`（外部关闭/覆盖升级）立即恢复图标；若上次会话异常终止，启动时自动记录 `previousUncleanExit` 并在用户未启用隐藏图标时主动恢复；托盘新增「恢复桌面图标」一键兜底入口。
   - **二次启动单实例唤醒**：检测到已有运行实例时记录日志，并通过自定义窗口消息（`WM_APP + 0x4A`）通知已有 HUD 重新贴合工作区并刷新置底层级，避免重复双击图标“毫无反应”。
   - **前端异常捕获与限流上报**：挂载 `window.error` 与 `unhandledrejection`，60 秒窗口最多上报 8 条且 15 秒去重，安全写入 `hud.log`。
4. **设置中心极简诊断入口**：保持 `#desktopSettings` 零灰字原则，在「运行状态」标题栏右侧展示版本号（`#appVersionBadge`），在状态栏右侧并排提供「打开日志目录」（`#openLogsDir`）与「复制运行报告」（`#copyPerfReport`）SVG 图标按钮；复制的运行报告自动附带版本号、当前主题及异常恢复状态，便于跨机测试回传。
5. **Windows Beta CI 门禁与校验和**：升级 `.github/workflows/windows-test-installer.yml`，在打包 NSIS 前先跑前端单测、`npm run build`、`cargo fmt --check` 与 `cargo test --lib --locked`，产出 `*-setup.exe` 与 `SHA256SUMS.txt` 一并归档。

## 实际产出

- **原生诊断日志与异常恢复**：
  - 新增 [`src-tauri/src/diagnostics.rs`](../../../--package-manager/src-tauri/src/diagnostics.rs)：UTC 时间戳格式化、敏感信息脱敏、512 KB 轮转文件日志、`get_app_diagnostics` / `log_frontend_event` / `open_logs_dir` 命令及单元测试。
  - 更新 [`src-tauri/src/hud_config.rs`](../../../--package-manager/src-tauri/src/hud_config.rs)：新增 `HudConfig::load_or_recover` 损坏备份与最多 3 份单调后缀轮转，补齐单元测试。
  - 更新 [`src-tauri/src/desktop/layer.rs`](../../../--package-manager/src-tauri/src/desktop/layer.rs)、[`src-tauri/src/desktop.rs`](../../../--package-manager/src-tauri/src/desktop.rs) 与 [`src-tauri/src/lib.rs`](../../../--package-manager/src-tauri/src/lib.rs)：接入 panic hook 恢复图标、`WM_ENDSESSION`/`WM_CLOSE` 恢复图标、二次启动唤醒信号、残留会话标记检测以及托盘「恢复桌面图标」「打开日志目录」菜单。
- **前端诊断集成与测试**：
  - 新增 [`src/diagnostics.ts`](../../../--package-manager/src/diagnostics.ts) 与 [`tests/diagnostics.test.mjs`](../../../--package-manager/tests/diagnostics.test.mjs)。
  - 更新 [`src/hudPerf.ts`](../../../--package-manager/src/hudPerf.ts)、[`index.html`](../../../--package-manager/index.html)、[`src/styles.css`](../../../--package-manager/src/styles.css)、[`src/main.ts`](../../../--package-manager/src/main.ts) 与 [`tests/settings.test.mjs`](../../../--package-manager/tests/settings.test.mjs)。
- **版本与 CI**：
  - 版本统一升级至 `0.9.0-beta.1`：[`package.json`](../../../--package-manager/package.json)、[`package-lock.json`](../../../--package-manager/package-lock.json)、[`Cargo.toml`](../../../--package-manager/src-tauri/Cargo.toml)、[`Cargo.lock`](../../../--package-manager/src-tauri/Cargo.lock)、[`tauri.conf.json`](../../../--package-manager/src-tauri/tauri.conf.json)。
  - 更新 [`.github/workflows/windows-test-installer.yml`](../../../.github/workflows/windows-test-installer.yml)。

## 本地自动化验证（2026-12-21，WSL Node v22.22.2）

- **前端单测**：`node --test tests/*.test.mjs` — **102 / 102 通过**（含新增 `tests/diagnostics.test.mjs` 3 项及更新后的 `tests/settings.test.mjs`）。
- **TypeScript 检查**：`node ./node_modules/typescript/bin/tsc --noEmit` — **0 错误通过**。
- **Rust 格式化与离线编译/单测**：`cargo fmt --check && cargo check --locked --offline && cargo test --lib --locked --offline` — **59 / 59 通过**（含新增 `diagnostics::tests` 4 项与 `hud_config::tests::recovers_corrupt_config_with_backup_and_retention` 1 项，零新增警告）。

## Windows 实机与跨机验收清单

### A. 安装包构建与校验（本机 Windows 或 GitHub Actions）

- [ ] 在 Windows 运行 `npm run bundle:windows`（或触发 GitHub Actions `Windows Beta installer`），成功产出 `JARVIS Desktop_0.9.0-beta.1_x64-setup.exe` 及 `SHA256SUMS.txt`。
- [ ] 在安装后打开「设置 → 05 桌面与性能」，确认显示 `v0.9.0-beta.1`，点击「打开日志目录」可打开 `%LOCALAPPDATA%\com.scm.jarvis-desktop\logs` 且 `hud.log` 正常记录启动、显示工作区、桌面图标与遮挡监控日志（不含 API Key / OAuth Token）。

### B. 日志与异常恢复验证

- [ ] **配置损坏自愈**：退出 HUD 后将 `%APPDATA%\com.scm.jarvis-desktop\hud.json` 故意改坏（如写入 `{broken`），重新启动 HUD：应正常启动、核心区闪现「配置已自动恢复」、同目录生成 `hud.json.corrupt-*.bak` 且新的 `hud.json` 可正常保存修改。
- [ ] **异常终止图标恢复**：运行 HUD（桌面图标隐藏状态）后在任务管理器强制结束 `jarvis-desktop.exe`；重新启动 HUD 并检查 `hud.log` 记录到残留会话标记，通过托盘「恢复桌面图标」或退出 HUD 可完整恢复系统桌面图标。
- [ ] **二次启动单实例**：HUD 运行时再次双击桌面/开始菜单快捷方式，不会启动第二个进程，已有 HUD 正常保持单实例并重新贴合置底，且 `hud.log` 记录唤醒日志。
- [ ] **复制诊断报告**：点击「设置 → 05 桌面与性能 → 复制运行报告」，确认报告包含版本号、主题、显示分辨率/DPI、FPS/CPU/内存与异常恢复状态。

### C. 干净 Windows 11 x64 安装、升级与卸载

- [ ] **首次安装**：在未安装过本应用的干净 Windows 11 x64 环境（含检查 WebView2 Runtime 存在/缺失引导）安装 `0.9.0-beta.1`，启动无报错，桌面置底、隐藏桌面图标、`Win+D` 行为正常。
- [ ] **覆盖升级**：配置项目、AI 模型、主题（如暖米白）、认知视界与自启动开关后，在 HUD 运行或退出状态下再次运行安装包覆盖升级；确认原有配置、密钥（DPAPI）、项目与自启动开关全部保留。
- [ ] **完全卸载**：通过「应用与功能」卸载 JARVIS Desktop；确认桌面图标已恢复、安装目录清空、`HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 与 `StartupApproved\Run` 下的 `JARVIS Desktop` 已彻底删除。

### D. 第二台 Windows 电脑跨机测试

- [ ] **环境差异与降级**：在不同分辨率/DPI（如 1080p 125% / 2K 150% / 4K 200%）、不同显卡（核显/独显）及缺失可选依赖（未装 WSL 或未装 VS Code 或断网）下启动，各模块优雅降级、无卡死或弹窗崩溃。
- [ ] **核心功能闭环**：冰蓝 / 暖米白双主题切换、AI 对话（含复制/重新生成/多模型切换，补验阶段 03 待复测项）、AI 新闻与 GitHub 趋势断网缓存、认知视界阅读与连续跨日表现（补验阶段 06）、云匣连接/笔记/密码本均正常。
- [ ] **自启动边界项（阶段 10 带入）**：任务管理器「启动应用」外部禁用/恢复联动、关闭开关后重启不再自启动。
- [ ] **常驻性能对比（阶段 11 带入）**：记录第二台机器在 `standard` / `eco` / `static` 档位下桌面可见态与全屏遮挡态的 CPU / GPU / 内存占用（一键复制运行报告回填下方记录）。

## 测试记录与遗留问题

### 2026-12-22 跨机实测反馈与修复

另一台 Windows 电脑实测发现两项体验问题，已于当日完成修复（待重新打包并在跨机复测）：

1. **左下角 WSL 启动慢且 PowerShell 黑屏**
   - **原因**：原 `open_wsl_terminal` 每次点击先同步阻塞执行 `wsl --list --verbose`，且绕道旧版 `powershell.exe`（.NET CLR 冷启动黑屏）。
   - **修复**：重构 [`src-tauri/src/wsl.rs`](../../../--package-manager/src-tauri/src/wsl.rs)（并同步更新 `lib.rs` 跨平台测试接入），移除启动前的 `--list --verbose` 阻塞；优先通过 `symlink_metadata` 定位 Windows Terminal（`wt.exe`，适配 `WindowsApps` App Execution Alias）直接拉起 `wt.exe --title ... -- <wsl.exe> --cd ~ [--distribution ...]`，无 `wt.exe` 或启动失败时自动回退直启 `wsl.exe`（彻底移除 PowerShell 中转），并新增发行版名安全校验与 3 项 Rust 单元测试。
2. **云匣新机仍需手动添加 Google Drive 凭据**
   - **原因**：打包时未注入编译期环境变量 `JARVIS_GOOGLE_OAUTH_CLIENT_ID` / `JARVIS_GOOGLE_OAUTH_CLIENT_SECRET`，导致安装包内 `hasBuiltinOauth = false`。
   - **修复**：采用方案 A（打包期注入内置桌面 OAuth 客户端 + 凭据绝不入库）：
     - [`src-tauri/build.rs`](../../../--package-manager/src-tauri/build.rs) 增加 `cargo:rerun-if-env-changed` 追踪两个环境变量，确保重编译生效；
     - [`.github/workflows/windows-test-installer.yml`](../../../.github/workflows/windows-test-installer.yml) 在构建步骤注入 GitHub Secrets；
     - 新增本地防漏打包入口 [`bundle-windows.ps1`](../../../--package-manager/bundle-windows.ps1) 与模板 [`.env.example`](../../../--package-manager/.env.example)（自动加载被忽略的 `.env.packaging.local`，未配置时默认拦截提醒，避免再次打出无内置凭据的安装包）；
     - 收敛 [`index.html`](../../../--package-manager/index.html)、[`src/styles.css`](../../../--package-manager/src/styles.css) 与 [`src/cloudVault.ts`](../../../--package-manager/src/cloudVault.ts) 连接页：内置凭据就绪时默认折叠「高级设置 · 连接凭据」（`#cloudAdvancedCreds`），用户点「连接 Google Drive」即可直接打开浏览器登录授权。
   - **本地复验（2026-12-22）**：`node --test tests/*.test.mjs` **102 / 102 通过**、`tsc --noEmit` 0 错误、`cargo fmt --check && cargo check --locked --offline && cargo test --lib --locked --offline` **62 / 62 通过**。

> 完成重新打包与上述 A–D 实机复测后，在此补充最终机器配置、实测数据与收口结论，即可进入「阶段 15 · 首次发布 1.0」。
