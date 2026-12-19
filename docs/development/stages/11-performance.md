# 11 常驻性能优化

**状态** 2026-12-19，已完成。已在 AMD Ryzen 7 7840HS / Radeon 780M 集显 Windows 11 实机完成编译打包、Vite 分包核对与三态+5分钟长稳基准采样，用户确认通过。

[开发路线图](../README.md) · [上一阶段 10 开机自启动](10-autostart.md)

## 目标与已确认决定

围绕 [AGENTS.md](../../../AGENTS.md) 性能预算开展系统性优化与可观测性建设：
- **全遮挡暂停（`paused`）**：WebView2 总 CPU ≤ `0.2%`，GPU `0%`（零 `rAF`、零 CSS 动画、零后台定时器与指标采样）。
- **半遮挡后台（`throttled`）**：Canvas 封顶 `12 FPS`，次级装饰动画暂停，系统/GPU 采样降频至 `≥ 5 s`。
- **桌面可见（`active`）**：Canvas 封顶 `30 FPS`，WebView2 总 CPU ≤ `2.5%`，常驻内存 ≤ `220 MB`。

关键架构决定：
1. **零新增依赖**：Windows 进程树诊断复用已有 `windows = "0.62"`，仅新增 `Win32_System_Diagnostics_ToolHelp` 与 `Win32_System_ProcessStatus` features，不改动 `Cargo.lock` 与 `package-lock.json`。
2. **按需采样（零常驻开销）**：`PerfTracker` 环形缓冲区与 `get_hud_process_metrics` 仅在打开「设置 → 桌面与性能」面板时启用，切换标签页或关闭设置后立即停止。
3. **重型渲染依赖懒加载**：将 `marked`、`highlight.js`、`katex` 及其 CSS 移出首屏启动路径，仅在用户聚焦输入框、展开已有对话或发起对话时动态加载。
4. **独立 Windows 基准脚本**：提供 `bench-windows.ps1` 自动采集宿主 + WebView2 全进程树 CPU/内存/GPU 与明细，直接对照预算给出 `PASS/FAIL`。

## 实际产出

### 1. 全遮挡零唤醒与原生后台减负
- **[horizon.ts](../../../--package-manager/src/horizon.ts)**：移除脱离可见状态生命周期的独立 `setInterval(60s)` 与启动 `setTimeout(2.5s)`，统一收口至 `sync(visible)` 管理；`paused` 期间零定时器残留。
- **[fullscreen.rs](../../../--package-manager/src-tauri/src/desktop/fullscreen.rs)**：
  - `paused` 状态轮询间隔放宽至 `500ms`（活跃态维持 `300ms`），唤醒次数减少约 40%。
  - 前台最大化快速通道同时匹配 `hud_bounds` 与 `monitor_bounds`，避免最大化窗口覆盖工作区时仍遍历最多 512 个 Z-order 窗口。
- **[layer.rs](../../../--package-manager/src-tauri/src/desktop/layer.rs)、[desktop.rs](../../../--package-manager/src-tauri/src/desktop.rs)、[lib.rs](../../../--package-manager/src-tauri/src/lib.rs)**：`HudVisibilityState` 改为 `Arc<AtomicU8>` 共享，`paused` 期间 `LAYER_TIMER` 退避至每 3 tick（`1200ms`）执行一次 `refresh`；`WM_WINDOWPOSCHANGING` 仍即时响应层级变动。
- **[system_metrics/native.rs](../../../--package-manager/src-tauri/src/system_metrics/native.rs)**：`get_gpu_metrics` 在 `reset = true` 时不再销毁并重建 `GpuSampler`，跨遮挡恢复周期复用 DXGI 适配器表、PDH 句柄与缓冲，仅重新采集首帧基线。

### 2. GPU 合成层、内存与 Canvas 渲染优化
- **[index.html](../../../--package-manager/index.html)、[styles.css](../../../--package-manager/src/styles.css)**：
  - 移除独立全屏 `#scan` 层，将扫描线合并至 `#vignette.with-scan`，减少一层全屏合成纹理。
  - `#flash` 默认 `hidden`，仅在双击核心激活播放动画期间显示，结束/取消后立即隐藏。
  - `.panel` 增加 `contain: layout style;`，隔离各面板 DOM/SVG 更新导致的布局与样式重算。
  - 在 `throttled` / `static` 下暂停 `#clock .t .colon`；新增 `.hud-eco` 暂停呼吸灯、核心小图标与光标等次级装饰动画。
