# AGENTS.md — JARVIS Desktop HUD

Single-screen Windows desktop HUD (Tauri 2 + Rust + TypeScript + Vite). Borderless bottom-layered window with ice-blue Canvas HUD, Chinese UI copy, and full browser-preview fallback.

## Project Map

- **App root**: `./--package-manager/` (leading `--`: always prefix with `./` or pass `--` in shell/Git commands).
- **Frontend**: `index.html`, `src/styles.css`, `src/main.ts` (HUD shell, metrics, projects, WSL), `src/chat*.ts` + `src/markdown.ts` + `src/math.ts` (AI chat, Markdown/KaTeX/SVG), `src/news*.ts`, `src/trending*.ts`, `src/horizon*.ts` (Cognitive Horizon), `src/settings.ts`.
- **Native (Rust)**: `src-tauri/src/` — `lib.rs` (command registration), `desktop*` (bottom layer, fullscreen pause, tray, icon restore), `projects.rs`, `wsl.rs`, `system_metrics*`, `ai*` (WinHTTP + DPAPI), `news.rs`, `trending.rs`, `horizon*`, `hud_config.rs`, `http.rs`, `shell.rs`.
- **Tests**: `./--package-manager/tests/*.test.mjs` (`node:test` suites with mocked DOM/host) and Rust unit tests (`cargo test --lib`).
- **Docs**: `docs/development/README.md` (roadmap & current stage), `docs/development/stages/` (per-stage records), `docs/design/` (specs), `prototypes/` (HTML designs & `SPEC.md`).

## Commands & Environment

Run frontend commands from `cd ./--package-manager`. Keep Windows and WSL `node_modules/` separate (native modules differ; do not overwrite Windows `node_modules/` from WSL—use an isolated dir if installing Linux deps in WSL).

- **Frontend preview / build**: `npm ci`, `npm run dev` (`http://localhost:1420`), `npm run build` (`tsc && vite build`).
- **Frontend tests**: `node --test tests/*.test.mjs` (Node 22+ TS stripping).
- **Rust checks** (in `./--package-manager/src-tauri`): `cargo fmt --check`, `cargo check --locked --offline`, `cargo test --lib --locked --offline`.
- **Windows desktop run / package**: `.\dev-windows.ps1` (or `npm run tauri -- dev`), `npm run bundle:windows` (x64 NSIS installer, locked Rust deps).

## Coding & Architecture Rules

- **Style**: TypeScript uses 2-space indent and `camelCase`; Rust follows `rustfmt` (4-space indent, `snake_case`).
- **Platform boundary**: Gate Windows-only Rust code behind `#[cfg(target_os = "windows")]`. Preserve browser preview with simulated data for every HUD feature.
- **UI & compatibility**: Preserve the ice-blue HUD visual language and use Chinese for user-facing text where practical. Maintain backward compatibility when reading existing `hud.json`, AI profiles, and local reading/settings data.
- **Security & privacy**: Never commit or log API keys; keep secrets encrypted via Windows DPAPI and require explicit user authorization before invoking AI models or external discovery requests.

## Verification & Milestone Docs

- **Before finishing code changes**: Run frontend build + `tests/*.test.mjs` and (if Rust changed) `cargo fmt --check` + `cargo test --lib`. Clearly note what was verified locally vs. what still requires a real Windows desktop session (`Win+D`, focus, IME, DPI scaling, fullscreen pause/resume, tray exit & desktop icon restore, real network/model calls).
- **Milestone records**: Update the active file in `docs/development/stages/` when decisions land, deliverables finish, or verification status changes (record date, environment, observed result, open items). When starting a new stage, create its numbered file and update `docs/development/README.md`.

## Git Workflow

- Branch: `main`. Check `git status` and `git diff` before staging; keep commits focused on one logical change with short imperative subjects (e.g., `Restore desktop icons on exit`).
- Track lockfiles (`./--package-manager/package-lock.json`, `./--package-manager/src-tauri/Cargo.lock`). Never commit `node_modules/`, `dist/`, `src-tauri/target/`, `src-tauri/gen/schemas/`, `.env*`, or `*.log`.
- Use `--` or `./` when targeting the app directory (e.g., `git diff -- --package-manager/`).
- Never run destructive Git commands (`git reset --hard`, `git clean -fd`, force-push) or discard unrelated local changes without explicit user approval.
