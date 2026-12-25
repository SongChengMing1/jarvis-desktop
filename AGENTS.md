# AGENTS.md — Trove（案匣）

Windows desktop AI assistant and personal workbench (**Trove / 案匣**, built with Tauri 2 + Rust + TypeScript + Vite), styled in a **Warm Ivory** default theme with Chinese UI copy and full browser-preview fallback. Uses a **Quick-Summon Entry + Single Main Workbench** architecture that never covers the desktop, never hides desktop icons, and stays 100% compatible with native Windows window management (`Win+D`, taskbar restore, Aero Snap, DPI scaling).

## Product Architecture (Quick-Summon + Single Main Workbench)

- **No desktop bottom-layer hacking**: Never attach windows to `Progman`/`WorkerW` or fight Windows Explorer Z-order with periodic `SetWindowPos` polling (which breaks on `Win+D` / Windows 11 `WorkerW` raises). Never hide desktop icons or render a full-screen background canvas.
- **Window topology (2 WebView2 windows + 1 lightweight side capsule + tray)**:
  1. **Single Main Workspace Window (`main`)**: Standard non-transparent window (`transparent: false`, custom Warm Ivory titlebar, Windows 11 native DWM rounded corners and drop shadow, native minimize/maximize/Snap/`Win+D`/taskbar restore). Left navigation rail switches **对话 (`chat`)**, **每日新闻 (`news`)**, **GitHub 热榜 (`trending`)**, **云匣 (`cloud`)**, and bottom **设置 (`settings`)**. All modules share one JS runtime and state (zero cross-window sync fragility). Clicking Close hides to the system tray to preserve drafts, streaming replies, and unlocked Cloud Vault state; real quit is via tray.
  2. **Quick Chat Popover (`quick-chat`)**: On-demand, `always_on_top` (`skip_taskbar: true`) Spotlight/Raycast-style floating prompt bar summoned via global hotkey (default `Alt+Space`, configurable/toggleable) or capsule/tray. Single self-contained window with input bar, inline model switcher dropdown, inline Mode-A streaming reply card, `Esc` dismiss, and one-click handoff to the Main Workbench (`对话` tab). Never split popovers or reply cards into extra sibling OS windows.
  3. **Side Floating Capsule (`edge-capsule`)**: Single lightweight floating trigger (`WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`) docked to the left or right edge of the primary work area. Vertically draggable along/across left and right edges, persisted in `hud.json`, never steals foreground focus, immune to `Win+D`, automatically hides during fullscreen games/videos/presentations via official Windows `SHQueryUserNotificationState`, and can be toggled off in Settings. Left-click toggles the Main Workbench; right-click opens a quick-jump menu (Quick Chat, module shortcuts, switch left/right edge, hide).
  4. **System Tray**: Toggle Main Workbench, open Quick Chat, Settings, toggle/reset Side Capsule, open logs directory, Exit.
- **Reliable native wake & restore**: Never trust stale in-memory booleans for OS window visibility. Query live Win32 state (`IsWindowVisible` / `IsIconic`) and restore via `SW_RESTORE` + temporary topmost lift / `HWND_NOTOPMOST` + `SetForegroundWindow` so `Win+D` and app switching never lose a window.
- **Removed legacy modules (cleanly purged from frontend & backend)**: Clock (`CHRONO`), System Telemetry (`CPU/RAM/GPU`, `system_metrics`), WSL2 Terminal (`wsl`), Center AI Core / VS Code & Project Orbit (`projects`), Cognitive Horizon (`horizon`, deferred for future ground-up redesign), Ice-Blue theme, and v2.0 desktop bottom-layer Z-order polling (`desktop/layer.rs`, `desktop/fullscreen.rs`, multi-pill & 5-window split).

## Project Map

