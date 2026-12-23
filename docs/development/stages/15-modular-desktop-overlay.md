# 15 模块分离桌面叠加架构重构（v2.0）

**状态** 2026-12-23，本地开发与自动化验证全部通过（已完成 15.1–15.4 全部重构代码与全量前后端自动化测试，版本号 `2.0.0-alpha.1`；待 Windows 实机运行 `.\dev-windows.ps1` / `npm run build` 验证桌面多窗口叠加、拖拽避让与实机交互）。

[开发路线图](../README.md) · [上一阶段 14 Beta 安装包与跨机测试（v1 全屏架构归档）](14-beta-packaging-cross-machine.md)

## 阶段目标

将应用从「全屏置底接管桌面（隐藏桌面图标 + 冰蓝科幻指挥舱）」彻底转型为「**暖米白轻量桌面叠加助手**」：
- 应用不再覆盖整个屏幕、不再隐藏系统桌面图标，用户可始终看到并原生操作自己的桌面壁纸与桌面应用快捷方式。
- 各功能模块彻底分离为独立窗口，聚焦 **底部常驻对话框** + **3 个左右边缘可折叠/展开竖排模块（GitHub 热榜、每日新闻、云匣）**，彻底清理被移除模块的前后端代码。
- 引入 `ui-ux-pro-max` 设计智能技能，专注打磨 **暖米白（Warm Ivory）** 单一默认主题。

## 已确认决定（2026-12-23 讨论定案）

### 1. 模块精简与彻底清理
- **保留与重组的 4 大核心模块**：
  1. **底部对话框**（常驻底部不折叠）：紧凑单行输入条 + 模型切换 + 发送 + **对话历史**小按钮 + **设置**小按钮（移除底部云匣按钮）。发送消息后在输入框正上方展开圆角浮动回复区（方式 A）；点击「对话历史」打开完整独立对话窗口；点击「设置」打开独立设置中心窗口。
  2. **GitHub 热榜**：独立左右边缘竖排小方框 ↔ 展开前台大窗口。
  3. **每日新闻**：独立左右边缘竖排小方框 ↔ 展开前台大窗口。
  4. **云匣**：从底部入口独立出来，成为独立左右边缘竖排小方框 ↔ 展开前台大窗口（保留 Google Drive 云端文件、Markdown 笔记本、端到端加密密码本）。
- **彻底清理的前后端模块**：
  - 时钟（`CHRONO`）
  - 系统遥测（`CPU / RAM / GPU`、`system_metrics`、`perf_diagnostics`）
  - WSL2 终端（`wsl`）
  - 中间 AI 核心 / VS Code 启动与磁吸项目轨道（`projects`）
  - 认知视界（`horizon`，留待未来按新架构从零重构）
  - 旧全屏背景 Canvas（`#bg` / `#core`）、冰蓝主题（`jarvis`）、全屏舞台缩放（`hudLayout` / `hudPerf`）及主动隐藏桌面图标功能（保留启动时一次性旧版 `desktop-icons-hidden.marker` 残留自愈恢复）。
- **用户数据 100% 兼容迁移**：保留现有 DPAPI 加密 AI 配置（`ai-profile.dat`）、本地 IndexedDB 对话记录（`jarvis-chat`）、新闻订阅源（`news.options.v2`）、GitHub 趋势偏好及云匣 Google Drive OAuth / 本地笔记与密码本数据；旧版 `hud.json` 废弃字段自动平滑忽略。

### 2. 原生多窗口架构与交互规则
- **多原生独立窗口（单入口多视图 `index.html?view=...`）**：
  - 常驻桌面置底层（紧贴桌面壁纸/图标之上、普通应用之下，`transparent: true`, `decorations: false`, `skipTaskbar: true`）：
    - `dock`（`?view=dock`）：底部常驻对话框，紧凑时 `748×84`，展开模型菜单或方式 A 浮动回复卡片时动态调整高度并锚定底边。
    - `pill-news`、`pill-trending`、`pill-cloud`（`?view=pill&module=...`）：3 个极轻量左右边缘竖排小方框，不加载业务重型 JS。
  - 展开态普通前台无边框圆角大窗口（按需懒创建、多开、`CloseRequested` 拦截转为 `hide()` 保留草稿与状态）：
    - `win-news`（`?view=news`）、`win-trending`（`?view=trending`）、`win-cloud`（`?view=cloud`）、`win-chat`（`?view=chat`）、`win-settings`（`?view=settings`）。
  - 浏览器预览模式（`?view=preview`）：完整桌面叠加模拟器（4 套壁纸切换 + 模拟桌面快捷方式 + 可拖拽防重叠边缘小方框 + 底部对话框 + 5 个可多开拖动前景大窗）。
- **边缘小方框贴边与拖拽规则**：
  - 仅限定主屏工作区的**左侧与右侧边缘**，竖排模块名称 + 线性 SVG 图标 + 状态点；
  - 原生拖拽使用 Win32 `GetCursorPos` 物理坐标零 DPI 偏差计算左右边切换与同侧防重叠避让，松手持久化至 `hud.json`；
  - 右键小方框与设置中心提供非拖拽停靠切换/重置入口；
  - 展开对应前景大窗时小方框**保持显示并切换为陶土琥珀高亮态**，再点一次即折叠。

## 实际产出

- **设计技能与规范文档**：
  - 集成 `.agents/skills/ui-ux-pro-max/`，更新 `.agents/skills/hud-frontend-design/SKILL.md`、`AGENTS.md`、`docs/development/README.md`。
  - 交付交互视觉原型 [`prototypes/warm-ivory-desktop-widgets.html`](../../../prototypes/warm-ivory-desktop-widgets.html) 并更新 [`prototypes/index.html`](../../../prototypes/index.html)。
