# 12 云匣（Google Drive 云文件、笔记本与加密密码本）

**状态** 2026-12-20，已完成。12.1–12.4 全部功能与极简 UI 重构均已通过用户 Windows 实机验收。

[开发路线图](../README.md) · [设计规格](../../design/cloud-vault.md) · [上一阶段 11 常驻性能优化](11-performance.md)

## 目标与已确认决定

在底部指令舱 `#cmd` 新增 **云匣（`CLOUD VAULT`）** 入口，按需懒加载打开全息工作台，接入 Google Drive 专属空间，提供普通云文件、离线缓存 Markdown 笔记本与单文件端到端加密密码本三大子模块，且桌面常态零额外开销。

关键决定（2026-12-20 用户确认）：
1. **命名**：`云匣` / `CLOUD VAULT`。
2. **权限路线 B**：仅请求 `drive.file` 与 `userinfo.email`；默认支持构建时环境变量注入的内置桌面 OAuth Client（一键登录），并保留折叠的「高级：使用自定义 OAuth 凭据」（支持导入 `credentials.json` 或手填 Client ID / Secret）。
3. **云盘结构**：自动初始化 `JARVIS_CloudVault/{Files,Notes,Vault}`。
4. **笔记本深度**：云端目录管理 + Markdown 编辑/实时预览（复用 `markdown.ts` / `math.ts`，含公式与代码）+ 离线缓存与草稿同步。
5. **密码本精简边界**：单文件端到端加密库（`Vault/vault.jcv`）、纯主密码解锁、全息场景卡片 + 按住窥视 + 分色分组显示 + 模板录入 + 内置密码生成器；**明确不做**剪贴板自毁、2FA (TOTP)、Windows Hello 解锁、弱/重复/过期密码告警。
6. **入口与性能**：底部 `#cmd` 图标按钮 `#openCloudVault` → 动态懒加载 `<dialog class="hudDialog">`，无常驻轮询、无 `backdrop-filter`，遵守阶段 11 性能红线。

## 子里程碑规划

| 子阶段 | 范围 | 状态 |
| --- | --- | --- |
| **12.1 底座与连接** | 底部入口、懒加载工作台框架、Google OAuth 2.0（PKCE + `drive.file`）双轨配置、DPAPI 凭据存储、WinHTTP 请求封装、`JARVIS_CloudVault/{Files,Notes,Vault}` 目录初始化、浏览器预览模拟 | 已验收 |
| **12.2 云端文件（Files）** | 目录面包屑、上传（选择/拖放/进度/Resumable）、点击直开 Google Drive 浏览器预览、下载、新建文件夹、重命名、回收站、筛选 | 已验收 |
| **12.3 笔记本（Notes）** | `Notes/` 目录树、SVG 统一工具栏（新建笔记 / 上传 `.md` / 新建目录）、Markdown 编辑/分栏/阅读（含 KaTeX 公式与代码）、本地离线缓存与冲突处理 | 已验收 |
| **12.4 密码本（Cipher Vault）** | Rust `Argon2id + AES-256-GCM` 单文件加密容器、仅重启后重输主密码、左侧常驻双图标（存入/手动锁）、4 类全息卡片、按住窥视 + 分色分组、模板录入与密码生成器、保存/删除旋转加载反馈、密文快照与主密码修改 | 已验收 |

## 12.1 实际产出与验证

### 实际产出
- **文档与路线图**：
  - [docs/development/README.md](../README.md)：在阶段 11 与原阶段 12 之间插入 **12 云匣**，原阶段 12/13 顺延为 13/14。
  - [docs/design/cloud-vault.md](../../design/cloud-vault.md)：产品与技术设计规格（含 3 分钟 Google Cloud 桌面 OAuth 凭据创建指引）。
