# 阶段 13 · 多主题架构与暖米白圆角主题（璇玑星晷）

- **状态**：已完成（2026-12-20 通过 Windows 实机验收）
- **日期**：2026-12-20

## 阶段目标

在不改变既有 9 大功能模块坐标、布局、快捷键与操作方式的前提下，建立可扩展的多主题前端与配置架构，并上线第二套正式主题：**暖米白 · iOS 圆角风格（璇玑星晷）**。

## 已确认设计决策（原型先行定稿）

通过独立可交互原型 [prototypes/theme-warm-ivory.html](../../../prototypes/theme-warm-ivory.html) 完成多轮视觉对比与收敛：

1. **主题色与点缀色**：暖米白基底（`#F2EBE0` / `#FCFBF7`）+ 暖陶土琥珀强调色（`#C47239` / `#A65B26`），零 `backdrop-filter`，采用 Apple 风格双层柔和暖灰投影与细描边。
2. **几何形态**：替换冰蓝主题的所有 `clip-path` 切角、顶部扫描线与 L 型准星，采用 iPhone/iOS 同心圆角层级（面板 `24px`、弹窗 `26px`、底部指令舱与按钮 `999px`、iOS 胶囊开关与分段控件）。
3. **WSL 终端与 Markdown 代码块**：采用「浅暖纸感」方案（`#F4EFE6` 内嵌圆角纸面 + 深暖墨字与暖色语法高亮），与整体界面和谐统一。
4. **中央核心意象**：选定诗意「**璇玑星晷**」——外环廿四节气点阵与宋体「春分 / 夏至 / 秋分 / 冬至」，内部三道三维倾角淡墨与陶土铜环缓慢岁差旋转、星络微连、中心朱轮微息；静态外环与标签预渲染至离屏画布，与冰蓝主题互斥释放显存，严格遵守 30/15/12/0 FPS 与遮挡暂停预算。
5. **切换入口**：仅置于「设置中心 → `05 桌面与性能`」顶部的「外观主题」双卡片区（底部 Dock 保持极净不增加按钮），点击即时生效并持久化至 `hud.json`。

## 实际产出

- **主题引擎与 Canvas/SVG 渲染**：新增 `--package-manager/src/theme.ts`（`HudTheme` 规范化、双主题调色板、暖米白点阵背景与离屏预烘焙的璇玑星晷核心绘制）。
- **偏好与原生持久化**：更新 `--package-manager/src/preferences.ts` 与 `--package-manager/src-tauri/src/hud_config.rs`，新增 `theme` 字段（默认 `jarvis`，向后兼容旧 `hud.json`）。
- **样式与设置入口**：更新 `--package-manager/src/styles.css`（完整 `html[data-theme="ivory"]` 样式，覆盖全部 9 大主模块及设置中心、云匣、对话抽屉、认知视界、新闻、GitHub、项目与 WSL 弹窗，零 `backdrop-filter`）、`--package-manager/index.html` 与 `--package-manager/src/main.ts`。
- **原型与自动化测试**：新增 [prototypes/theme-warm-ivory.html](../../../prototypes/theme-warm-ivory.html) 并更新 [prototypes/index.html](../../../prototypes/index.html)；扩展 `--package-manager/tests/settings.test.mjs` 与 `hud_config.rs` 单元测试。

## 验证记录（2026-12-20）

- **前端单测（WSL Node 22）**：`node --test tests/*.test.mjs` — **90 / 90 通过**（含主题规范化、调色板、零 `backdrop-filter` 与 Dock 极净校验）。
- **TypeScript 类型检查**：`node ./node_modules/typescript/bin/tsc --noEmit` — **0 错误通过**。
- **Rust 检查与单测（WSL）**：`cargo fmt --check && cargo test --lib --locked --offline` — **52 / 52 通过**（含 `hud_config` 旧配置默认 `Jarvis` 与 `Ivory` 持久化往返测试）。

- **Windows 实机验收（2026-12-20）**：用户已完成 Windows 实机验证并通过（双主题切换、暖米白圆角与璇玑星晷展示、设置中心与弹窗及配置持久化均正常）。
