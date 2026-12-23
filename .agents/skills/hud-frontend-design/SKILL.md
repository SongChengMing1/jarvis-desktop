---
name: hud-frontend-design
description: >-
  Use when designing or redesigning Trove (案匣) Warm Ivory single-window
  workbench, Spotlight-style quick-chat popover, lightweight side floating
  capsule, or standalone interactive HTML visual prototypes under prototypes/.
  Enforces Warm Ivory paper-and-terracotta aesthetics, zero visual clutter,
  clear tab separation, and prototype-first validation alongside ui-ux-pro-max.
---

# Trove（案匣）前端设计与原型工作流（暖米白工作台与快捷入口版）

用于设计或迭代单主工作台（`main`）、`Alt+Space` 快捷对话浮窗（`quick-chat`）、侧边悬浮胶囊（`edge-capsule`）或产出 `prototypes/*.html` 可交互视觉原型。设计决策与细节核验时需与本地 `.agents/skills/ui-ux-pro-max/` 协同使用。

## 1. 工作流程（原型先行）

1. **先做独立原型，不动生产代码**：视觉重构或复杂新模块先在 `prototypes/<name>.html` 交付单文件、零外部依赖、浏览器直接打开即可点按体验的高保真 HTML 原型；原型应模拟真实多壁纸桌面环境（浅色/深色/自然风景切换）、应用切换与 `Win+D` 回归，直观验证主工作台、快捷对话浮窗与侧边胶囊的协同体验。
2. **结合 `ui-ux-pro-max` 校验**：对照对比度（≥ 4.5:1）、键盘导航与焦点可见性、弹窗/浮层焦点闭环与 `Esc` 返回、拖拽操作的非拖拽替代入口、动画克制与 `prefers-reduced-motion` 等规则收敛细节。
3. **分阶段确认后落地生产**：用户确认原型满意后，再同步落入 `--package-manager/` 正式代码，保持零 `backdrop-filter` 与重型模块按需懒加载。

## 2. 暖米白工作台与浮窗视觉规范

- **表面与层级（Warm Ivory Paper & Terracotta）**：
  - 主内容区底色：`#FFFDF9` → `#FAF6EF` 温润纸感微渐变；左侧导航栏与次级区域 `#F3EDE3`；输入框与微表面 `#F5F0E7`；悬停态 `#EFE7DB`。
  - 文本对比：主标题/正文 `#241F1A`（深咖墨）、次级正文 `#473F37`、辅助元信息 `#70655A`（保证浅底对比度 ≥ 4.5:1）。
  - 品牌强调色：陶土琥珀 `#C47239`（Hover/Press `#A95C27`，柔和底色 `rgba(196, 114, 57, .12)`）；状态色克制温润（绿 `#2D8A5E`、琥珀 `#C87619`、红 `#C24646`）。
  - **窗口质感**：主工作台采用标准非透明窗口 + 原生 DWM 圆角阴影；快捷对话浮窗与侧边胶囊不使用高耗 GPU 的 `backdrop-filter`，依靠高质感暖纸面 + `1px` 精致暖边 + 双层柔和阴影在亮/暗壁纸与任意前台应用之上均轮廓清晰。
- **单主工作台布局（Single Main Workbench）**：
  - 左侧精简固定导航栏：顶部品牌徽记，主区依次为 **对话 / 每日新闻 / GitHub 热榜 / 云匣**，底部独立固定 **设置**；当前激活项采用暖纸高亮 + 陶土琥珀强调。
  - 顶部统一轻盈标题栏：承载当前模块名称、上下文操作图标按钮以及窗口最小化/最大化/隐藏到托盘按钮，整体可拖动。
- **快捷对话浮窗（`Alt+Space` Quick Chat）**：
  - 单一自包含浮窗：单行输入框 + 内联模型选择下拉 + 发送/停止按钮 + 就地流式回复区（展开时平滑延展，不再拆分独立子窗）+ 一键「转入主工作台」按钮。
- **侧边悬浮胶囊（Edge Capsule）**：
  - 单个极简暖米白/陶土琥珀贴边胶囊，停靠主屏左/右边缘并支持垂直拖动；左键切换主工作台，右键提供快捷跳转菜单（快捷对话 / 各模块 / 切换左右边 / 隐藏胶囊），且设置中可随时开关与重置。

## 3. 核心设计方法论

### 简洁与直观（Zero Clutter）
- **零灰色说明小字**：不写解释性段落、副标题说明书或底部常驻 `TIP` / `TELEMETRY` 提示条；控件含义靠清晰位置、精准图标和自然标签直接表达。
- **零内部技术术语**：面向用户的界面绝不堆砌协议名、权限 Scope、加密算法、密钥存储方式、熵值比特数或内部存储路径（如 `drive.file`、`DPAPI`、`Argon2id`、`AES-256-GCM`、`108 bits`）。
- **色彩与形态直接表达状态**：优先用边框色、强调点与高亮态传达连接/展开/锁定状态，不叠放冗余文字小块。

### 清晰的模块与状态分离
- **配置与业务彻底隔离**：如云匣的账号连接独立成专属页签，绝不在文件/笔记/密码本顶部叠放连接横幅。
- **互斥状态严格隔离**：样式表必须包含 `[hidden] { display: none !important; }`，防止 `display: flex / grid` 覆盖 `hidden` 属性。

### Quiet Chrome 与控件统一
- **去盒中盒**：摒弃层层嵌套厚边框，列表采用极淡暖分割线与留白；次级行操作默认静默、悬停浮现。
- **同组按钮形态统一**：工具栏内并列动作统一使用线性 SVG 图标按钮（禁止 Emoji 图标或文字/图标混排），所有可点击元素明确 `cursor: pointer`。

## 4. 交付前自检清单

- [ ] 主工作台左侧导航清晰无拥挤，5 大视图（对话 / 每日新闻 / GitHub 热榜 / 云匣 / 设置）在单窗内无缝切换？
- [ ] `Alt+Space` 快捷对话浮窗在单窗内完成输入、模型切换、就地流式回复与一键转入主工作台？
- [ ] 侧边悬浮胶囊在亮/暗/风景壁纸与前台应用上均对比度清晰（≥ 4.5:1），支持左右边拖动、右键菜单与全屏自动隐藏？
- [ ] 全界面已扫除解释性灰字、常驻提示栏、内部技术术语与 Emoji 图标？
- [ ] 样式包含 `[hidden] { display: none !important; }`、`cursor: pointer`、可见键盘焦点环、`scroll-padding` 与 `prefers-reduced-motion`，且零 `backdrop-filter`？
- [ ] 原型内联 `<script>` 已通过 `node` 语法检查？
