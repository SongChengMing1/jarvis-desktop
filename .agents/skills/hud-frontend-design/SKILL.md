---
name: hud-frontend-design
description: >-
  Use when designing or redesigning JARVIS HUD dialogs, panels, layouts, or
  standalone interactive HTML visual prototypes under prototypes/. Enforces
  minimalist ice-blue HUD aesthetics, zero visual clutter, clear tab separation,
  and prototype-first validation before touching production frontend code.
---

# JARVIS HUD 前端设计与原型工作流

用于新增复杂弹窗/功能模块、重构既有 HUD 界面或产出 `prototypes/*.html` 可交互视觉原型。

## 1. 工作流程（原型先行）

1. **先做独立原型，不动生产代码**：复杂新模块或视觉重构先在 `prototypes/<module>.html` 交付单文件、零外部依赖、浏览器直接打开即可点按体验的高保真 HTML 原型；顶部可放临时状态切换条供评审（明确标示不进入正式 HUD）。
2. **多轮精简收敛**：与用户逐项收紧视觉噪音，确认定稿后再同步落入 `--package-manager/` 正式代码。
3. **零回归落地**：保持冰蓝 HUD 视觉 Token、零 `backdrop-filter`、兼容 `--hud-dialog-scale`，且重型模块使用动态懒加载不膨胀首屏。

## 2. 核心设计方法论

### 简洁与直观（Zero Clutter）
- **零灰色说明小字**：不写解释性段落、副标题说明书或底部常驻 `TIP` / `TELEMETRY` 提示条；控件含义靠清晰位置、精准图标和自然标签直接表达。
- **零内部技术术语**：面向用户的界面绝不堆砌协议名、权限 Scope、加密算法、密钥存储方式、熵值比特数或内部存储路径（如 `drive.file`、`DPAPI`、`Argon2id`、`AES-256-GCM`、`108 bits`）。
- **色彩与形态直接表达状态**：优先用整体边框颜色、微光与徽标色调传达连接/锁定/选中状态，不叠放多余的「已连接」「就绪」「模板录入」等冗余文字小块。

### 清晰的模块与状态分离
- **配置与业务彻底隔离**：账号连接、凭据配置等低频操作独立成专属页签（如 `01 云端连接`），绝不在文件、笔记、密码本等高频业务页顶部叠放连接卡片或状态条；未连接时业务页仅放极简居中引导 + 跳转按钮。
- **互斥状态严格隔离**：锁定态/门禁态与主界面互斥显示（例如密码本未解锁时仅在中心显示解锁小窗）；样式表必须包含 `[hidden] { display: none !important; }`，防止 `display: flex / grid` 覆盖 HTML `hidden` 属性导致双层叠影。

### Quiet Chrome 与控件统一（对齐 JARVIS v2）
- **去盒中盒**：摒弃层层嵌套的厚边框，列表与分栏采用极淡分割线与充分留白；次级行操作（下载、重命名、回收站、外链提示）默认静默、悬停浮现。
- **同组按钮形态统一**：同一工具栏内的并列动作保持统一尺寸与视觉语言（如全部采用冰蓝线性 SVG 图标按钮 + `title`/`aria-label`，禁止文字按钮、图标按钮与 Emoji 混排）。
- **视觉语言一致**：沿用冰蓝切角主窗、顶部居中扫描高光线、左上角 L 型准星、左侧编号导航栏（激活左亮条）与分段刀片（`.seg-blade`）。

## 3. 交付前自检清单

- [ ] 全界面已扫除所有解释性灰字与常驻提示栏？
- [ ] 已移除所有内部工程/加密/协议类技术小块与底角水印？
- [ ] 是否存在边框颜色已表达状态却又叠放文字状态标签的情况？
- [ ] 连接/配置页与业务页是否完全分开、互不挤压主内容区？
- [ ] 样式是否包含 `[hidden] { display: none !important; }` 且所有互斥状态切换无叠层？
- [ ] 同组工具按钮是否全部统一为一致的 SVG 图标或统一按钮样式？
- [ ] 原型内联 `<script>` 已通过 `node` 语法校验，且 CSS 零 `backdrop-filter`？
