---
name: hud-frontend-design
description: >-
  Use when designing or redesigning JARVIS Desktop Warm Ivory modular overlay
  widgets, vertical edge pills, expanded foreground windows, or standalone
  interactive HTML visual prototypes under prototypes/. Enforces Warm Ivory
  paper-and-terracotta aesthetics, wallpaper-resilient contrast, zero visual
  clutter, clear tab separation, and prototype-first validation alongside
  ui-ux-pro-max.
---

# JARVIS Desktop 前端设计与原型工作流（暖米白桌面挂件版）

用于新增模块窗口、重构桌面挂件界面或产出 `prototypes/*.html` 可交互视觉原型。设计决策与细节核验时需与本地 `.agents/skills/ui-ux-pro-max/` 协同使用。

## 1. 工作流程（原型先行）

1. **先做独立原型，不动生产代码**：视觉重构或复杂新模块先在 `prototypes/<name>.html` 交付单文件、零外部依赖、浏览器直接打开即可点按体验的高保真 HTML 原型；原型应模拟真实用户桌面壁纸（提供浅色/深色/自然风景等多套壁纸切换以检验对比度）与桌面快捷方式图标。
2. **结合 `ui-ux-pro-max` 校验**：对照对比度（≥ 4.5:1）、键盘焦点可见性、拖拽操作的非拖拽替代入口、动画克制与 `prefers-reduced-motion` 等规则收敛细节。
3. **多轮精简后落地生产**：用户确认原型满意后，再同步落入 `--package-manager/` 正式多窗口代码，保持零 `backdrop-filter` 与重型模块按需懒加载。

## 2. 暖米白桌面叠加视觉规范

- **表面与层级（Wallpapers-Resilient Warm Ivory）**：
  - 主窗口/主面板底色：`#FFFDF9` → `#FAF6EF` 温润纸感微渐变；侧栏/次级区域 `#F3EDE3`；输入框与微表面 `#F5F0E7`。
  - 文本对比：主标题/正文 `#241F1A`（深咖墨）、次级正文 `#4A423A`、辅助元信息 `#786D61`（保证浅底对比度 ≥ 4.5:1）。
  - 品牌强调色：陶土琥珀 `#C47239`（Hover/Press `#A65B26`，柔和底色 `rgba(196, 114, 57, .12)`）；状态色保持克制温润（绿 `#2D9364`、琥珀 `#D47E1A`、红 `#C94A4A`）。
  - **跨壁纸清晰度**：组件直接浮在任意亮/暗壁纸上，不使用高耗 GPU 的 `backdrop-filter`，而是使用实体高质感暖纸面 + `1px` 精致暖边（`rgba(116, 98, 78, .20)` 外描边 + `inset 0 1px 0 rgba(255, 255, 255, .92)` 顶高光）+ 双层柔和阴影，在极亮白壁纸与极暗黑壁纸上均轮廓清晰、干净高级。
- **左右边缘竖排小方框（Vertical Edge Pills）**：
  - 仅停靠屏幕左/右边缘，贴边侧直角或微圆角、外侧柔和圆角（如 `12px`），采用竖排中文（`writing-mode: vertical-rl`），配极简线性 SVG 图标或小圆点。
  - 折叠态温润静谧；对应大窗口展开时保持显示并切换为陶土琥珀高亮激活态，再点一次即折叠。
  - 拖拽时提供柔和吸附预览与防重叠避让，且提供右键菜单/设置项的“停靠左侧 / 停靠右侧 / 重置位置”非拖拽备选方式。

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

- [ ] 在亮色壁纸、暗色壁纸、彩色风景壁纸下，边缘小方框、底部对话框与展开大窗的边界和文字对比度（≥ 4.5:1）均清晰舒适？
- [ ] 全界面已扫除解释性灰字、常驻提示栏、内部技术术语与 Emoji 图标？
- [ ] 边缘小方框仅允许左右边缘竖排停靠，拖拽自动避让重叠，且提供非拖拽的停靠/重置方式？
- [ ] 展开大窗支持多开且为独立前台窗形态，展开时对应边缘小方框保持显示并高亮，再点一次即可折叠？
- [ ] 样式包含 `[hidden] { display: none !important; }`、`cursor: pointer`、可见键盘焦点环与 `prefers-reduced-motion`，且零 `backdrop-filter`？
- [ ] 原型内联 `<script>` 已通过 `node` 语法检查？
