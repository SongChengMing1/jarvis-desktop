# 科幻桌面原型 — 共享规格

目标：单文件 HTML 视觉原型（`prototypes/<style>.html`），浏览器直接打开即可，**无任何外部依赖/CDN/网络请求**（纯 HTML+CSS+原生 JS + Canvas2D/WebGL 原生 API）。按 1920x1080 全屏设计，需自适应窗口尺寸。所有数据为 mock。界面文字用中文为主，可点缀英文术语。

## 必须包含的模块（布局可按风格自由发挥，但都要有）

1. **时钟 / 日期**：实时走动，风格化显示。
2. **系统状态**：CPU / 内存 / GPU 三个指标，用环形或条形仪表展示，数值用随机游走 mock 并动画平滑。
3. **自定义快捷格子**：8~10 个格子（风格决定形状，例如六边形蜂巢 / 方格 / 终端列表），其中 6 个已绑定 mock 应用（Chrome、微信、Obsidian、Figma、Steam、网易云音乐等，用字母/简易 SVG 图标即可），2~3 个为空槽显示 "+ 拖入应用"。悬停有发光/展开动效；双击弹出 toast："启动 <应用名>"。
4. **AI 核心**（视觉焦点，屏幕中央附近）：动态可视化（粒子球 / 能量环 / 波形等），持续动画。悬停增强，**双击** → toast "正在启动 VS Code…" 并播放一次明显的"激活"动画。
5. **项目轨道**：4~5 个最近项目（mock：scifi_wallpaper、blog-next、rust-playground、llm-agent、dotfiles）环绕或排列在 AI 核心周围，悬停显示路径，双击 toast "VS Code 打开 <路径>"。
6. **WSL 终端面板**：显示 mock 的终端输出（如 `wsl -l -v` 结果、Ubuntu-24.04 Running），有打字机/光标闪烁效果。双击 → toast "打开 WSL 终端 (Ubuntu-24.04)"。
7. **AI 新闻 feed**：5~6 条 mock 的 AI 新闻标题 + 来源 + 时间，可自动滚动或轮播。
8. **GitHub Trending**：5 个 mock 热门仓库（名称、描述、语言、今日 star 数）。
9. **命令栏（AI 指令入口）**：底部居中输入框，placeholder 如 "对 DeepSeek 说点什么… 例如：打开 blog 项目并启动 dev server"。按 `/` 或 Ctrl+K 聚焦。回车后：AI 核心进入"思考"动画状态 ~1.5s，然后在命令栏上方出现一个 mock 回复卡片，逐字流式输出，例如解析出的动作列表（`> open_vscode("D:/code/blog-next")`、`> run_in_wsl("pnpm dev")`），并 toast 执行结果。

## 通用要求
- toast 组件风格化，右下或顶部出现，2.5s 消失。
- 性能：requestAnimationFrame，页面隐藏时暂停；canvas 按 devicePixelRatio 处理。
- 页面右上角极小字标注风格名，例如 `PROTOTYPE · JARVIS`。
- 代码质量：结构清晰，单文件内分 CSS / HTML / JS 区块，注释简洁。
- 追求**真的炫酷、有电影感**，细节丰富（扫描线、网格、微动效、噪点、辉光等按风格取舍），不要做成普通后台仪表盘。
