# Handoff · 科幻桌面壁纸应用

> 更新时间：2026-12-11 · 阶段：**Tauri 开发阶段**

## 1. 项目目标
做一个科幻主题的 Windows 桌面壁纸应用，营造 **"AI 时代程序员与桌面的新交互"** 的感觉：桌面 = 指挥舱，既能看状态，也能操作，还能用自然语言下指令。

## 2. 已确定的决策
| 项 | 决策 |
|---|---|
| 嵌入方式 | **方案 B**：全屏、无边框、始终在最底层的窗口，同时隐藏系统桌面图标（不用 WorkerW 真壁纸模式） |
| 技术栈 | **Tauri**（Rust + Web 前端）；可视化用 Canvas/WebGL（后续可上 Three.js、GSAP） |
| AI 命令栏 | 用 **pi 框架**接入用户的 **DeepSeek API** |
| 多显示器 | 不考虑，只做单屏 |
| 数据面板 | AI 新闻 feed 和 GitHub Trending |
| 视觉风格 | ✅ **JARVIS 冰蓝全息 HUD**（`jarvis.html`）|

## 3. 功能模块（MVP 范围）
1. 时钟和日期
2. 系统状态（CPU / 内存 / GPU 仪表）
3. 自定义快捷格子：拖入 `.exe`/`.lnk` 绑定，双击启动
4. **AI 核心**（视觉焦点）：双击打开 VS Code
5. 项目轨道：最近的 VS Code 项目，双击用 VS Code 打开（后续读取 VS Code 的最近打开记录）
6. WSL 终端面板：双击执行 `wt -p Ubuntu-24.04` 或 `wsl.exe`
7. AI 新闻 feed
8. GitHub Trending
9. 命令栏：按 `/` 或 Ctrl+K 唤出，输入自然语言交给 DeepSeek 解析，再执行对应动作（如 `open_vscode(path)`、`run_in_wsl(cmd)`），AI 核心会同步显示"思考中"的动画

## 4. 技术调研结论
- **pi 框架** = badlogic（Mario Zechner）的 `pi-mono`，其中 `@mariozechner/pi-ai`（v0.73.1）是统一封装多家大模型的接口库，支持 DeepSeek（走 OpenAI 兼容接口）
- **环境**：Node v22.23.5、npm 已安装；**Rust/Cargo 未安装**，进入 Tauri 开发前需要先装（rustup，以及 MSVC Build Tools、WebView2）
- **性能要求**：壁纸常驻运行，被全屏应用遮挡或页面隐藏时要暂停渲染、降低帧率

## 5. 当前产出（`prototypes/`）
| 文件 | 状态 |
|---|---|
| `SPEC.md` | 原型的共享规格 |
| `index.html` | 4 宫格对比页 |
| `jarvis.html` | ✅ **选定风格**：JARVIS 冰蓝全息 HUD |
| `retro-crt.html` | 备用：银翼杀手/异形风格 |
| `minimal.html` | 备用：极简黑底单色线条 |

## 6. 待办 / 下一步
1. ✅ **Tauri 项目初始化完成**，已安装依赖
2. ✅ **系统托盘图标已实现**，使用正确的 Tauri 2 API
3. **把 `jarvis.html` 迁移进 Tauri 前端**，接入真实系统数据（CPU/内存/GPU）
4. 实现底层窗口：全屏无边框、始终在最底层、隐藏系统桌面图标（WorkerW 嵌入已实现）
5. 实现进程启动：VS Code、WSL、任意应用（快捷格子拖入绑定）
6. 读取 VS Code 最近项目列表
7. 数据源：AI 新闻 RSS、GitHub Trending
8. 接入 pi-ai + DeepSeek，实现命令栏工具调用
9. 打磨：开机自启、配置文件、音效

## 8. 最新进展（2026-12-11）
- ✅ 修复了 Tauri 2 托盘图标 API 错误：
  - `Menu::new` 返回 `Result`，需用 `?` 处理
  - `MenuItem::with_id` 需 5 个参数：`(manager, id, text, enabled, accelerator)`
  - 使用 `menu.append(&item)` 添加菜单项
- ✅ Release 模式编译成功（`src-tauri/target/release/jarvis-desktop.exe`）

## 7. 用户偏好
- 交流使用中文；喜欢先讨论、再看原型，然后再做决定
- 追求"真的炫酷、有电影感"，不要做成普通的后台仪表盘