- **[main.ts](../../../--package-manager/src/main.ts)、[hudPerf.ts](../../../--package-manager/src/hudPerf.ts)**：
  - **噪点按需懒生成**：`#noise` 改为 `128×128` 离屏纹理，仅在「标准模式 + 背景特效」同时开启时生成并挂载。
  - **背景画布减载**：静态节能模式直接绘制六边形网格到主画布并释放离屏 `hexCache`（省约 8–15 MB 内存）；`bgStaticDrawn` 标志使半遮挡/`!backgroundEffects` 且核心未激活时跳过全屏 `drawImage`；省电模式粒子尘埃减半且像素上限收紧至 `1920×1080`（`ECO_MAX_BG_PIXELS`）。
  - **核心画布裁剪与零字符串分配**：离屏层按实际外径紧凑分配（`tickRingCache=780`、`segRingCache=640`、`reactorRingCache=216` 体积缩减 ~93%、`radarCache=720`）；`eco` 模式 `coreDpr` 封顶 `1.0`；半遮挡跳过 `radarCache`；`eco`/`throttled` 粒子球步进减半；固定透明度圆环复用 `RING_STYLES` 常量。
  - **定时器辅助帧循环**：`eco`（15 FPS）与 `throttled`（12 FPS）使用 `setTimeout` 协同 `requestAnimationFrame`，在 60–165Hz 屏幕上大幅减少无效 JS vsync 唤醒。

### 3. 对话重型依赖懒加载
- **[copyButton.ts](../../../--package-manager/src/copyButton.ts)、[markdown.ts](../../../--package-manager/src/markdown.ts)、[chat.ts](../../../--package-manager/src/chat.ts)、[vite-env.d.ts](../../../--package-manager/src/vite-env.d.ts)**：
  - 从 `markdown.ts` 拆出轻量的 `copyButton.ts`，移除 `styles.css` 顶层的 `@import 'katex/dist/katex.min.css';`。
  - `chat.ts` 通过 `loadMarkdown()` 动态加载 `markdown.ts`（含 `marked`、`highlight.js`、`katex`）及 KaTeX CSS；对话抽屉未展开时延迟渲染历史记录（`historyDirty`），仅在聚焦输入框、展开已有记录或发送对话时触发加载。

### 4. 按需进程树遥测与 Windows 基准脚本
- **[perf_diagnostics.rs](../../../--package-manager/src-tauri/src/perf_diagnostics.rs)**：新增 `get_hud_process_metrics` 原生命令（`spawn_blocking`），通过 `CreateToolhelp32Snapshot` + `GetProcessMemoryInfo` (`PROCESS_MEMORY_COUNTERS_EX`) + `GetProcessTimes` 统计宿主与 WebView2 子进程总数、工作集、私有提交内存及归一化 CPU%。
- **[index.html](../../../--package-manager/index.html)、[settings.ts](../../../--package-manager/src/settings.ts)、[main.ts](../../../--package-manager/src/main.ts)**：在「桌面与性能」设置页新增 `#perfTelemetryBar`（零灰字，实时显示状态、FPS、均值/P95 帧耗时、进程树 CPU/内存与「复制诊断报告」按钮），`settings.ts` 新增 `settings-section-changed` 事件确保仅在该页打开时采样。
- **[bench-windows.ps1](../../../--package-manager/bench-windows.ps1)**：交互式 Windows 实机基准脚本，采集硬件配置及 `Active` / `Throttled` / `Paused`（可选 `-SoakMinutes` 长稳）下的全进程树 CPU、GPU（按 PID 过滤 `\GPU Engine(*)\Utilization Percentage`）、工作集/私有内存及 Role 明细（Host / Browser / GPU / Renderer / Utility），输出 Markdown 报告并自动判定预算。

## 验证结果

- **WSL 本地（2026-12-19，Node.js v22.22.2）**：
  - 类型检查：`./node_modules/.bin/tsc --noEmit` 零错误。
  - 前端测试：`node --test tests/*.test.mjs` **78/78 通过**（新增 eco 像素/DPR 封顶、定时器辅助调度、`PerfTracker` 环形缓冲与预算判定测试，并校验 CSS 合并扫描线、移除 KaTeX 同步导入、`.hud-eco`、`.panel { contain: layout style }` 及 `#perfTelemetryBar` 无灰字）。
  - Vite 构建：WSL 中因 Windows `node_modules` 缺少 Linux `@rolldown/binding-linux-x64-gnu` 原生绑定无法直接执行（按规范未在 WSL 覆盖 Windows `node_modules`），需在 Windows 下运行 `npm run build` 确认分包体积与 KaTeX CSS 懒加载效果。
  - Rust 检查与单测：`cargo fmt --check` 通过；`cargo check --locked --offline` 通过（Linux 目标仅既有 `dom_query` unused_dependencies 警告）；`cargo test --lib --locked --offline` **37/37 通过**（含新增 `perf_diagnostics::tests` 2 项）。
  - 锁文件：`Cargo.lock` 与 `package-lock.json` 均未改动。