- **App root**: `./--package-manager/` (leading `--`: always prefix with `./` or pass `--` in shell/Git commands).
- **Frontend**: `src/` — Single Main Workbench (`?view=main` / `?view=preview`), Quick Chat Popover (`?view=quick-chat`), Side Floating Capsule (`?view=capsule`), `src/chat*.ts` + `src/markdown.ts` + `src/math.ts`, `src/news*.ts`, `src/trending*.ts`, `src/cloud*.ts`, `src/settings.ts`, `src/preferences.ts` (multi-theme, font-size, and first-paint cache), and unified 4-theme design tokens/styles (`src/styles.css`, `src/workbench.css`).
- **Native (Rust)**: `src-tauri/src/` — `lib.rs` (command & window registration), `capsule.rs` (side capsule edge geometry & fullscreen notification state classification), `desktop.rs` + `desktop/win32.rs` (standard `main` workbench + DWM rounded corners + reliable `Win+D`-safe restore, `quick-chat` popover, `edge-capsule` docking, native popup menu & fullscreen auto-hide via `SHQueryUserNotificationState`, Win32 `RegisterHotKey` global shortcut, single-instance wake, tray, display-change refit, one-time legacy icon-restore safeguard), `ai*` (WinHTTP + DPAPI), `news.rs`, `trending.rs`, `cloud*`, `hud_config.rs`, `autostart.rs`, `diagnostics.rs`, `http.rs`, `shell.rs`.
- **Tests**: `./--package-manager/tests/*.test.mjs` (`node:test` suites with mocked DOM/host) and Rust unit tests (`cargo test --lib`).
- **Design skills**: `.agents/skills/ui-ux-pro-max/` (UI/UX design intelligence & checklists) and `.agents/skills/hud-frontend-design/` (prototype-first Warm Ivory desktop workflow).
- **Docs**: `docs/development/README.md` (roadmap & current stage), `docs/development/stages/` (per-stage records), `docs/design/` (specs), `prototypes/` (standalone interactive HTML visual prototypes).

## Commands & Environment

Run frontend commands from `cd ./--package-manager`. Keep Windows and WSL `node_modules/` separate (native modules differ; do not overwrite Windows `node_modules/` from WSL—use an isolated dir if installing Linux deps in WSL).

- **Frontend preview / build**: `npm ci`, `npm run dev` (`http://localhost:1420`), `npm run build` (`tsc && vite build`).
- **Frontend tests**: `node --test tests/*.test.mjs` (Node 22+ TS stripping).
- **Rust checks** (in `./--package-manager/src-tauri`): `cargo fmt --check`, `cargo check --locked --offline`, `cargo test --lib --locked --offline`.
- **Windows desktop run / package**: `.\dev-windows.ps1` (or `npm run tauri -- dev`), `npm run bundle:windows` (x64 NSIS installer, locked Rust deps).

## Coding & Architecture Rules

- **Style**: TypeScript uses 2-space indent and `camelCase`; Rust follows `rustfmt` (4-space indent, `snake_case`).
- **Platform boundary**: Gate Windows-only Rust code behind `#[cfg(target_os = "windows")]`. Preserve browser preview with simulated data for every module and interaction.
- **UI & data compatibility**:
  - Default visual theme is **Warm Ivory (`ivory` / 暖象牙)** (`#FFFDF9` / `#FAF6EF` / `#F3EDE3` warm paper surfaces, `#241F1A` deep espresso ink, `#C47239` terracotta-amber accent), alongside 3 curated WCAG AA (≥ 4.5:1) themes — **青瓷素笺 (`sage`)**, **暖夜深咖 (`espresso`)**, and **暮石冷灰 (`slate`)** — plus 4 adjustable font-size presets (**紧凑 `compact` / 标准 `standard` / 舒适 `comfortable` / 大字 `large`**). Configured in Settings → **外观入口**, persisted in `hud.json` (with tolerant fallback for legacy/unknown values and `trove.appearance.v1` first-paint cache), and live-synced across `main`, `quick-chat`, and `edge-capsule` (keeping `edge-capsule` geometry fixed at `36×96`).
  - Use Chinese for user-facing text where practical.
  - Maintain full backward compatibility with existing user data (including legacy `JARVIS` storage paths/identifiers such as `com.scm.jarvis-desktop` and `jarvis-chat` IndexedDB): DPAPI-encrypted AI profiles, local chat histories, news feeds, GitHub trending preferences, Cloud Vault OAuth credentials, local Markdown notes, encrypted password vault caches, and `hud.json` (gracefully ignoring legacy fields).