- **Rust 原生连接底座（零新增依赖）**：
  - [src-tauri/src/cloud.rs](../../../--package-manager/src-tauri/src/cloud.rs)：前后端共享脱敏状态结构、纯 Rust `SHA-256` / `base64url` / PKCE S256、`credentials.json` 解析与校验、OAuth 回调解析、Drive 查询转义及冰蓝 HUD 回调提示页。
  - [src-tauri/src/cloud/native.rs](../../../--package-manager/src-tauri/src/cloud/native.rs)：`CloudState`、构建环境变量内置凭据注入（`JARVIS_GOOGLE_OAUTH_CLIENT_ID` / `JARVIS_GOOGLE_OAUTH_CLIENT_SECRET`）、DPAPI 加密落盘（`cloud-auth.dat` 原子替换）、严格限定域名的 WinHTTP 请求助手（自动继承系统代理、禁用重定向）、`127.0.0.1` 临时环回监听与可取消 OAuth 授权流程、`JARVIS_CloudVault/{Files,Notes,Vault}` 目录查找/创建，并导出 `cloud_get_status` / `cloud_save_custom_oauth` / `cloud_clear_custom_oauth` / `cloud_connect_google_drive` / `cloud_cancel_oauth` / `cloud_disconnect_google_drive` / `cloud_ensure_workspace`。
  - [src-tauri/src/lib.rs](../../../--package-manager/src-tauri/src/lib.rs)：注册 `mod cloud;`、`CloudState` 与 7 个云匣原生命令。
- **前端入口、懒加载工作台与浏览器模拟**：
  - [index.html](../../../--package-manager/index.html)：在 `#cmd` 新增 `#openCloudVault` 图标按钮及状态点 `#cloudVaultDot`，新增 `<dialog class="hudDialog" id="cloudVaultDialog">`（左侧三子模块导航、一键连接卡片、折叠高级自定义 OAuth 凭据表单、等待授权/已连接状态条与底部 `#cloudInspector` 动态说明条）。
  - [src/cloudVaultState.ts](../../../--package-manager/src/cloudVaultState.ts)：状态归一化、`credentials.json` 校验、Dock 状态格式化及 `localStorage` 浏览器预览模拟（`jarvis.cloudVault.preview.v1`）。
  - [src/cloudVault.ts](../../../--package-manager/src/cloudVault.ts)：按需动态加载的工作台控制器，预留 `onVisibilityChange` 生命周期钩子（供 12.4 密码本 `paused` 自动锁屏使用）。
  - [src/main.ts](../../../--package-manager/src/main.ts)：仅通过动态 `import('./cloudVault')` 挂载，无顶层静态导入，不增加首屏体积。
  - [src/styles.css](../../../--package-manager/src/styles.css)：冰蓝 HUD 工作台样式（兼容 `--hud-dialog-scale`，零 `backdrop-filter`），并将 `#dockModelPop` 右偏移由 `118px` 调整为 `162px`。
  - [tests/cloudVault.test.mjs](../../../--package-manager/tests/cloudVault.test.mjs)：覆盖状态归一化、凭据解析、浏览器模拟生命周期以及懒加载/缩放/零 `backdrop-filter` 回归断言。

### 本地验证结果（2026-12-20，WSL Linux）
- **类型检查**：`./node_modules/.bin/tsc --noEmit` 零错误。
- **前端测试**：`node --test tests/*.test.mjs` **82/82 通过**（含新增 `cloudVault.test.mjs` 4 项）。
- **Rust 检查与测试**：`cargo fmt --check` 通过；`cargo check --locked --offline` 通过（Linux 目标仅既有 `dom_query` unused_dependencies 警告）；`cargo test --lib --locked --offline` **44/44 通过**（含新增 `cloud::tests` 7 项）。Linux 下测试构建另出现 5 个仅在 Windows `cloud/native.rs` 调用项的 `dead_code` 提示，不影响功能。
- **锁文件**：`Cargo.lock` 与 `package-lock.json` 均未改动。

### 12.2–12.4 实际产出
- **Rust 跨平台核心与加密依赖**：
  - [Cargo.toml](../../../--package-manager/src-tauri/Cargo.toml) / `Cargo.lock`：新增 `argon2 = "0.5"`、`aes-gcm = "0.10"`、`zeroize = "1"`。
  - [src-tauri/src/cloud/vault_crypto.rs](../../../--package-manager/src-tauri/src/cloud/vault_crypto.rs)：`VaultEnvelope` 单文件容器（Argon2id `m=65536,t=3,p=1` + 随机 32B Salt + AES-256-GCM 12B 随机 Nonce + Header AAD 防篡改 + 随机填充）、`MasterKey` / `VaultSession` 内存自动清零（`ZeroizeOnDrop`）、脱敏列表摘要 `VaultEntrySummary`、主密码重加密、条目合并以及最多 5 份本地密文快照裁剪。
  - [src-tauri/src/cloud/notes_cache.rs](../../../--package-manager/src-tauri/src/cloud/notes_cache.rs)：`app_data_dir/cloud-vault/notes-cache/` 本地索引与 `.md` 内容缓存、路径防穿越校验、离线草稿保存与远端冲突状态机（`synced` / `dirty` / `offline_draft` / `conflict`）。
