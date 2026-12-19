# 09 多分辨率与自适应布局

**状态** 2026-12-19，已完成。用户确认 Windows 实机验收通过。

[开发路线图](../README.md) · [上一阶段 08 指挥舱视觉与人机交互重构](08-ui-ux-overhaul.md)

## 目标与已确认决定

在开机自启动之前，先解决不同电脑分辨率、宽高比（16:9 / 16:10 / 21:9 / 32:9）与 Windows DPI 缩放下 HUD 留白、发虚、过小或弹窗比例割裂的问题。

- **2026-12-19 用户确认**：
  - 采用 **方案 A：弹性三栏 HUD 舞台 + 自适应缩放档位 + 原生动态工作区重适配**。
  - 原阶段 09「开机自启动」顺延为 **阶段 10**。
  - 覆盖 13 组典型桌面分辨率与 DPI 组合矩阵（`1366×768` 至 `5120×1440`，含 `100%/125%/150%` 缩放及任务栏扣减工作区）。

## 实际产出

1. **纯函数弹性布局引擎**（[hudLayout.ts](../../../--package-manager/src/hudLayout.ts)）：
   - 实现 `computeHudLayout(viewportW, viewportH, scaleMode)`：不再锁定 `1920×1080` 等比居中，而是按三栏弹性结构（左栏时钟/认知视界/WSL、中央核心/磁吸轨道/指令舱、右栏系统遥测/情报流/GitHub 趋势）动态铺满工作区。
   - 1080p 含任务栏工作区（`1920×1032`）在「自动适配」下保持 `1.00×` 像素锐利呈现；带鱼屏（21:9 / 32:9）限制最大内容跨距避免面板过散；小屏与高 DPI（如 `1366×768`、`1080p @ 150%`）自动进入 `compact` 紧凑态防止文字过小和元素重叠。
   - 提供 `RESOLUTION_MATRIX`（13 组目标场景）与 `formatDisplayTelemetry` 显示遥测文案格式化。
2. **背景画布像素预算保护**（[hudPerf.ts](../../../--package-manager/src/hudPerf.ts)）：
   - 新增 `MAX_BG_PIXELS = 2560 × 1440` 与 `bgCanvasScale(width, height)`，确保 4K/5K 100% 缩放下背景离屏缓存不会突破 GPU 内存预算。
3. **偏好持久化与向后兼容**（[preferences.ts](../../../--package-manager/src/preferences.ts)、[hud_config.rs](../../../--package-manager/src-tauri/src/hud_config.rs)）：
   - 新增 `uiScaleMode`（`auto` / `compact` / `comfortable` / `large`），缺省值与旧版 `hud.json` 升级默认回落为 `auto`。
4. **Windows 原生动态显示重适配**（[desktop/layer.rs](../../../--package-manager/src-tauri/src/desktop/layer.rs)、[desktop.rs](../../../--package-manager/src-tauri/src/desktop.rs)、[lib.rs](../../../--package-manager/src-tauri/src/lib.rs)）：
   - 窗口子类化监听 `WM_DISPLAYCHANGE` 与 `WM_SETTINGCHANGE`（`SPI_SETWORKAREA`），120ms 防抖后自动调用 `fit_workspace` 贴合最新主屏工作区并向前端广播 `hud-display-changed`。
   - 新增只读命令 `get_display_info` 返回主屏物理分辨率、工作区尺寸与 DPI 缩放比。
   - 系统托盘新增「重新适配屏幕」菜单项作为兜底恢复入口。
5. **设置中心与弹性舞台样式**（[index.html](../../../--package-manager/index.html)、[styles.css](../../../--package-manager/src/styles.css)、[main.ts](../../../--package-manager/src/main.ts)）：
   - 在「桌面与性能」新增「显示与界面尺寸」分组（实时屏幕遥测微标 + 缩放倍率微标 + `自动适配 / 紧凑 / 舒适 / 超大` 分段战术刀片），沿用阶段 08 零灰字 + Telemetry Inspector + Instant-Apply 规范。
   - 舞台元素全部切换为 CSS 变量驱动，`<dialog>` 浮层与 `#toasts` 同步按 `--hud-dialog-scale` 比例缩放并保持视口边界约束。
   - `resize` 事件防抖 90ms 重建离屏 Canvas，`drawCore` 轨道椭圆与数据线按 `CS / coreSize` 映射，确保任意核心尺寸下连线精准对齐节点。
6. **自动化测试**（[hudLayout.test.mjs](../../../--package-manager/tests/hudLayout.test.mjs)、[settings.test.mjs](../../../--package-manager/tests/settings.test.mjs)、[hudPerf.test.mjs](../../../--package-manager/tests/hudPerf.test.mjs)）：
   - 校验 13 组分辨率 × 4 档缩放（共 52 组组合）无裁剪、无横向/纵向重叠、缩放单调递增与 1080p `1.00×` 精确映射。

## 验证结果

- **WSL 本地（2026-12-19，Node v22.22.2 / Cargo 1.100.1）**：
  - 前端：`tsc --noEmit` 零错误；`node --test tests/*.test.mjs` **73/73 通过**（含新增 `hudLayout.test.mjs` 13 组分辨率 × 4 档缩放矩阵校验、`settings.test.mjs` 设置项与零灰字校验、`hudPerf.test.mjs` 4K 背景像素上限校验）。
  - Rust：`cargo fmt --check` 通过；`cargo check --locked --offline` 通过（Linux 目标仅既有 `dom_query` unused_dependencies 警告）；`cargo test --lib --locked --offline` **30/30 通过**（含 `hud_config` 旧配置升级回落 `UiScaleMode::Auto` 与持久化往返）。
  - **Windows 实机验收（2026-12-19）**：用户确认实机验证通过。
- **Windows 实机验收清单**：
  - [x] Windows MSVC 编译通过（重点验证 `desktop.rs` / `desktop/layer.rs` 中 Win32 `WM_DISPLAYCHANGE`、`WM_SETTINGCHANGE` 与 `SPI_SETWORKAREA`）。
  - [x] 1080p `100% / 125% / 150%` 及实际高分屏/副屏下目视检查三栏布局、核心与项目轨道连线对齐、弹窗与 Toast 比例。
  - [x] 运行期间修改分辨率、切换任务栏自动隐藏、插拔显示器后 HUD 自动重新贴合工作区。
  - [x] 系统托盘点击「重新适配屏幕」可强制恢复 HUD 层级与工作区尺寸。
  - [x] 设置中心「显示与界面尺寸」显示真实显示器物理分辨率与 DPI，切换 4 档缩放即时生效且重启后保留。
  - [x] 确认 4K / 高分屏下 CPU、GPU、内存占用来符合既有预算（`active` CPU ≤ 2.5%、内存 ≤ 220 MB、`paused` CPU ≤ 0.2%）。
