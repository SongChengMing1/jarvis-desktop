# 01 快捷入口与单主工作台架构重构

**状态** 2026-12-23，**阶段 1.1–1.3 全部开发与本地自动化验证已完成**（Rust `cargo fmt / check / test` 42/42 通过、TypeScript `tsc --noEmit` 0 错误、前端单元测试 51/51 通过，版本号 `2.1.0-alpha.1`；待阶段 1.4 在真实 Windows 11 桌面运行 `.\dev-windows.ps1` / `npm run build` 完成实机验收）。

[开发路线图](../README.md)

## 问题诊断与架构动因

在 Windows 实机使用旧版「多透明窗口桌面置底」架构时，复现了严重体验故障：**打开应用窗口 → 切换至浏览器或其他应用 → 按 `Win+D` 返回桌面后，窗口彻底消失且无法再通过点击唤出**。深度代码审查确认其背后存在三项根因与架构短板：

1. **`Win+D` 抬升 `WorkerW` 吞没桌面挂件**：旧 `desktop/layer.rs` 始终锚定 `GetShellWindow()`（`Progman`）并通过 250ms 定时器与 `WM_WINDOWPOSCHANGING` 维持桌面底层；`Win+D` 抬升承载 `SHELLDLL_DefView` 的不透明 `WorkerW` 后，挂件被持续按压在壁纸之后。
2. **前景透明无边框窗与内存状态失步**：旧 `OverlayState.open_windows` 仅监听 `CloseRequested`，未感知系统最小化或 `Win+D` 压制；`transparent(true)` + `decorations(false)` 窗口缺少原生最小化/恢复周期与可靠的 `SW_RESTORE + HWND_TOP + SetForegroundWindow` 唤醒。
3. **窗口碎片化与跨窗同步复杂度**：最多同时存在 11 个 WebView2 窗口（含拆分出的 `dock-models`、`dock-reply`），被迫靠 `localStorage` 与十余种跨窗事件拼接状态。

## 已确认架构决定（2026-12-23 定案）

采用 **快捷唤出入口 + 单主工作台多视图** 架构，彻底放弃 `Progman / WorkerW` 桌面置底层 Hack：

### 1. 窗口拓扑（2 个 WebView2 窗口 + 1 个轻量侧边胶囊 + 托盘）
- **单主工作台窗口（`main`）**：
  - 标准非透明窗口（`transparent: false`、`decorations: false`、`shadow: true`）+ Windows 11 原生 DWM 圆角（`DWMWA_WINDOW_CORNER_PREFERENCE`），完整保留原生 `Win+D`、任务栏切换/最小化恢复、高分屏 DPI 与 `Win+方向键` 分屏。
  - 左侧固定暖米白导航栏切换 **对话 / 每日新闻 / GitHub 热榜 / 云匣**，底部独立固定 **设置**；所有模块运行在同一 JS 上下文中，彻底消灭跨窗状态失步。
  - 点击关闭按钮默认隐藏至系统托盘（保留草稿、流式对话与未锁定密码本状态）；真正退出位于托盘菜单。
- **轻量快捷对话浮窗（`quick-chat`）**：
  - 按需懒创建的置顶轻量浮窗（`always_on_top: true`、`skip_taskbar: true`），在任意前台应用或桌面按 **`Alt+Space`** 立即呼出并自动聚焦输入。
  - 单一自包含窗口内置输入条、行内模型切换下拉菜单、就地流式回复卡片（不再拆分独立子窗）、`Esc` 收起与一键「转入主工作台」切到完整对话视图。
- **侧边悬浮胶囊（`edge-capsule`）**：
  - 单个轻量贴边触发胶囊（`WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`），不抢前台焦点、免疫 `Win+D`，支持主屏左/右边缘垂直拖动并持久化。
  - 通过 Windows 官方 `SHQueryUserNotificationState` 在全屏游戏/视频/演示时自动静默隐藏，退出全屏后自动恢复；支持在「设置」中随时关闭或重置位置。
  - 左键切换主工作台显示/隐藏，右键弹出快捷菜单（快捷对话 / 直达各模块 / 切换左右边 / 隐藏胶囊）。
- **系统托盘**：唤出主工作台 / 打开快捷对话 / 设置 / 开关侧边胶囊 / 重置胶囊位置 / 打开日志目录 / 退出。

