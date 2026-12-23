# AGENTS.md — JARVIS Desktop

Windows desktop modular overlay assistant (Tauri 2 + Rust + TypeScript + Vite). Lightweight multi-window architecture overlaid directly on the user's native desktop wallpaper and desktop icons (never covering the full screen or hiding desktop icons), styled in a **Warm Ivory** default theme with Chinese UI copy and full browser-preview fallback.

## Product Architecture (Modular Desktop Overlay)

- **Native desktop transparency & coexistence**: No full-screen background canvas, no desktop-icon hiding. Users always see and interact natively with their Windows wallpaper, shortcuts, and drag-and-drop on the desktop.
- **4 core modules**:
  1. **Bottom Chat Dock** (always expanded at bottom of desktop, desktop-layer window): compact single-row input bar + model quick-switcher + Send + **Chat History** icon button + **Settings** icon button (no Cloud Vault button in the bottom dock). Sending a message opens a rounded reply panel directly above the input bar (Mode A); clicking **Chat History** opens the standalone full chat history window; clicking **Settings** opens the standalone Settings window.
  2. **GitHub Trending (`GitHub 热榜`)**: collapsible vertical edge pill docked on the left or right edge of the primary work area ↔ standalone foreground window.
  3. **Daily News (`每日新闻`)**: collapsible vertical edge pill docked on the left or right edge ↔ standalone foreground window.
  4. **Cloud Vault (`云匣`)**: independent collapsible vertical edge pill docked on the left or right edge ↔ standalone foreground window (Google Drive files, Markdown notes, encrypted password vault).
- **Edge pill docking & dragging**:
  - Collapsible modules dock strictly to the **left or right edge** of the primary work area in a **vertical pill** layout displaying the module name.
  - Dragging moves smoothly along/across the left and right edges, clamps to work-area bounds, **auto-avoids overlaps** with sibling pills on the same edge, and persists positions in `hud.json`.
  - Clicking an edge pill expands its module into a **normal foreground frameless rounded window** (movable, supports multiple modules open simultaneously). While expanded, the edge pill **remains visible and highlighted**; clicking it again (or closing / pressing `ESC`) collapses the module back to the pill.
- **Removed legacy modules (cleanly purged from frontend & backend)**: Clock (`CHRONO`), System Telemetry (`CPU/RAM/GPU`, `system_metrics`), WSL2 Terminal (`wsl`), Center AI Core / VS Code & Project Orbit (`projects`), Cognitive Horizon (`horizon`, deferred for future ground-up redesign), and Ice-Blue theme (focus exclusively on Warm Ivory).

## Project Map

- **App root**: `./--package-manager/` (leading `--`: always prefix with `./` or pass `--` in shell/Git commands).
- **Frontend**: `src/` — entry views for the bottom dock, vertical edge pills, expanded module windows (GitHub Trending, Daily News, Cloud Vault, Full Chat History, Settings), `src/chat*.ts` + `src/markdown.ts` + `src/math.ts`, `src/news*.ts`, `src/trending*.ts`, `src/cloud*.ts`, `src/settings.ts`, and Warm Ivory design tokens/styles.
- **Native (Rust)**: `src-tauri/src/` — `lib.rs` (command & window registration), `desktop*` + `occlusion.rs` (multi-window desktop bottom-layer attachment for dock & edge pills, foreground management for expanded module windows, edge-snap persistence, single-instance wake, tray, display change refit, one-time legacy icon-restore safeguard), `ai*` (WinHTTP + DPAPI), `news.rs`, `trending.rs`, `cloud*`, `hud_config.rs`, `autostart.rs`, `diagnostics.rs`, `http.rs`, `shell.rs`.
- **Tests**: `./--package-manager/tests/*.test.mjs` (`node:test` suites with mocked DOM/host) and Rust unit tests (`cargo test --lib`).
- **Design skills**: `.agents/skills/ui-ux-pro-max/` (UI/UX design intelligence & checklists) and `.agents/skills/hud-frontend-design/` (prototype-first Warm Ivory desktop widget workflow).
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
  - Default and focus visual theme is **Warm Ivory** (`#FFFDF9` / `#FAF6EF` / `#F3EDE3` warm paper surfaces, `#241F1A` deep espresso ink, `#C47239` terracotta-amber accent) crafted to stay crisp, legible, and tactile over both light and dark user wallpapers.
  - Use Chinese for user-facing text where practical.
  - Maintain full backward compatibility with existing user data: DPAPI-encrypted AI profiles, local chat histories, news feeds, GitHub trending preferences, Cloud Vault OAuth credentials, local Markdown notes, encrypted password vault caches, and `hud.json` (gracefully ignoring legacy removed fields).
