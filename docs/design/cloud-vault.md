# CLOUD VAULT · 云匣

2026-12-20 · 产品与技术设计规格 · [开发路线图](../development/README.md) · [阶段 12 云匣](../development/stages/12-cloud-vault.md)

## 一、已确认的产品决定

- **模块命名**：**云匣**（英文呼号：`CLOUD VAULT`），延续 `HORIZON · 认知视界`、`CHRONO · 时间同步`、`CONTROL DECK · 设置中心` 的中英双标体系。
- **云端后端**：Google Drive REST API v3，权限采用路线 B——最小化非敏感作用域 `https://www.googleapis.com/auth/drive.file` 与 `https://www.googleapis.com/auth/userinfo.email`。
- **双轨 OAuth 配置**：
  - **默认一键登录**：通过构建环境变量（`JARVIS_GOOGLE_OAUTH_CLIENT_ID` / `JARVIS_GOOGLE_OAUTH_CLIENT_SECRET`）注入内置桌面端 OAuth 凭据，绝不硬编码进源码仓库；普通用户点击「连接 Google Drive」即可通过浏览器完成授权。
  - **高级自定义凭据**：默认折叠在「高级：使用自定义 OAuth 凭据」中，支持导入 Google Cloud 下载的桌面端 `credentials.json`、粘贴 JSON 或手填 Client ID / Secret，方便开发者自编译或进阶用户独立配额使用。
- **桌面入口**：底部全息指令舱 `#cmd` 内新增图标按钮 `#openCloudVault`（带连接/解锁状态点），点击后按需懒加载打开独立 `<dialog class="hudDialog">` 工作台。
- **零常驻性能红线**：遵循阶段 11 性能预算。前端采用动态 `import('./cloudVault')` 懒加载，不增大首屏包体积；桌面常驻时不轮询 Google Drive、不增加背景 CPU/GPU/动画开销；弹窗内禁止 `backdrop-filter` 并兼容 `--hud-dialog-scale` 多分辨率缩放。
- **四大独立页签与极简界面**（经 [cloud-vault.html](../../prototypes/cloud-vault.html) 原型确认）：
  - `01 云端连接`：独立管理 Google Drive 账号连接（用边框颜色直接表达已连接/未连接）、云端空间快捷入口与 OAuth 凭据导入/手填；不侵入其他业务页签。
  - `02 云端文件`（Files）：专属空间多级目录导航、上传（文件选择/拖放/进度）、下载、新建文件夹、重命名、移入回收站、筛选排序；**点击文件直接在默认浏览器打开 Google Drive 预览**。
  - `03 笔记本`（Notes）：云端 `Notes/` 目录管理 + **支持上传本地 `.md` 文档**（新建笔记 / 上传 `.md` / 新建目录统一为线性 SVG 图标按钮）+ Markdown 编辑/实时预览（复用 `markdown.ts` / `math.ts`，支持 KaTeX 公式、代码高亮与表格）+ 本地离线缓存与草稿同步。
  - `04 密码本`（Cipher Vault）：单文件端到端加密库（`Vault/vault.jcv`）、纯主密码解锁（**解锁后本次运行持续保持打开，仅在关机重启/重开应用或手动点锁图标后重新输入主密码**；未解锁时仅在中心展示解锁小窗）、4 类全息场景卡片（网站/应用、API Key/Token、服务器/SSH/DB、私密备忘）、按住窥视（Hold-to-Reveal）、字符分色分组显示、模板极速录入与内置密码生成器。
  - 全界面零灰色说明小字、零底部 `TIP`/`TELEMETRY` 提示栏、零技术术语标签（`drive.file`/`DPAPI`/`Argon2id` 等不暴露于用户界面）。

### 明确不做的范围（防需求漂移）

为保持密码本安全边界清晰、交互聚焦且避免冗余复杂度，首版**明确不包含**：
- 剪贴板自动清理 / 自毁倒计时；
- 2FA 动态验证码（TOTP）；
- Windows Hello 生物识别快速解锁；
- 弱密码、重复密码、API Key 过期检测与告警；
- 全盘 Google Drive 历史文件遍历（严守 `drive.file` 隔离边界）。

---

## 二、Google Drive 架构与目录隔离