### 2. 原生可靠唤醒与热键机制
- 废除假布尔缓存 `open_windows`，唤醒主工作台与快捷浮窗时一律检查真实 Win32 状态（`IsWindowVisible` / `IsIconic`），经 `SW_RESTORE` + 瞬时置顶拉出 `Win+D` 压制层后恢复 `HWND_NOTOPMOST` + `SetForegroundWindow`。
- 使用 Win32 原生 `RegisterHotKey` 离线实现全局快捷键（默认 `Alt+Space`，设置中支持开关并明确反馈热键冲突）。
- 彻底删除 `desktop/layer.rs` 与 `desktop/fullscreen.rs` 的 Z-Order 轮询逻辑。

### 3. 品牌焕新与数据 100% 兼容
- 正式停用旧称 `JARVIS`，统一采用新品牌 **Trove（案匣）**（侧边胶囊、窗口标题、托盘、安装包与文档统一使用；旧版 GitHub Pages / OAuth 展示页在打包发布前同步更新）。
- 保留全部 Rust 业务模块（AI 流式对话与 DPAPI 密钥、新闻、GitHub 热榜、云匣 Drive/笔记/密码本、自启动、日志诊断）与全部既有用户本地数据（平滑兼容旧版 `com.scm.jarvis-desktop` 与 `jarvis-chat` 本地存储），旧版 `hud.json` 废弃字段自动忽略。

## 分阶段实施里程碑

- [x] **1.1 品牌定名、规范更新与暖米白交互原型验收**（2026-12-23）：确定新名称 **Trove（案匣）**，更新 `AGENTS.md`（同步新架构，补充 `AGENTS.md` 自动维护与阶段性 Git 提交提示规范）、设计技能与开发路线图，交付 `prototypes/warm-ivory-workbench.html` 单文件高保真交互原型并通过脚本语法与设计规则自检。
- [x] **1.2 Rust 原生窗口、全局热键与侧边胶囊底座重构**（2026-12-23）：删除 `desktop/layer.rs`、`desktop/fullscreen.rs`、`edge_pills.rs`、`occlusion.rs`；新增 `capsule.rs` 与 `desktop/win32.rs`，重构 `desktop.rs`、`hud_config.rs`、`lib.rs`、`autostart.rs`、`tauri.conf.json`、`capabilities/default.json`，实现 `main` 非透明原生 DWM 圆角窗与 `Win+D` 安全唤醒、`quick-chat` 单窗按需浮窗、`edge-capsule`（`WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` + 原生右键菜单 + `SHQueryUserNotificationState` 全屏自动隐藏）、`RegisterHotKey` 全局热键与 Trove 品牌升级。通过 `cargo fmt --check`、`cargo check --locked --offline` 与 42/42 Rust 单测。
- [x] **1.3 前端单主工作台与快捷对话浮窗整合**（2026-12-23）：新增 `src/capsule.ts`、`src/workbench.css`、`tests/capsule.test.mjs`，删除旧版 `src/edgePills.ts`、`src/overlay.css`、`tests/edgePills.test.mjs`；重构 `index.html` 与 `src/main.ts` 收敛为 `main`（单主工作台左侧导航 + 5 大视图 + 云匣按需懒加载）、`quick-chat`（单窗自包含输入/内联模型切换/Mode-A 流式回复/一键转入主窗）、`capsule`（零重型依赖超轻侧边胶囊）与 `preview` 模拟器；同步更新设置页热键/胶囊控件、品牌标识与测试，通过 `tsc --noEmit` 与 51/51 前端单元测试。
- [ ] **1.4 Windows 实机验收**：在真实 Windows 11 桌面完成多应用切换 + `Win+D` 回归、任务栏最小化/恢复、`Alt+Space` 任意应用上呼出、侧边胶囊拖动与全屏自动隐藏、DPI 缩放、中文 IME 与常驻资源占用验收。

## 实际产出（1.1–1.3）

