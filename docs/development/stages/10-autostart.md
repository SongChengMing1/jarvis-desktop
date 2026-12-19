# 10 开机自启动

**状态** 2026-12-19，已完成。用户确认 Windows 正式版安装包安装与开机自启动实机测试通过。

[开发路线图](../README.md) · [上一阶段 09 多分辨率与自适应布局](09-adaptive-resolution.md)

## 目标与已确认决定

在设置中心「桌面与性能」中提供 **Windows 登录自动启动** 即时生效开关。Windows 登录后按设置自动启动单个 HUD 实例，关闭开关后不再自动启动。

关键设计决策：
1. **注册表单一事实来源**：直接读写当前用户 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`（值名 `JARVIS Desktop`，无需管理员权限，适配 `currentUser` NSIS 安装模式），不在 `hud.json` 重复存储，避免任务管理器外部禁用导致状态漂移或「恢复默认」误改系统自启动。
2. **零新增依赖**：复用已有 `windows = "0.62"`，仅启用 `Win32_System_Registry` feature，不改动 `Cargo.lock`。
3. **任务管理器启动项联动**：同步读取并清理 `HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run` 同名二进制标记，准确识别被系统禁用的启动项；在 HUD 内重新开启开关时自动移除禁用标记。
4. **开发构建与路径漂移保护**：不静默覆盖指向其他已有可执行文件的注册表项；仅在 Release 构建启动时若原登记路径文件已不存在才自动修复。
5. **登录竞态与单实例**：启动命令附加 `--autostart` 参数；沿用 `Local\Scm.JarvisDesktop` 互斥锁确保单实例。若登录早期 Explorer 桌面图标列表尚未就绪，在 `RunEvent::Ready` 启动有界一次性重试线程（最多 10 秒，500ms 间隔，成功即停），并在 `--autostart` 启动后约 1.2 秒执行一次 `restore_hud_window` 重新贴合工作区与置底层级。
6. **卸载自动清理**：通过 NSIS `NSIS_HOOK_POSTUNINSTALL` 钩子仅在真正卸载（`$UpdateMode <> 1`）时清理 `Run` 与 `StartupApproved\Run` 下的 `JARVIS Desktop`，升级安装保留自启动设置。

## 实际产出

1. **Windows 注册表自启动模块**（[autostart.rs](../../../--package-manager/src-tauri/src/autostart.rs)、[Cargo.toml](../../../--package-manager/src-tauri/Cargo.toml)）：
   - 实现跨平台纯逻辑与单元测试：`is_autostart_launch`、`clean_windows_exe_path`、`format_autostart_command`、`extract_command_exe`、`paths_equal_windows`、`is_startup_approved_disabled`、`evaluate_status`。
   - 实现 Windows 原生 Tauri 命令：`get_autostart_status` 与 `set_autostart_enabled`（`spawn_blocking` 执行，RAII `RegKey` 自动释放句柄，UTF-16LE 含结尾 `\0` 写入 `REG_SZ`）。
   - 提供 `repair_stale_entry_if_needed()` 在 Release 启动时修复失效旧路径。
2. **启动竞态恢复与命令注册**（[desktop.rs](../../../--package-manager/src-tauri/src/desktop.rs)、[lib.rs](../../../--package-manager/src-tauri/src/lib.rs)）：
   - 暴露 `restore_hud_window`，升级 `DesktopIconsState` 记录 `desired_hidden` 并区分 `ExplorerNotReady` 与 `AlreadyHidden`。
   - 在 `lib.rs` 注册自启动命令、检测 `--autostart` 启动参数，并仅在需要时启动有界 `hud-startup-settle` 线程（无常驻轮询）。
3. **NSIS 卸载清理钩子**（[nsis-hooks.nsh](../../../--package-manager/src-tauri/windows/nsis-hooks.nsh)、[tauri.windows.conf.json](../../../--package-manager/src-tauri/tauri.windows.conf.json)）：
   - 在非升级卸载时删除 `HKCU\...\Run` 与 `StartupApproved\Run` 下的 `JARVIS Desktop`。
4. **前端自启动状态模块与设置中心集成**（[autostart.ts](../../../--package-manager/src/autostart.ts)、[index.html](../../../--package-manager/index.html)、[styles.css](../../../--package-manager/src/styles.css)、[main.ts](../../../--package-manager/src/main.ts)）：
   - 在「桌面与性能 → 智能节能与桌面集成」顶部新增通栏卡片 `#autostartCard`（零灰字，动态微标 `#autostartStateBadge` + Telemetry Inspector 说明）。
   - 打开设置中心时实时读取注册表真实状态（浏览器预览通过 `localStorage` 键 `hud.autostart.preview.v1` 模拟），切换时串行写入并在失败时自动回滚。
   - 新增 `.ctrl-card.full` 与 `.hud-toggle:disabled` 样式反馈。
5. **自动化测试**（[autostart.test.mjs](../../../--package-manager/tests/autostart.test.mjs)、[settings.test.mjs](../../../--package-manager/tests/settings.test.mjs)）：
   - 覆盖前端状态归一化、全部 7 种展示态（预览开/关、不可用、系统禁用、路径不匹配、正常开启、关闭）及本地存储异常回退。
   - 校验 `#desktopSettings` 包含自启动卡片且仍不含 `<p>`/`<small>` 灰字说明。

## 验证结果

- **WSL 本地（2026-12-19，Node.js v22.22.2）**：
  - 前端：`./node_modules/.bin/tsc --noEmit` 零错误；`node --test tests/*.test.mjs` **76/76 通过**（含新增 [autostart.test.mjs](../../../--package-manager/tests/autostart.test.mjs) 3 项及更新后的 [settings.test.mjs](../../../--package-manager/tests/settings.test.mjs)）。
  - Rust：`cargo fmt --check` 通过；`cargo check --locked --offline` 通过（Linux 目标仅既有 `dom_query` unused_dependencies 警告）；`cargo test --lib --locked --offline` **35/35 通过**（含新增 `autostart::tests` 5 项，零新增警告）。
  - 锁文件：`Cargo.lock` 与 `package-lock.json` 均未改动。
- **Windows 实机验收（2026-12-19）**：
  - 2026-12-19 15:07 在 Windows 成功编译并生成 NSIS 正式版安装包（`JARVIS Desktop_0.1.0_x64-setup.exe`），用户安装后实机测试开机自启动正常，未报告问题。
  - 任务管理器「启动应用」外部禁用/恢复联动、开发构建路径保护、覆盖升级与卸载注册表清理等边界项未单独报告逐项结果，带入阶段 12「Beta 安装包与跨机测试」专项复验。

## Windows 实机验收清单

- [x] **MSVC 编译与安装打包**：Windows 下成功编译并打包 `JARVIS Desktop_0.1.0_x64-setup.exe`（`Win32_System_Registry` API 与 `windows/nsis-hooks.nsh` 均无报错）。
- [x] **正式版安装与登录自启动**：安装 NSIS 正式包并测试开机自启动，用户确认正常无问题。
- [ ] **专项边界复验（带入阶段 12）**：任务管理器「启动应用」外部禁用/恢复联动、二次启动单实例拦截、开发构建不覆盖正式版路径、关闭后不再自启动以及升级保留 / 卸载彻底清理注册表。
