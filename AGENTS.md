# Repository Guidelines

## Project Structure

This repository builds a single-screen Windows JARVIS HUD with Tauri 2, Rust, TypeScript, and Vite. The app lives in `--package-manager/`. Its `index.html`, `src/main.ts`, and `src/styles.css` define the HUD. Browser assets live in `src/assets/`, and desktop icons live in `src-tauri/icons/`. The native entry point, Windows integration, and capabilities live under `src-tauri/`. `prototypes/` contains standalone HTML designs and `SPEC.md`. See [the development roadmap](docs/development/README.md) for the current milestone and stage records.

## Build and Development

Run these commands from `cd ./--package-manager`. Install dependencies separately on Windows and WSL so each environment gets the right native modules.

- `npm ci` installs the locked dependencies for the current environment.
- `npm run dev` starts the Vite HUD preview at `http://localhost:1420`.
- `npm run build` runs TypeScript checks and builds the frontend into `dist/`.
- `npm run tauri -- dev` starts the native app on Windows with the Vite dev server.
- `npm run bundle:windows` builds the Windows x64 NSIS installer using the locked Rust dependencies.

## Coding Style

Use two-space indentation and `camelCase` for TypeScript functions and variables. Follow `rustfmt` for Rust with four-space indentation and `snake_case` functions and modules. Keep Windows-specific code behind `#[cfg(target_os = "windows")]` and preserve the HUD's browser preview with simulated data. Preserve the ice-blue visual design and use Chinese for user-facing text where practical.

## Testing

Current checks are the frontend build and manual validation. Preview layout and interactions in a browser. Use a real Windows desktop session to verify changes to `Win+D`, focus, Chinese input, drag and drop, animation pause and resume, or tray exit and desktop icon restoration.

## Milestone Documentation

Update the active record in `docs/development/stages/` when a milestone decision is made, a deliverable lands, or verification changes. Record the date, test environment, observed result, and any open items. When a new stage starts, add its numbered record and update the current stage, status, and links in `docs/development/README.md`.

## Git Version Control

This repository is tracked with Git on the `main` branch.

- Check `git status` and `git diff` before staging and committing. Keep commits focused on a single logical change (feature, fix, or milestone update).
- Keep lockfiles (`--package-manager/package-lock.json` and `--package-manager/src-tauri/Cargo.lock`) tracked, and never commit dependencies, build outputs, local caches, or secrets (`node_modules/`, `dist/`, `src-tauri/target/`, `src-tauri/gen/schemas/`, `.env*`, `*.log`).
- Because the app directory starts with `--`, prefix paths with `./` or use `--` in Git and shell commands (for example, `git diff -- --package-manager/`).
- Do not run destructive Git commands (such as `git reset --hard`, `git clean -fd`, or force-pushing) or discard unrelated local changes without explicit user approval.

## Commits and Pull Requests

Prefer short imperative commit subjects such as `Restore desktop icons on exit`. In pull requests, summarize the behavior change, link the relevant issue or milestone when available, and list the checks you ran. Include a screenshot or short recording for visible HUD changes.