- **Windows 原生 Drive 与三大子模块命令**：
  - [src-tauri/src/cloud/native.rs](../../../--package-manager/src-tauri/src/cloud/native.rs)：升级 `google_http_exchange`（支持 `GET`/`POST`/`PATCH`/`PUT`/`DELETE`、额外请求头、`Location` 提取、`308` 断点续传与流式文件下载）、封装原生 `IFileOpenDialog` / `IFileSaveDialog` 文件选择器、扩展 `CloudState`（传输取消、密码本内存会话与空闲超时）。
  - [src-tauri/src/cloud/drive_ops.rs](../../../--package-manager/src-tauri/src/cloud/drive_ops.rs)：实现云端文件（multipart + >4 MB 分 2 MB Resumable Upload、拖放上传限 32 MB、下载进度与「打开所在目录」、目录/重命名/回收站）、笔记本（树同步、离线读取、防覆盖冲突策略）与密码本（初始化/解锁/锁定/脱敏列表/按需单条/增删改/冲突合并/修改主密码/空闲超时/导入导出 `.jcv`），并全部注册到 [src-tauri/src/lib.rs](../../../--package-manager/src-tauri/src/lib.rs)。
- **前端三大子模块（统一挂在 `import('./cloudVault')` 懒加载图谱下）**：
  - [src/cloudFiles.ts](../../../--package-manager/src/cloudFiles.ts)：面包屑、筛选排序、新建目录、内联重命名、回收站、文件选择/拖放上传与传输进度取消条，含 `localStorage` 预览模拟。
  - [src/cloudNotes.ts](../../../--package-manager/src/cloudNotes.ts)：目录树、编辑/分栏/阅读切换、复用 `markdown.ts` + 懒加载 `katex.min.css`、600ms 防抖本地自动保存、`Ctrl+S` 同步与冲突处理条，含示例笔记预览模拟。
  - [src/cloudSecretsState.ts](../../../--package-manager/src/cloudSecretsState.ts) & [src/cloudSecrets.ts](../../../--package-manager/src/cloudSecrets.ts)：气闸锁屏、4 类场景卡片（网站/API/服务器/备忘）、列表脱敏、详情按住窥视（Hold-to-Reveal）+ 临时保持、字母冰蓝 / 数字琥珀金 / 符号亮紫分色与每 4 位视觉分组（复制为无空格原文）、SSH 连接串一键复制、模板录入、智能粘贴识别、原地展开密码生成器（随机/词组、避开 `0O1lI`、熵值能量条）、空闲超时与 `Ctrl+L` / 关窗 / `paused` 自动锁屏。
  - [src/cloudVault.ts](../../../--package-manager/src/cloudVault.ts)、[src/main.ts](../../../--package-manager/src/main.ts)、[src/styles.css](../../../--package-manager/src/styles.css)：装配三子模块、更新底部 `#cloudVaultDot` 三态指示（灰=未连接 / 冰蓝=已连接 / 琥珀金=密码本解锁中），保持零 `backdrop-filter` 与无首屏静态导入。
  - [tests/cloudModules.test.mjs](../../../--package-manager/tests/cloudModules.test.mjs)：覆盖脱敏、分色分组、SSH 拼装、生成器、智能粘贴、预览密码本状态机以及已砍功能排除与懒加载/零 `backdrop-filter` 回归守卫。

### 本地全量验证结果（2026-12-20，WSL Linux）
- **TypeScript 类型检查**：`./node_modules/.bin/tsc --noEmit` 零错误。
- **前端单元测试**：`node --test tests/*.test.mjs` **89/89 通过**（含 `cloudVault.test.mjs` 4 项与 `cloudModules.test.mjs` 7 项）。
- **Rust 检查与单元测试**：`cargo fmt --check` 通过；`cargo check --locked --offline` 通过；`cargo test --lib --locked --offline` **52/52 通过**（含 `cloud::tests` 7 项、`cloud::notes_cache::tests` 2 项、`cloud::vault_crypto::tests` 6 项）。Linux 目标仅提示既有 `dom_query` 与仅 Windows 分支调用的 `dead_code` / `unused_dependencies` 警告。
- **锁文件**：`Cargo.lock` 按预期新增 `argon2`/`aes-gcm`/`zeroize` 依赖树；`package-lock.json` 未改动。

