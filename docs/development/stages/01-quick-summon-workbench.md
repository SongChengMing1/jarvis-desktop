# 01 快捷入口与单主工作台架构重构

**状态** 2026-12-23，**阶段 1.1 已完成**（已完成 `Win+D` 窗口消失根因诊断、新架构拍板、品牌定名为 **Trove（案匣）**、`AGENTS.md` / 设计规范 / 开发路线图重置，并交付暖米白单主工作台 + 快捷对话浮窗 + 侧边悬浮胶囊交互原型；待原型验收并提交 Git 检查点后进入阶段 1.2 Rust 原生底座重构）。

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
- [ ] **1.2 Rust 原生窗口、全局热键与侧边胶囊底座重构**：清理 `layer.rs` / `fullscreen.rs` / 多 `pill-*` 与 5 窗拆分逻辑，实现 `main`（非透明 DWM 圆角 + 可靠唤醒）、`quick-chat`、`edge-capsule`（全屏自动隐藏 + 左右边拖拽持久化）、`RegisterHotKey` 与托盘菜单，并通过 Rust 全量检查与单测。
- [ ] **1.3 前端单主工作台与快捷对话浮窗整合**：将对话、每日新闻、GitHub 热榜、云匣、设置整合进单主窗左侧导航视图；重构 `quick-chat` 自包含单窗交互与 `preview` 浏览器模拟模式；精简冗余跨窗事件与测试适配，通过 `tsc` 与全量前端单元测试。
- [ ] **1.4 Windows 实机验收**：在真实 Windows 11 桌面完成多应用切换 + `Win+D` 回归、任务栏最小化/恢复、`Alt+Space` 任意应用上呼出、侧边胶囊拖动与全屏自动隐藏、DPI 缩放、中文 IME 与常驻资源占用验收。

## 实际产出（1.1）

- 已更新 [`AGENTS.md`](../../../AGENTS.md)、[`.agents/skills/hud-frontend-design/SKILL.md`](../../../.agents/skills/hud-frontend-design/SKILL.md)、[`docs/development/README.md`](../README.md)，清理旧版阶段 00–15 历史开发记录并重新以阶段 01 启程。
- 已交付高保真交互原型 [`prototypes/warm-ivory-workbench.html`](../../../prototypes/warm-ivory-workbench.html) 并更新 [`prototypes/index.html`](../../../prototypes/index.html)（Node v22.22.2 校验内联 `<script>` 语法、`[hidden]` 隔离与零 `backdrop-filter` 全部通过）。