- **Rust 原生多窗口底座与后端清理**：
  - 新增 [`src-tauri/src/edge_pills.rs`](../../../--package-manager/src-tauri/src/edge_pills.rs)：左右边缘吸附、边界钳制、同侧自动防重叠避让算法与单元测试。
  - 重构 [`src-tauri/src/desktop.rs`](../../../--package-manager/src-tauri/src/desktop.rs)、[`src-tauri/src/desktop/layer.rs`](../../../--package-manager/src-tauri/src/desktop/layer.rs)、[`src-tauri/src/hud_config.rs`](../../../--package-manager/src-tauri/src/hud_config.rs)、[`src-tauri/src/lib.rs`](../../../--package-manager/src-tauri/src/lib.rs)、[`src-tauri/src/ai/native.rs`](../../../--package-manager/src-tauri/src/ai/native.rs)、[`src-tauri/tauri.conf.json`](../../../--package-manager/src-tauri/tauri.conf.json)、[`src-tauri/capabilities/default.json`](../../../--package-manager/src-tauri/capabilities/default.json)。
  - 彻底删除：`projects.rs`、`wsl.rs`、`system_metrics.rs`、`system_metrics/`、`horizon.rs`、`horizon/`、`perf_diagnostics.rs`。
- **前端暖米白多视图架构与模块清理**：
  - 新增 [`src/overlay.css`](../../../--package-manager/src/overlay.css)、[`src/edgePills.ts`](../../../--package-manager/src/edgePills.ts)、[`tests/edgePills.test.mjs`](../../../--package-manager/tests/edgePills.test.mjs)。
  - 重构 [`index.html`](../../../--package-manager/index.html)、[`src/main.ts`](../../../--package-manager/src/main.ts)、[`src/preferences.ts`](../../../--package-manager/src/preferences.ts)、[`src/settings.ts`](../../../--package-manager/src/settings.ts)、[`vite.config.ts`](../../../--package-manager/vite.config.ts)，适配 [`src/chat.ts`](../../../--package-manager/src/chat.ts)、[`src/news.ts`](../../../--package-manager/src/news.ts)、[`src/trending.ts`](../../../--package-manager/src/trending.ts)、[`src/cloudVault.ts`](../../../--package-manager/src/cloudVault.ts) 支持多窗口独立运行与跨窗实时同步。
  - 彻底删除：`src/horizon*.ts`（10 文件）、`src/theme.ts`、`src/hudLayout.ts`、`src/hudPerf.ts` 及对应旧测试文件；更新 `tests/settings.test.mjs`、`tests/chat.test.mjs`、`tests/cloudVault.test.mjs`、`tests/diagnostics.test.mjs`。

## 实施里程碑

- [x] **15.1 规范与设计工具就位**（2026-12-23）
- [x] **15.2 暖米白桌面叠加交互原型确认**（2026-12-23）
- [x] **15.3 原生多窗口底座重构**（2026-12-23）
- [x] **15.4 四大模块迁移与旧模块彻底清理**（2026-12-23）
- [ ] **15.5 Windows 实机验收与打包测试**（本地自动化测试已全绿，待 Windows 实机验证）

## 本地自动化验证（2026-12-23，WSL Node v22.22.2）

- **TypeScript 严格检查**：`node ./node_modules/typescript/bin/tsc --noEmit` — **0 错误通过**。
- **前端全量单元测试**：`node --test tests/*.test.mjs` — **52 / 52 通过**（含新增 `tests/edgePills.test.mjs` 4 项及全部更新后的设置/对话/云匣/诊断/新闻/趋势/公式/SVG 套件）。
- **Rust 格式化、离线检查与单测**：`cargo fmt --check && cargo check --locked --offline && cargo test --lib --locked --offline` — **48 / 48 通过**（含 `edge_pills` 3 项与 `hud_config` 旧版 v1 升级迁移测试）。
- **待 Windows 环境执行**：`npm run build`（Windows 原生 `rolldown` 绑定，WSL 未覆盖 Windows `node_modules`）与 `.\dev-windows.ps1` 实机桌面验收。

## Windows 实机验收清单

- [ ] **桌面共存与零遮挡**：启动 `.\dev-windows.ps1` 后壁纸与桌面应用快捷方式 100% 可见、可点击/双击/拖放；从旧版升级时若残留隐藏标记会自动恢复桌面图标。
- [ ] **左右边缘竖排小方框拖拽与防重叠**：拖动 `每日新闻` / `GitHub 热榜` / `云匣` 沿左/右边缘移动、跨中线自动镜像贴边、拖拽到同侧其他小方框附近自动避让防重叠、重启后位置保持；右键小方框可快速切换左右边缘。
- [ ] **可多开前台大窗口与高亮联动**：点击边缘小方框弹出独立可拖动前台大窗，支持同时展开多个模块；展开时小方框保持高亮，再点一次或按 `ESC` / 点折叠即可收起且保留笔记/密码本/筛选状态。
- [ ] **底部常驻对话框（方式 A）**：常驻底部不遮挡桌面，切换模型与发送消息时动态抬高窗口显示圆角回复卡片，收起后缩回单行输入条；点「对话历史」和「设置」按钮打开独立大窗且跨窗实时同步模型与聊天记录。
- [ ] **系统行为与常驻性能**：`Win+D` 桌面挂件稳留桌面层、DPI 缩放/分辨率变化后自动重适配、托盘「设置 / 重新适配 / 重置边缘位置 / 打开日志目录 / 退出」全部正常，空载 CPU 近乎 0%。