### 2026-12-20 前端极简重构与交互补强（按原型 [cloud-vault.html](../../../prototypes/cloud-vault.html) 落地）
- **4 页签彻底独立与极简视觉**：重构 [index.html](../../../--package-manager/index.html)、[styles.css](../../../--package-manager/src/styles.css) 与 [cloudVault.ts](../../../--package-manager/src/cloudVault.ts)，左侧栏拆分为 `01 云端连接 / 02 云端文件 / 03 笔记本 / 04 密码本`；全局加入 `[hidden] { display: none !important; }` 确保互斥状态零叠影；彻底清除灰色说明小字、底部 `TIP`/`TELEMETRY` 提示栏及所有技术术语小块，改用边框整体色彩区分连接态。
- **云端文件点击直开 Google Drive**：[drive_ops.rs](../../../--package-manager/src-tauri/src/cloud/drive_ops.rs) 返回 `webViewLink`（附 `https://drive.google.com/file/d/{id}/view` 兜底），[cloudFiles.ts](../../../--package-manager/src/cloudFiles.ts) 点击文件调用 `tauri-plugin-opener` 在默认浏览器直接打开 Drive 预览，列表改为 Quiet Chrome 悬停显操作。
- **笔记本支持上传 `.md` 文档与图标统一**：[native.rs](../../../--package-manager/src-tauri/src/cloud/native.rs) 与 [drive_ops.rs](../../../--package-manager/src-tauri/src/cloud/drive_ops.rs) 新增 `cloud_notes_upload_md_files`（原生筛选 `*.md;*.markdown` 并同步云端），[cloudNotes.ts](../../../--package-manager/src/cloudNotes.ts) 将新建笔记 / 上传 `.md` / 新建目录统一为 3 枚等宽冰蓝 SVG 线性图标按钮。
- **密码本改为仅重启后重新输入主密码**：[cloudSecrets.ts](../../../--package-manager/src/cloudSecrets.ts) 与 [cloudVault.ts](../../../--package-manager/src/cloudVault.ts) 移除空闲自动锁、关窗自动锁与 `paused` 自动锁；未解锁时仅在中心展示极简解锁小窗，解锁后本次运行持续有效（仅保留右上角手动锁定图标 `🔒` 与断开账号清零）。

- **密码本顶栏图标与加载反馈**：[cloudSecrets.ts](../../../--package-manager/src/cloudSecrets.ts) & [styles.css](../../../--package-manager/src/styles.css) 将「存入新密钥」与「手动锁定」统一为左侧搜索栏旁的等宽 SVG 线性图标按钮（空库也常驻可见），并在解锁/保存/删除/改密期间显示冰蓝旋转加载圈（`.cvSpinner`）并防重复提交。

### Windows 实机一站式验收结果（2026-12-20，用户实测通过）
- [x] **01 云端连接**：Google Cloud 桌面凭据导入与 OAuth 浏览器授权、系统代理穿透、`JARVIS_CloudVault/{Files,Notes,Vault}` 自动创建、DPAPI 持久化与边框色状态提示均已通过实测。
- [x] **02 云端文件**：上传、下载、目录管理、重命名、回收站与点击文件直开 Google Drive 浏览器预览均已通过实测。
- [x] **03 笔记本**：3 枚 SVG 图标按钮（新建笔记 / 上传本地 `.md` 文档 / 新建目录）、Markdown/公式/代码分栏实时预览与离线草稿同步均已通过实测。
- [x] **04 密码本**：单文件端到端加密建库、居中解锁小窗、左侧常驻存入/手动锁图标、4 类全息卡片、按住窥视与分色读码、密码生成器、保存/删除旋转加载反馈及仅重启后重新验证均已通过实测。
- **带入阶段 13（Beta 安装包与跨机测试）**：随 Beta 安装包构建一并核对生产构建分包体积及跨机升级/干净安装表现。