- **UI minimalism & prototype-first**:
  - Consult `.agents/skills/ui-ux-pro-max/` for layout, typography, accessibility (≥ 4.5:1 contrast, visible keyboard focus, non-drag alternatives for edge docking), and micro-interaction decisions.
  - Keep surfaces calm, uncluttered, and intuitive—no inline gray instructional copy, no persistent bottom `TIP`/`TELEMETRY` bars unless explicitly requested, no internal engineering jargon badges (`drive.file`, `DPAPI`, `Argon2id`, bit counts, raw paths) in user-facing chrome, and avoid redundant status pills when border/accent state already communicates status.
  - Separate account/connection setup from workspace tabs, unify peer toolbar actions into consistent SVG icon buttons (no emoji as UI icons), keep list chrome quiet (hover-revealed secondary actions), guarantee `[hidden] { display: none !important; }` for mutually exclusive states, and validate major UI changes via an interactive standalone prototype under `prototypes/` before editing production UI.
- **Security & privacy**: Never commit or log API keys or tokens; keep secrets encrypted via Windows DPAPI and require explicit user authorization before invoking AI models or external requests.

## Performance Budget & Engineering Rules

Every window and module must stay whisper-quiet so foreground apps (VS Code, browsers, games) never stutter:

- **Target metrics (Windows real-machine)**:
  - **Idle / hidden to tray**: near-zero CPU (`≤ 0.2%`) and `0%` GPU (zero continuous `rAF` loops, zero background Canvas rendering, zero high-frequency Z-order polling).
  - **Memory discipline**: share one WebView2 user data directory/environment across the 2 WebView2 windows (`main` + lazy `quick-chat`); keep `edge-capsule` ultra-lightweight; lazy-load heavy module code (Cloud Vault notes/vault, Markdown/KaTeX rendering) on demand when their tab is opened.
- **GPU & CSS compositing**: Never use heavy `backdrop-filter` blur; animate only `transform` and `opacity` (150–240ms, respecting `prefers-reduced-motion`); avoid `filter: drop-shadow(...)` on frequently mutated DOM nodes; rely on Windows native DWM shadows on `main` and crisp 1px warm borders with layered box-shadows on floating surfaces.
- **Native polling & IPC**: Never spawn external processes on background timers; rely on Win32 events (`RegisterHotKey`, window events, display change messages) and only use low-frequency official `SHQueryUserNotificationState` checks when the side capsule is visible.

## Documentation, `AGENTS.md` Maintenance & Verification

- **Keep `AGENTS.md` in sync**: Whenever the project's architecture, windowing model, modules, file layout, commands, or engineering conventions change and `AGENTS.md` no longer accurately reflects the repository, proactively update `AGENTS.md` as part of that work so it remains the authoritative, up-to-date guide for the project.
- **Before finishing code changes**: Run frontend build + `tests/*.test.mjs` and (if Rust changed) `cargo fmt --check` + `cargo test --lib`. Clearly note what was verified locally vs. what still requires a real Windows desktop session (`Win+D` after switching apps, taskbar minimize/restore, global hotkey `Alt+Space`, cross-window live theme/font-size sync across `main`/`quick-chat`/`edge-capsule`, `Shift+Enter`/IME in `#cmdIn`, Quick Chat `Esc` stream stop, native `openUrl` on Markdown links, side capsule drag & fullscreen auto-hide, DPI scaling, tray exit, real network/model/Google Drive calls).
- **Milestone records**: Update the active file in `docs/development/stages/` when decisions land, deliverables finish, or verification status changes (record date, environment, observed result, open items). When starting a new stage, create its numbered file and update `docs/development/README.md`.

## Git Workflow

- Branch: `main`. Check `git status` and `git diff` before staging; keep commits focused on one logical change with short imperative subjects (e.g., `Add single-window Warm Ivory workbench prototype`).
- **Commit checkpoints**: At natural milestone boundaries—such as after finishing and verifying a stage or sub-phase, landing an approved architecture/prototype update, or completing a clean refactor before starting the next phase—proactively remind the user to review the diff and make a focused Git commit.
- Track lockfiles (`./--package-manager/package-lock.json`, `./--package-manager/src-tauri/Cargo.lock`). Never commit `node_modules/`, `dist/`, `src-tauri/target/`, `src-tauri/gen/schemas/`, `.env*`, or `*.log`.
- Use `--` or `./` when targeting the app directory (e.g., `git diff -- --package-manager/`).
- Never run destructive Git commands (`git reset --hard`, `git clean -fd`, force-push) or discard unrelated local changes without explicit user approval.
