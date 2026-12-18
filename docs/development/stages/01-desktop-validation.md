# 01 桌面验证

**状态** 已完成。Windows x64 NSIS 测试包通过安装、运行、退出和卸载验收。2026-12-11 更新。

## 目标与决定

用现有 HUD 验证单屏、无边框置底窗口。HUD 启用时隐藏系统桌面图标，正常退出时恢复启动前的显示状态。

## 2026-12-11 开发记录

- Windows 宿主改用 Tauri 置底窗口，按主屏工作区设置大小，为任务栏留出空间。托盘提供「显示 HUD」和「退出」。本次运行隐藏的 Explorer 图标列表会在正常退出时恢复，同一会话只运行一个 HUD 实例。 [Windows 宿主](../../../--package-manager/src-tauri/src/desktop.rs)
- HUD 接收 `.lnk` 和 `.exe` 拖放并提示文件名，完整绑定和启动留给 Alpha。中文输入法组合期间按 Enter 会保留命令栏输入。 [前端交互](../../../--package-manager/src/main.ts)
- 在项目根目录的 Windows PowerShell 中运行 `./--package-manager/dev-windows.ps1`。脚本会在首次运行时安装缺少的依赖，传入 `-Install` 可按锁文件重新安装。退出这轮测试时用托盘的「退出」，以执行图标恢复。 [调试脚本](../../../--package-manager/dev-windows.ps1)
- 在 WSL 独立依赖目录通过 `npm run build`，Linux 目标通过 `cargo check --offline --locked`。模拟事件验证了浏览器和 Tauri 拖放分支、`Ctrl+K` 聚焦和输入法 Enter 处理。Win32 图标和单实例代码通过 Windows 目标的独立类型检查。完整 Windows 构建缺少离线依赖，当前会话的 WSL 互操作也无法启动 Windows 程序，桌面验收待做。

### 「显示桌面」回归

- 用户在 Windows 实测发现，点击任务栏的「显示桌面」或按 `Win+D` 后 HUD 一同消失。HUD 现在跟随 Explorer 桌面层的 Z 顺序。窗口被最小化或隐藏时，定时检查会恢复 HUD 并保留当前焦点。 [桌面层实现](../../../--package-manager/src-tauri/src/desktop/layer.rs)
- 2026-12-11，在 WSL 通过 Linux `cargo check --offline --locked`，桌面层模块通过 Windows MSVC 目标的独立类型检查。用模拟窗口验证了失序恢复、隐藏和最小化恢复、最小化坐标保护以及退出时清理。
- 2026-12-11，用户在 Windows 上确认「显示桌面」隐藏 HUD 的问题已解决。DPI 缩放、锁屏恢复、拖放和退出等项目仍按下方清单验收。

### 全屏暂停与性能基线

- Windows 宿主每 250 毫秒检查前台窗口的实际可见边界，判定是否覆盖主屏。桌面外壳和 HUD 自身从检测中排除。状态变化通过 Tauri 通知前端，并记录到 Windows 调试终端。 [全屏检测](../../../--package-manager/src-tauri/src/desktop/fullscreen.rs)
- 前端在页面隐藏或主屏全屏覆盖时停止 Canvas、模拟仪表与终端打字的动画时钟，同时暂停 CSS 动画和核心闪光。两个暂停原因都解除后，HUD 从原来的动画进度恢复，时钟立即刷新。 [渲染循环](../../../--package-manager/src/main.ts)
- 2026-12-11，在 WSL 通过 `npm run build` 和 Linux `cargo check --offline --locked`。覆盖检测通过 Windows MSVC 目标的独立类型检查。模拟验证了窗口范围、暂停恢复、初始状态和事件先后顺序，以及原有拖放和键盘事件。WSL 中的完整 Windows 交叉构建缺少离线依赖。
- 2026-12-11，用户提供的 Windows 调试日志包含四组全屏覆盖和覆盖结束状态，并确认返回桌面后 HUD 动画恢复。测试机上 HUD 的 CPU 占用较低，任务管理器中未观察到可分辨的变化。CPU/GPU 的量化对比留到跨机内测。