### 2026-12-20 笔记本模块 Obsidian 轻量化与 AI 协同升级（按原型 [cloud-notes.html](../../../prototypes/cloud-notes.html) 落地）
- **交互原型先行**：新增 [prototypes/cloud-notes.html](../../../prototypes/cloud-notes.html) 并收录至 [prototypes/index.html](../../../prototypes/index.html)，验证冰蓝 + 暖象牙双主题、零灰字与零 `backdrop-filter`。明确不做 Quick Switcher 与每日速记，编辑器定为路线 A（轻量增强 Markdown 引擎）。
- **知识网络与笔记专用渲染层**：
  - [src/cloudNotesIndex.ts](../../../--package-manager/src/cloudNotesIndex.ts)：纯前端增量索引，支持 YAML Frontmatter 解析与标签回写、正文 `#tag` / `[[双链]]`（含 `#章节` 与 `|别名`）/ H1–H6 大纲提取、重命名自动重写 `[[双链]]`、全文检索及低 Token 的 `VaultAiContext`（Top 50 已有标签词表 + Top 60 笔记目录 + 可选关联笔记正文）。
  - [src/noteMarkdown.ts](../../../--package-manager/src/noteMarkdown.ts)：独立笔记渲染器（按需懒加载，不改动聊天 `markdown.ts`），支持可勾选回写待办 `- [ ]`/`- [x]`、Obsidian Callout（`> [!NOTE|TIP|WARNING|IMPORTANT]`）、`[[双链]]` 跳转/缺省新建、KaTeX 公式、代码高亮及 Tauri Opener 安全外链。
- **工作区升级与 AI 笔记助手**：
  - [src/cloudNotesAi.ts](../../../--package-manager/src/cloudNotesAi.ts)：复用应用已配置 AI 模型（`main.ts` → `cloudVault.ts` → `cloudNotes.ts` 透传 `getModels`），提供「整理并关联」「润色选区/全文」「续写起草」「总结要点」及自定义指令；流式输出 + 逐项标签勾选（区分复用/新建）+ LCS 行级差异对比 + 显式应用与一键撤回，严禁静默覆盖原文。
  - [src/cloudNotes.ts](../../../--package-manager/src/cloudNotes.ts) & [src/styles.css](../../../--package-manager/src/styles.css)：可折叠三视图左栏（目录树/全文搜索/标签）、多标签页与历史前进后退、专注宽屏切换、Inline Title + Frontmatter 属性条、路线 A 增强编辑（`Tab` 缩进、智能回车、`Ctrl+B/I/K/E/S`、`[[` 与 `#` 行内补全、分栏同步滚动）、本地/云端冲突双栏对比、右侧三合一抽屉（大纲/反链/AI 助手），全面适配冰蓝 HUD 与暖象牙双主题。
- **Rust 原生后端增量**：
  - [src-tauri/src/ai/native.rs](../../../--package-manager/src-tauri/src/ai/native.rs) & [src-tauri/src/lib.rs](../../../--package-manager/src-tauri/src/lib.rs)：新增独立取消通道 `cloud_notes_ai_stream` / `cloud_notes_ai_stop`（不干扰主 HUD 对话流）。
  - [src-tauri/src/cloud/notes_cache.rs](../../../--package-manager/src-tauri/src/cloud/notes_cache.rs) & [src-tauri/src/cloud/drive_ops.rs](../../../--package-manager/src-tauri/src/cloud/drive_ops.rs)：新增 `cloud_notes_move`（跨目录移动与防循环校验）、离线建目录与同步自动补建远端目录链、离线重命名降级落盘以及删目录时递归清理本地子缓存。
- **本地验证（2026-12-20，WSL Linux）**：
  - `./node_modules/.bin/tsc --noEmit` 零错误；
  - `node --test tests/*.test.mjs` **97/97 通过**（含新增 `tests/cloudNotes.test.mjs` 7 项）；
  - `cargo fmt --check` 通过、`cargo check --locked --offline` 通过、`cargo test --lib --locked --offline` **53/53 通过**（含新增 `notes_cache` 移动/防循环/子树清理单测）。
- **Windows 实机验收（2026-12-20，用户实测通过）**：已实测并修复三项实机体验细节——① 目录树拖拽移动改用 Pointer Events 绕开 Tauri 2 WebView2 原生 `IDropTarget` 拦截，支持拖入目录与拖回根目录；② 云匣弹窗扩大至 `1240×780` 并收紧三栏宽度与工具栏防溢出，三栏同开时 AI 图标不越界；③ 米白主题行操作图标改为陶土橙 `#C47239` 提升对比度。全部笔记本升级项（含知识网络、路线 A 编辑、AI 助手与指针拖拽）已通过实机测试。

