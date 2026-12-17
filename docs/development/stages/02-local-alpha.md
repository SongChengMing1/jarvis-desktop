# 02 本地可用 Alpha

**状态** 用户已在 Windows 验证项目轨道、全部项目列表、快捷格子、本地项目记录和 WSL 终端启动。真实系统指标已通过 Windows 实机验收，Alpha 四项主要功能均已验证。2026-12-12 更新。

## 目标

把 HUD 的模拟操作接到真实的 Windows 开发流程。用户可以从项目轨道打开 VS Code 项目、绑定并启动常用快捷方式、打开已安装的 WSL 发行版，并查看可用的系统指标。

## 实施与验收

| 顺序 | 交付物 | 验收方法 |
| --- | --- | --- |
| 1 | 项目轨道接通 VS Code | 从「添加项目」分别选择 Windows 和 WSL 目录。双击后确认 Windows 项目在本地窗口打开，WSL 项目在指定发行版的远程窗口打开。双击中央能量核心，确认 VS Code 按自身的启动设置打开。覆盖发行版尚未启动、目录已移动、VS Code 打开协议缺失，以及含空格、中文或 `#` 的目录。 |
| 2 | 快捷格子和本地项目记录 | 将 `.lnk` 和 `.exe` 分别拖到格子中，确认高亮命中正确且双击能启动。用另一个文件替换绑定，检查无效文件和已移动的文件有提示。加入 Windows 和 WSL 项目后重开 HUD，确认项目和格子绑定恢复且仍可打开。添加第 11 个项目，确认轨道同时显示最近 10 个且列表可打开更早的项目。取消和确认移除时核对同名项目的路径和发行版，并验证重启后保留排序和移除结果。复测 Windows 缩放为 125% 时的拖放。 |
| 3 | WSL 启动 | HUD 保留模拟日志动画。双击面板进入系统默认发行版，从「发行版」弹窗也可以刷新列表并打开指定发行版。验证 Windows 默认终端能获得焦点，已停止的发行版能冷启动，`pwd` 显示用户主目录。分别覆盖 WSL 不可用、未安装发行版与列表读取失败。 |
| 4 | 系统指标 | 接入真实 CPU、内存和可用的 GPU 指标。GPU 指标不可用时，CPU 和内存面板照常更新。 |

## 阶段记录