## Windows 实机验收与基准记录

实机环境：**Microsoft Windows 11 家庭版 中文版 (10.0.26100)** · **AMD Ryzen 7 7840HS w/ Radeon 780M Graphics（16 逻辑核）** · **主屏逻辑分辨率 `1536×960`**（另挂载 IddDesk / GameViewer / Honor 虚拟显示适配器）· 采样时间 **2026-12-19 16:18:43**（宿主 PID `32844`，共 7 个进程）。

- [x] **Windows MSVC 编译与 Vite 分包核对**：
  - 首屏主 JS `index-*.js`：`462 KB → 85 KB`（**-81.6%**）。
  - 首屏主 CSS `index-*.css`：`80 KB → 52 KB`（**-35.0%**）。
  - 异步/拆分产物：`markdown-CqZpUhew.js`（`386 KB`）、`katex-DEcVZfaU.css`（`29 KB`）、`horizon-Dn60okuU.js`（`73 KB`）。
- [x] **三态与 5 分钟长稳基准测试（`bench-windows.ps1`）**：
  - **Active（桌面可见，15s）**：CPU `2.58% / 3.2%`（略高于 2.5% 目标 0.08%），GPU `17.46% / 22.41%`，`WorkingSetSize` 累加 `793.75 / 818.3 MB`（私有提交 `544.99 MB`）。用户实机核对任务管理器口径约 **`400 MB`**（脚本直接累加 7 个 WebView2 进程 `WorkingSetSize`，包含共享 DLL/页面映射导致数值偏高），确认桌面可见态 ~400 MB 可接受通过。
  - **Throttled（半遮挡后台，15s）**：CPU `0.63% / 0.95%`（较 Active 降 ~76%），GPU `3.12% / 4.59%`（较 Active 降 ~82%），工作集累加 `759.39 / 829.5 MB`（私有提交 `510.23 MB`）。
  - **Paused（全屏/最大化覆盖，15s）**：CPU **`0% / 0.03%`（PASS ≤ 0.2%）**，GPU **`0% / 0%`（PASS）**，工作集累加 `656.87 / 797.5 MB`（私有提交 `403.56 MB`）。
  - **Soak（5 分钟长稳）**：CPU `0.01% / 0.13%`，GPU `0% / 0%`，工作集累加 `628.27 / 644.2 MB`（私有提交 `380.92 MB`），内存反而回落，**无泄漏趋势**。
- [x] **默认档位决策**：维持默认 `standard`（30 FPS），同时保留 `eco`（15 FPS）与 `static`（0 FPS）按需切换；全屏覆盖零 CPU/GPU 占用与长稳均达标。
- [ ] **专项补充（带入阶段 12）**：`eco` / `static` 档位实机对比采样、`#perfTelemetryBar` 诊断面板与对话懒加载跨机复测。

### 实测数据记录（2026-12-19，AMD 7840HS / Radeon 780M）

| 机器 / GPU / 分辨率 | 档位 | 场景 | 进程数 | CPU 均值/峰值 | GPU 均值/峰值 | 工作集均值/峰值 (MB) | 私有提交 (MB) | 结论 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| 7840HS / Radeon 780M / 1536×960 | Standard | Active (15s) | 7 | 2.58% / 3.2% | 17.46% / 22.41% | 793.75 / 818.3 | 544.99 | 通过（用户确认任务管理器口径 ~400 MB） |
| 7840HS / Radeon 780M / 1536×960 | Standard | Throttled (15s) | 7 | 0.63% / 0.95% | 3.12% / 4.59% | 759.39 / 829.5 | 510.23 | 通过（明显降频降耗） |
| 7840HS / Radeon 780M / 1536×960 | Standard | Paused (15s) | 7 | 0% / 0.03% | 0% / 0% | 656.87 / 797.5 | 403.56 | PASS |
| 7840HS / Radeon 780M / 1536×960 | Standard | Soak (5min) | 7 | 0.01% / 0.13% | 0% / 0% | 628.27 / 644.2 | 380.92 | PASS（无内存泄漏） |

> 进程明细（Active）：Browser `157.8MB` / GPU `385.3MB` / Host `57.6MB` / Renderer `126.2MB` / Utility `65.6MB`。
> 进程明细（Paused）：Browser `157.7MB` / GPU `226.9MB` / Host `57.2MB` / Renderer `124.2MB` / Utility `65.6MB`。
> 后续可在阶段 12 进一步排查 WebView2 GPU 进程（Active `385MB` → Paused `227MB`）及多进程共享映射口径，使 `bench-windows.ps1` 与任务管理器「专用工作集」一致。
