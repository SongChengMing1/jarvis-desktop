# 00 视觉原型

**状态** 已完成。2026-12-11 整理。

## 目标

确定科幻桌面的视觉方向，用浏览器原型验证时钟、系统仪表、快捷格子、AI 核心、项目轨道、终端、信息流和命令栏能否组成一套可读、可操作的 HUD。

## 产出与验证

- 选择 [JARVIS 冰蓝原型](../../../prototypes/jarvis.html) 作为首版视觉方向。[共享规格](../../../prototypes/SPEC.md) 保留了各模块的设计和模拟交互要求。
- HUD 已迁入 [Tauri 应用前端](../../../--package-manager/src/main.ts)。仪表读数、应用启动反馈、终端输出和 AI 命令结果仍使用模拟数据。
- 2026-12-11，在 WSL 里发现共享的 `node_modules` 只有 Windows 版 Rolldown 原生依赖。用相同锁文件在临时目录独立安装 Linux 依赖后，TypeScript 检查和 `npm run build` 均通过。
- 2026-12-11，早期初始化已完成 Tauri 2 系统托盘接入并成功编译 Windows Release 可执行文件。当前应用配置关闭了安装包生成，桌面行为留到下一阶段实测。 [打包配置](../../../--package-manager/src-tauri/tauri.conf.json)