- **UI minimalism & prototype-first**:
  - Consult `.agents/skills/ui-ux-pro-max/` for layout, typography, accessibility (≥ 4.5:1 contrast, visible keyboard focus, non-drag alternatives for edge docking), and micro-interaction decisions.
  - Keep surfaces calm, uncluttered, and intuitive—no inline gray instructional copy, no persistent bottom `TIP`/`TELEMETRY` bars unless explicitly requested, no internal engineering jargon badges (`drive.file`, `DPAPI`, `Argon2id`, bit counts, raw paths) in user-facing chrome, and avoid redundant status pills when border/accent state already communicates status.
  - Separate account/connection setup from workspace tabs, unify peer toolbar actions into consistent SVG icon buttons (no emoji as UI icons), keep list chrome quiet (hover-revealed secondary actions), guarantee `[hidden] { display: none !important; }` for mutually exclusive states, and validate major UI changes via an interactive standalone prototype under `prototypes/` before editing production UI.
- **Security & privacy**: Never commit or log API keys or tokens; keep secrets encrypted via Windows DPAPI and require explicit user authorization before invoking AI models or external requests.

## Performance Budget & Engineering Rules

Every window and module must stay whisper-quiet so foreground apps (VS Code, browsers, games) never stutter:

- **Target metrics (Windows real-machine)**:
  - **Idle / collapsed desktop widgets**: near-zero CPU (`≤ 0.2%`) and `0%` GPU (zero continuous `rAF` loops, zero background Canvas rendering, zero periodic metric/process polling).
  - **Occluded (`paused`)**: all transient visual timers and polling stopped completely.
  - **Multi-window memory discipline**: share one WebView2 user data directory/environment across windows; keep collapsed edge pills ultra-lightweight static DOM; lazy-load heavy module windows (Cloud Vault notes/vault, Markdown/KaTeX rendering) on demand.
- **GPU & CSS compositing**: Never use heavy `backdrop-filter` blur over desktop surfaces; animate only `transform` and `opacity` (150–240ms, respecting `prefers-reduced-motion`); avoid `filter: drop-shadow(...)` on frequently mutated DOM nodes; rely on crisp 1px warm borders and tuned layered box-shadows for wallpaper separation.
- **Native polling & IPC**: Never spawn external processes on background timers; keep window z-order maintenance event-driven with low-frequency fallback only when needed.

## Verification & Milestone Docs

- **Before finishing code changes**: Run frontend build + `tests/*.test.mjs` and (if Rust changed) `cargo fmt --check` + `cargo test --lib`. Clearly note what was verified locally vs. what still requires a real Windows desktop session (`Win+D`, desktop icon click-through/coexistence, edge-pill dragging & overlap avoidance, foreground expanded windows, IME/focus, DPI scaling, tray exit, real network/model/Google Drive calls).
- **Milestone records**: Update the active file in `docs/development/stages/` when decisions land, deliverables finish, or verification status changes (record date, environment, observed result, open items). When starting a new stage, create its numbered file and update `docs/development/README.md`.

## Git Workflow

- Branch: `main`. Check `git status` and `git diff` before staging; keep commits focused on one logical change with short imperative subjects (e.g., `Add left/right edge pill snapping`).
- Track lockfiles (`./--package-manager/package-lock.json`, `./--package-manager/src-tauri/Cargo.lock`). Never commit `node_modules/`, `dist/`, `src-tauri/target/`, `src-tauri/gen/schemas/`, `.env*`, or `*.log`.
- Use `--` or `./` when targeting the app directory (e.g., `git diff -- --package-manager/`).
- Never run destructive Git commands (`git reset --hard`, `git clean -fd`, force-push) or discard unrelated local changes without explicit user approval.