### 1. OAuth 2.0 + PKCE + DPAPI + WinHTTP

1. **授权流程**：桌面端标准 **OAuth 2.0 Authorization Code + PKCE (S256)** + 临时本地环回 `http://127.0.0.1:<随机端口>/oauth/callback`。回调完成后立即关闭监听端口，并返回冰蓝 HUD 风格的简洁提示页引导用户切回 JARVIS。
2. **安全存储**：OAuth Client 自定义凭据、Access Token、Refresh Token、账号信息与工作空间文件夹 IDs 整包经 **Windows DPAPI**（`CryptProtectData` + `CRYPTPROTECT_UI_FORBIDDEN`）加密存储于 `app_config_dir()/cloud-auth.dat`；写入采用临时文件替换避免损坏。前端仅接收脱敏状态 `CloudStatus`，绝不接触任何 Token 或 `client_secret`。
3. **网络层**：基于 Windows 原生 **WinHTTP**（`WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY`），自动继承系统代理；严格限制请求域名仅允许 `oauth2.googleapis.com` 与 `www.googleapis.com`，强制 HTTPS 且禁用自动重定向（`WINHTTP_OPTION_REDIRECT_POLICY_NEVER`）。
4. **浏览器预览模式**：在非 Tauri 环境下提供完整模拟实现（`localStorage` 持久化模拟状态），支持连接/取消/断开、自定义凭据校验保存与专属目录初始化展示。

### 2. 云盘专属目录结构

首次连接后自动在 Google Drive 根目录查找或创建以下结构：

```text
JARVIS_CloudVault/
├── Files/          # 普通云文件与子目录（12.2）
├── Notes/          # 标准 .md 笔记与分类目录（12.3）
└── Vault/
    └── vault.jcv   # 单文件端到端加密密码库（12.4）
```

> **关于 `drive.file` 权限边界**：用户在网页或手机端 Google Drive 中可以直接查看或编辑由云匣创建的 `Files/` 和 `Notes/` 文件；但**在网页端手动拖入该目录的新文件**，受 `drive.file` 授权隔离限制，云匣不会读取或修改。这同时确保应用零越权、绝不误动云盘中的其他个人资料。

---

## 三、子模块规格

### 01 云端文件（Files，里程碑 12.2）
- 面包屑导航、新建文件夹、文件上传（系统选择器 + 拖拽 + 大文件 Resumable Upload 进度与取消）、下载、重命名、移入回收站。
- 瞬时名称筛选、按名称/大小/时间排序与文件类型徽章。

### 02 笔记本（Notes，里程碑 12.3 + Obsidian 轻量化与 AI 协同升级）
- **Obsidian 化工作区**：左侧可折叠三视图栏（`目录树` / `全文搜索` / `标签聚合`），支持目录真实折叠、行内重命名（同步更新 `[[双链]]`）、跨目录移动、离线建目录与拖拽导入 `.md`；顶部多标签页与历史前进/后退（`Alt+←/→`）；支持一键收起外层导航进入专注宽屏；画布内 Inline Title 与交互式 YAML Frontmatter 标签条。
- **路线 A 增强编辑器 & 笔记专用渲染层**：默认单栏「阅读 / 编辑」一键切换（`Ctrl+E`）并保留同步滚动分栏；支持 `Tab/Shift+Tab` 缩进、列表/待办/引用回车续行、`Ctrl+B/I/K` 与 `[[` / `#` 行内知识补全；独立 `noteMarkdown.ts` 支持可点击回写的 `- [ ]`/`- [x]` 待办、Obsidian Callout（`> [!NOTE|TIP|WARNING|IMPORTANT]`）、`[[双链]]` 跳转/缺省新建、KaTeX 公式、代码高亮与安全外链打开。
- **轻量知识网络 & AI 协同助手**：右侧按需三合一抽屉（`大纲` / `反向链接与出链` / `AI 助手`，默认收起）；`cloudNotesIndex.ts` 维护纯本地内存知识索引；AI 助手直接复用应用已配置的模型列表，经独立流式取消通道（`cloud_notes_ai_stream` / `cloud_notes_ai_stop`）携带现有标签词表、笔记目录与可选关联笔记正文，提供「整理并关联」「润色选区/全文」「续写起草」「总结要点」与自定义指令；所有变更先流式预览并提供行级差异对比、逐项标签勾选、显式应用与一键撤回，绝不静默覆盖原文。
- **离线缓存与冲突对比**：离线缓存持久化至 `app_data_dir/cloud-notes-cache/`，编辑防抖落盘；支持一键批量同步待上传笔记与本地/云端双栏差异对比视图。明确不做 Quick Switcher 与每日速记。