- **1.1**：更新 [`AGENTS.md`](../../../AGENTS.md)、[`.agents/skills/hud-frontend-design/SKILL.md`](../../../.agents/skills/hud-frontend-design/SKILL.md)、[`docs/development/README.md`](../README.md)，清理旧版阶段 00–15 历史开发记录并以阶段 01 启程；交付 [`prototypes/warm-ivory-workbench.html`](../../../prototypes/warm-ivory-workbench.html) 与 [`prototypes/index.html`](../../../prototypes/index.html)（Node v22.22.2 校验通过，已提交 `9288c90`）。
- **1.2（Rust 原生底座）**：
  - 删除旧桌面置底层与 Z-Order 轮询代码：`desktop/layer.rs`、`desktop/fullscreen.rs`、`edge_pills.rs`、`occlusion.rs`。
  - 新增 [`src-tauri/src/capsule.rs`](../../../--package-manager/src-tauri/src/capsule.rs) 及 [`src-tauri/src/desktop/win32.rs`](../../../--package-manager/src-tauri/src/desktop/win32.rs)（Win11 原生 DWM 圆角、`Win+D` 安全恢复唤醒、`RegisterHotKey` 全局热键、非裁切原生右键菜单与 `SHQueryUserNotificationState` 全屏自动隐藏监测）。
  - 重构 [`src-tauri/src/desktop.rs`](../../../--package-manager/src-tauri/src/desktop.rs)、[`src-tauri/src/hud_config.rs`](../../../--package-manager/src-tauri/src/hud_config.rs)、[`src-tauri/src/lib.rs`](../../../--package-manager/src-tauri/src/lib.rs)、[`src-tauri/src/autostart.rs`](../../../--package-manager/src-tauri/src/autostart.rs)、[`src-tauri/tauri.conf.json`](../../../--package-manager/src-tauri/tauri.conf.json)、[`src-tauri/capabilities/default.json`](../../../--package-manager/src-tauri/capabilities/default.json) 与暖米白 OAuth 回调页。
- **1.3（前端工作台整合）**：
  - 删除旧版 `src/edgePills.ts`、`src/overlay.css`、`tests/edgePills.test.mjs`；新增 [`src/capsule.ts`](../../../--package-manager/src/capsule.ts)、[`src/workbench.css`](../../../--package-manager/src/workbench.css)、[`tests/capsule.test.mjs`](../../../--package-manager/tests/capsule.test.mjs)。
  - 重构 [`index.html`](../../../--package-manager/index.html)、[`src/main.ts`](../../../--package-manager/src/main.ts)、[`src/preferences.ts`](../../../--package-manager/src/preferences.ts)、[`src/settings.ts`](../../../--package-manager/src/settings.ts)、[`src/chat.ts`](../../../--package-manager/src/chat.ts)、[`src/diagnostics.ts`](../../../--package-manager/src/diagnostics.ts) 与测试套件 [`tests/settings.test.mjs`](../../../--package-manager/tests/settings.test.mjs)、[`tests/cloudVault.test.mjs`](../../../--package-manager/tests/cloudVault.test.mjs)。

## 本地自动化验证（2026-12-23，WSL）

- **Rust 检查与单测**：`cargo fmt --check` 通过、`cargo check --locked --offline` 0 错误、`cargo test --lib --locked --offline` **42 / 42 通过**（含 `capsule` 4 项与 `hud_config` 旧版 v1/v2 平滑迁移测试）。
- **TypeScript 严格检查**：`node ./node_modules/typescript/bin/tsc --noEmit` — **0 错误通过**。
- **前端全量单元测试**：`node --test tests/*.test.mjs` — **51 / 51 通过**（含新增 `capsule.test.mjs` 3 项及更新后的设置、云匣、对话、新闻、热榜、公式、SVG 与诊断套件）。

## Windows 实机验收清单（1.4）

- [ ] **Windows 编译与打包构建**：在 Windows 终端执行 `npm run build` 与 `.\dev-windows.ps1`，确认 `#[cfg(target_os = "windows")]` 原生模块零错误编译运行。
- [ ] **`Win+D` 与多应用切换回归**：打开 Trove 主工作台 → 切换浏览器/其他应用 → 按 `Win+D` 返回桌面 → 点击侧边胶囊 / 任务栏图标 / 系统托盘，确认主工作台 100% 稳定恢复且聚焦正常。
- [ ] **全局快捷键 `Alt+Space` 快捷对话浮窗**：在浏览器、VS Code 与桌面按 `Alt+Space` 呼出浮窗，验证单窗内模型下拉、流式回复高度平滑展开、`Esc` 收起、失焦隐藏与一键「转入主工作台」衔接同一会话。
- [ ] **侧边悬浮胶囊**：验证左右边缘垂直拖动持久化、右键原生菜单跳转、设置页开关/左右切边/重置位置，以及全屏视频/游戏时自动静默隐藏与退出全屏自动恢复。
- [ ] **原生窗口品质与数据兼容**：验证 Win11 原生 DWM 圆角阴影、`Win+方向键` 分屏、高分屏 DPI、中文 IME 输入法、托盘隐藏与退出，以及旧版 AI 密钥/对话历史/云匣数据无损继承。