- 2026-12-11，用户在 Windows 验收通过 `0.1.0` NSIS 测试包的安装、运行、退出和卸载。 [桌面验证记录](01-desktop-validation.md)
- 2026-12-11，项目轨道首项支持 Windows 与 WSL 项目。两者共用 Windows 目录选择器。WSL 项目从 `\\wsl.localhost` 或 `\\wsl$` 路径读取发行版和 Linux 路径。HUD 在 Windows 宿主发出打开请求后反馈结果。项目记录的跨重启保存列在第二项。 [前端交互](../../../--package-manager/src/main.ts) · [Windows 宿主](../../../--package-manager/src-tauri/src/projects.rs)
- 2026-12-11，WSL 中使用单独安装的 Linux 前端依赖完成生产构建，`cargo check --locked --offline` 与 `cargo fmt --check` 通过。模拟宿主的前端交互检查覆盖预览、取消、重复添加、Windows 和 WSL 请求以及打开失败。Windows 原生模块在隔离环境通过 `x86_64-pc-windows-msvc` 类型检查。当前 WSL 环境做整应用 Windows 交叉检查时缺少离线依赖 `tempfile`。浏览器布局、系统目录对话框、VS Code 实际窗口和 WSL 冷启动仍待桌面验证。
- 2026-12-11，用户在 Windows 确认可以添加项目并从轨道双击进入 VS Code。中央能量核心接通原生启动，宿主使用 VS Code 自身的启动设置。WSL 前端生产构建、核心与项目轨道模拟交互、Linux Rust 检查和 Windows 原生模块交叉类型检查通过。核心双击和 WSL 冷启动仍待 Windows 桌面验证。 [能量核心交互](../../../--package-manager/src/main.ts)
- 2026-12-11，用户在 Windows 确认双击中央能量核心可以启动 VS Code。项目记录的跨重启保存和快捷格子绑定进入下一项，WSL 冷启动仍待专项复测。
- 2026-12-11，项目和快捷格子绑定写入 HUD 的 `hud.json`，启动时恢复。Windows 桌面版支持将单个 `.lnk` 或 `.exe` 拖入格子绑定或替换。双击由 Windows Shell 打开绑定文件。WSL 前端生产构建、模拟交互、Rust 配置读写测试和 Windows 原生代码隔离类型检查通过。完整 Windows 交叉检查缺少离线依赖 `tempfile`，真实拖放、启动和跨重启恢复待 Windows 桌面验收。 [配置实现](../../../--package-manager/src-tauri/src/hud_config.rs) · [快捷格子在阶段 06 移除](06-horizon.md)
- 2026-12-11，用户在 Windows 确认快捷格子拖放、应用启动和重启恢复通过。项目轨道同时展示的数量和移除项目的方式待确定。
- 2026-12-11，轨道展示最近添加或打开的 10 个项目，旧配置以添加顺序初始化。轨道下方的「全部项目」与添加按钮共用冰蓝控件。列表支持打开项目和确认后移除 HUD 记录，确认区显示路径和发行版。WSL 的前端生产构建、模拟交互和 Rust 配置测试通过，Windows 原生代码通过隔离类型检查。完整 Windows 交叉检查仍缺少离线依赖 `tempfile`。弹窗布局、实际启动及跨重启的排序和移除待 Windows 桌面验收。 [轨道与列表实现](../../../--package-manager/src/main.ts)
- 2026-12-11，用户确认「全部项目」和轨道上限改动通过 Windows 桌面验收。下一项接通 WSL 发行版列表和终端启动，复测发行版尚未启动时的行为。
- 2026-12-11，用户确认桌面终端面板继续播放模拟日志。双击启动 WSL 的系统默认发行版。「发行版」弹窗显示 Windows 宿主读取的已安装项和系统默认标记，支持刷新和打开指定项。终端由 Windows 默认终端应用承载，起始目录为发行版用户的主目录。 [HUD 入口](../../../--package-manager/src/main.ts) · [Windows 宿主](../../../--package-manager/src-tauri/src/wsl.rs)
- 2026-12-11，WSL 环境中的前端生产构建、模拟 DOM 与 Windows 宿主交互验证、WSL 输出解析测试及 Linux Rust 检查通过。WSL 原生模块通过隔离的 Windows MSVC 目标类型检查。完整 Windows 交叉检查缺少离线依赖 `tempfile`，当前沙箱中的 Chromium 无法启动，WSL 到 Windows 的互操作也无法运行 `wsl.exe`。弹窗实机布局、终端焦点、用户主目录和冷启动待 Windows 验收。
- 2026-12-11，用户反馈 HUD 发起启动后未显示终端，从 Windows PowerShell 手动运行 `wsl` 能进入发行版。HUD 改为经 Windows Shell 打开独立的可见 PowerShell，再运行 WSL。PowerShell 在 WSL 退出后保留，方便查看启动输出。WSL 环境中的前端生产构建、模拟交互、启动参数测试、Linux Rust 检查和 Windows 原生模块隔离类型检查通过。Windows 互操作仍不可用，待实机确认窗口显示、可输入和冷启动。 [终端启动实现](../../../--package-manager/src-tauri/src/wsl.rs)
- 2026-12-12，用户在 Windows 实机确认从 HUD 启动的 WSL 终端能正常显示和使用。冷启动及缺少 WSL 或发行版的情形留待专项复测。
- 2026-12-12，用户确定 GPU 自动选择，暂不显示温度。Windows 桌面版约每秒分别请求 CPU 与内存快照、GPU 负载。按显卡和引擎汇总进程负载，取每张卡最忙的引擎。首次选负载最高的卡，另一张卡连续 3 次领先至少 5 个百分点时切换，当前卡消失时立即重选。GPU 不可用时显示 `--`，30 秒后重试。页面隐藏或全屏覆盖时暂停，恢复时重新建立采样基线。浏览器继续模拟。 [仪表与轮询](../../../--package-manager/src/main.ts) · [Windows 采集](../../../--package-manager/src-tauri/src/system_metrics/native.rs) · [聚合与选择测试](../../../--package-manager/src-tauri/src/system_metrics.rs)
- 2026-12-12，WSL 使用独立 Linux 依赖完成前端生产构建，Linux Rust 类型检查、格式检查与 4 项库测试通过。模拟宿主检查覆盖预览、0% 与 100%、GPU 延迟和失败重试、暂停恢复及丢弃旧响应。采集模块在隔离环境通过 Windows MSVC x64 类型检查。完整 Windows 交叉检查缺少 `tempfile 3.27.0`，当前网络无法下载。沙箱无法运行 Chromium 或调用 Windows 桌面。待实机对照任务管理器检查负载趋势、型号与多卡切换，复测 GPU 计数器不可用、全屏恢复和长型号排版。超过 64 个逻辑处理器的多处理器组机器尚未做跨组统计。
- 2026-12-12，用户确认 CPU、内存和 GPU 仪表在 Windows 实机上验收通过。多卡切换、GPU 计数器不可用、长型号排版和全屏恢复的专项覆盖范围未单独确认。
- 继续复测上阶段的 DPI 缩放、锁屏恢复、原生拖放和输入法。Windows CI 待启用，CPU/GPU 的量化采样留到跨机内测。