### 03 密码本（Cipher Vault，里程碑 12.4）
- **单文件加密容器（`Vault/vault.jcv`）**：
  - 文件头仅存版本标识、`Argon2id` 参数与随机 32B Salt、`AES-256-GCM` 12B 随机 Nonce，并将整个文件头绑定为 GCM AAD 防篡改；
  - 载荷内为全部条目 JSON（可选随机长度填充隐藏条目体积），云端不可见条目总数、名称与分类。
- **纯主密码与进程级解锁**：
  - 主密码与派生密钥仅存 Rust 后端内存；
  - 仅在关机重启或退出重开应用后要求重新输入主密码；日常关闭弹窗、切换窗口或空闲期间持续保持解锁不打断使用，右上角保留手动锁定小图标，断开 Google Drive 账号时同步清理内存密钥。
- **防冲突与快照**：上传前比对修订版本；本地写入前保留最近 5 份密文快照；支持修改主密码（全量重加密）及导出/导入 `.jcv` 加密备份。
- **全息密钥卡片体验**：
  - 4 类场景模板：网站/应用、API Key/Token、服务器/SSH/DB（一键拼装连接命令）、私密备忘/自定义键值对；
  - 列表态默认脱敏（如 `s***@gmail.com`）；详情态默认全息遮罩，支持**按住窥视（Hold-to-Reveal）**与**分色分组等宽读码**（字母冰蓝 / 数字琥珀金 / 符号亮紫，每 4 位增加视觉间隔，复制仍为无空格原文）；
  - 模板极速录入（仅展开核心字段）+ 原地展开密码生成器（随机/词组、避开 `0O1lI` 易混字符、熵值条与分色预览）。

---

## 四、附：3 分钟创建 Google Cloud 桌面端 OAuth 凭据指引

无论你是作为作者配置内置默认凭据，还是进阶用户使用「高级自定义凭据」，步骤完全一致：

1. **创建项目并启用 API**
   - 打开 [Google Cloud Console](https://console.cloud.google.com/)，新建项目（如 `JARVIS CloudVault`）。
   - 进入 **API 和服务 → 库**，搜索 **Google Drive API** 并点击 **启用**（免费，无需绑定结算账号）。
2. **配置 OAuth 同意屏幕（Consent Screen）**
   - 进入 **Google Auth Platform / OAuth 同意屏幕**，选择用户类型 **外部（External）**，填写应用名称（如 `JARVIS 云匣`）与支持邮箱。
   - 在 **数据访问 / 范围（Scopes）** 中仅勾选：
     - `.../auth/drive.file`
     - `.../auth/userinfo.email`
   - 若仅自己测试，可将自己邮箱加入测试用户（注：测试态 Refresh Token 7 天过期）；若希望长期有效不限用户，直接将发布状态切换为 **正式版（In Production）**——上述两个作用域均为非敏感权限，无需繁琐安全审计。
3. **创建桌面端 OAuth 客户端并下载凭据**
   - 进入 **凭据 → 创建凭据 → OAuth 客户端 ID**，应用类型选择 **桌面应用（Desktop app）**。
   - 创建后点击 **下载 JSON**（即 `credentials.json`）。
4. **接入云匣（二选一）**
   - **构建内置默认凭据（作者/发布包）**：在构建环境中设置以下环境变量（切勿提交至 Git）：
     - `JARVIS_GOOGLE_OAUTH_CLIENT_ID`
     - `JARVIS_GOOGLE_OAUTH_CLIENT_SECRET`
   - **运行时自定义导入（用户/开发调试）**：打开云匣 → 展开「高级：使用自定义 OAuth 凭据」→ 选择或粘贴 `credentials.json` 内容（或手填 Client ID / Secret）并保存。