实机验收时保持 HUD 调试终端开启。先观察桌面可见时的资源占用，再让浏览器 `F11` 全屏并保持焦点，最后退出全屏并按 `Win+D` 回到 HUD。每种状态稳定采样约 15 秒，记录 `jarvis-desktop` 和它的 WebView2 进程的 CPU/GPU 占用，以及终端中暂停和恢复的日志。可以用后台采样工具记录资源数据，以保持全屏窗口的焦点。普通窗口或正常最大化至工作区时，仍能看到的 HUD 区域应继续播放。

### 2026-12-18 · P0/P1 性能优化与工作区遮挡策略升级

- 实机反馈开启 HUD 时任务管理器中 WebView2 总占用约 `7.3% CPU / 351.2 MB`（GPU 进程 `3.2% / 177.9 MB`，渲染进程 `4.0% / 146.3 MB`），使用 VS Code 和浏览器偶发明显卡顿。排查主因是原全屏检测只比对含任务栏的 `rcMonitor` 且只看前台窗口，导致最大化或分屏覆盖工作区时 HUD 未暂停，叠加 `backdrop-filter`、全屏 `background-position` 动画、无上限 `rAF` 及每秒 PDH GPU 枚举。
- **P0 遮挡与降频**：新增平台无关几何状态机 [occlusion.rs](../../../--package-manager/src-tauri/src/occlusion.rs)，并在 [fullscreen.rs](../../../--package-manager/src-tauri/src/desktop/fullscreen.rs) 中沿 Z-Order 向上枚举位于 HUD 之上的可见、非最小化、非 Cloaked（`DWMWA_CLOAKED`）、非透明覆盖窗口，支持三态推送（`hud-visibility-changed` 兼容保留 `fullscreen-coverage-changed`）：
  - `paused`：真全屏、最大化覆盖工作区、或多窗分屏并集覆盖 HUD 面积 `≥ 95%` 时完全暂停 `rAF`、CSS 动画和指标轮询；
  - `throttled`：前台为其他应用且部分遮挡 HUD 时降至 `12 FPS`、暂停次要 CSS 动画与模拟终端打字，系统指标放宽至 `5 s`；
  - `active`：桌面或 HUD 活跃可见时上限 `30 FPS`。
- **P0/P1 前端合成与绘制优化**：移除 `.panel` 的 `backdrop-filter` 和高频 SVG `filter: drop-shadow`；静止 `#scan` 与 `#noise` 消除全屏 Paint 动画和超界合成层；项目轨道 `.proj` 改用 `transform: translate3d(...)` 消除每帧 Layout；`#bg` 限制 `1x DPR` 并预烘焙底色/辉光/网格、`#core` 限制 `≤ 1.5x DPR` 并离屏缓存刻度环/分段环/内环/雷达扇区，粒子球与尘埃分桶批量绘制，时钟与仪表增加脏检查，WSL 终端打字改为增量文本节点更新。新增 [hudPerf.ts](../../../--package-manager/src/hudPerf.ts) 与 [hudPerf.test.mjs](../../../--package-manager/tests/hudPerf.test.mjs)。
- **P1 后端采样与定时器优化**：系统指标轮询放宽为 CPU/内存 `2 s`、GPU `2.5 s`（`throttled` `5 s`）；[system_metrics.rs](../../../--package-manager/src-tauri/src/system_metrics.rs) 与 [native.rs](../../../--package-manager/src-tauri/src/system_metrics/native.rs) 复用 PDH 缓冲区并原地解析 UTF-16 引擎名，消除每次采样的堆 `String` 分配；[layer.rs](../../../--package-manager/src-tauri/src/desktop/layer.rs) 定时器从 `200 ms` 调整为 `400 ms`。
- 性能指标与开发守则已写入 [AGENTS.md](../../../AGENTS.md)。WSL 本地通过隔离构建（`tsc && vite build`）、64 项前端测试、Rust 格式检查与 29 项 Rust 库单测。
- 2026-12-18，用户确认本次 P0/P1 性能优化与工作区遮挡升级已通过 Windows 实机验收（未附具体环境与逐项任务管理器采样数值；跨机定量基线继续留待阶段 09/10 记录）。

### Windows 0.1.0 NSIS 测试安装包

- 2026-12-11，测试包使用 `JARVIS Desktop`、应用标识 `com.scm.jarvis-desktop` 和 Windows x64 目标。NSIS 安装到当前用户，缺少 WebView2 时使用联网引导程序。 [Windows 打包配置](../../../--package-manager/src-tauri/tauri.windows.conf.json) · [Tauri 安装器说明](https://v2.tauri.app/distribute/windows-installer/)
- 本地和 CI 共用 `bundle:windows` 命令。CI 工作流可手动触发，将生成的 `*-setup.exe` 保存为 `jarvis-desktop-windows-x64-nsis` 构建产物。 [Windows CI 工作流](../../../.github/workflows/windows-test-installer.yml)
- 在 WSL 验证了合并后的 Tauri 配置、版本号和 CI 产物路径，隔离构建通过前端步骤。WSL 到 Windows PowerShell 的互操作失败，离线交叉构建缺少 Windows 依赖。CI 工作流待在 GitHub 仓库启用。
- 2026-12-11，用户在 Windows 上确认测试安装包的安装、运行、退出和卸载均正常。

在项目根目录的 Windows PowerShell 中运行。首次构建时先执行 `npm.cmd --prefix .\--package-manager ci` 安装依赖。

```powershell
npm.cmd --prefix .\--package-manager run bundle:windows
```

产物位于 `--package-manager/src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`。验收时先从托盘退出已有的调试版，再安装测试包并从开始菜单启动。验证 `Win+D` 和全屏恢复，随后从托盘退出，确认桌面图标恢复原有状态。最后从 Windows 的「已安装的应用」卸载，检查开始菜单快捷方式和安装的应用已移除。

## 实施与验收

| 顺序 | 工作 | 验收方法 |
| --- | --- | --- |
| 1 | 建立 Windows PowerShell 调试入口和 WSL 独立前端构建流程 | 从干净的依赖目录按文档启动预览；从 Windows 入口启动应用并看到诊断日志。 |
| 2 | 将桌面启动切到置底窗口，接通托盘退出和图标状态恢复 | 打开普通窗口，分别用 `Win+D` 和任务栏的「显示桌面」回到桌面，确认 HUD 可见。再次切换时，原应用恢复且盖在 HUD 上。分别在图标原本显示和隐藏的条件下测试退出。 |
| 3 | 验证单屏输入和窗口恢复 | HUD 可双击，能接收到 `.lnk` 文件拖放事件，命令栏可输入中文。在不同 DPI 缩放和锁屏恢复后检查布局与焦点。真实应用启动在 Alpha 接入。 |
| 4 | 实现全屏暂停并记录性能基线 | 在桌面可见、被全屏应用覆盖、返回桌面三种状态记录动画和 CPU/GPU 占用，并验证动画正常恢复。 |
| 5 | 打出第一份带版本号的测试安装包 | Windows CI 生成 NSIS 测试包。在 Windows 测试会话安装、启动、托盘退出并卸载一次，记录 Windows 版本、缩放比例、安装包版本和复现结果。 |

第 4 项的功能验证和第 5 项的本地安装包验收均已完成。DPI 缩放、锁屏恢复、原生拖放及输入法的详细复测随 [Alpha](02-local-alpha.md) 继续。Windows CI 仍待启用，资源占用的定量采样纳入跨机内测。
