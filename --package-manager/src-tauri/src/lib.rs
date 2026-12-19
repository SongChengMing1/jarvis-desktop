use std::sync::{
    Arc,
    atomic::{AtomicU8, Ordering},
};

use tauri::Manager;

#[cfg(any(target_os = "windows", test))]
mod ai;
#[cfg(any(target_os = "windows", test))]
mod autostart;

#[cfg(target_os = "windows")]
mod desktop;
#[cfg(any(target_os = "windows", test))]
mod horizon;
#[cfg(target_os = "windows")]
mod http;
#[cfg(any(target_os = "windows", test))]
mod hud_config;
#[cfg(any(target_os = "windows", test))]
mod news;
mod occlusion;
#[cfg(any(target_os = "windows", test))]
mod perf_diagnostics;
#[cfg(target_os = "windows")]
mod projects;
#[cfg(target_os = "windows")]
mod shell;
#[cfg(any(target_os = "windows", test))]
mod system_metrics;
#[cfg(any(target_os = "windows", test))]
mod trending;
#[cfg(target_os = "windows")]
mod wsl;

#[derive(Default)]
pub(crate) struct HudVisibilityState(pub(crate) Arc<AtomicU8>);

#[tauri::command]
fn hud_visibility(state: tauri::State<'_, HudVisibilityState>) -> occlusion::HudVisibility {
    occlusion::HudVisibility::from_u8(state.0.load(Ordering::Relaxed))
}

#[tauri::command]
fn fullscreen_covered(state: tauri::State<'_, HudVisibilityState>) -> bool {
    occlusion::HudVisibility::from_u8(state.0.load(Ordering::Relaxed)).is_paused()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "windows")]
    let autostart_launch = autostart::is_autostart_launch(std::env::args());

    #[cfg(target_os = "windows")]
    let _instance = match desktop::SingleInstance::acquire() {
        Ok(Some(instance)) => instance,
        Ok(None) => {
            println!("[desktop] HUD 已在运行");
            return;
        }
        Err(error) => {
            eprintln!("[desktop] 无法检查是否已有实例：{error}");
            return;
        }
    };

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(HudVisibilityState::default());
    #[cfg(target_os = "windows")]
    let builder = builder
        .manage(system_metrics::native::Metrics::default())
        .manage(desktop::DesktopIconsState::default())
        .manage(perf_diagnostics::native::PerfDiagnosticsState::default())
        .invoke_handler(tauri::generate_handler![
            ai::native::ai_settings,
            ai::native::save_ai_settings,
            ai::native::clear_ai_settings,
            ai::native::test_ai_connection,
            ai::native::translate_news_titles,
            ai::native::translate_repo_descriptions,
            news::fetch_news,
            ai::native::horizon_ai,
            horizon::verify::verify_concept,
            horizon::fetch_horizon,
            horizon::openalex::fetch_openalex,
            horizon::wikidata::fetch_wikidata,
            trending::fetch_trending,
            ai::native::stream_chat,
            ai::native::stop_chat,
            system_metrics::native::get_system_metrics,
            system_metrics::native::get_gpu_metrics,
            perf_diagnostics::native::get_hud_process_metrics,
            hud_visibility,
            fullscreen_covered,
            autostart::get_autostart_status,
            autostart::set_autostart_enabled,
            desktop::get_display_info,
            hud_config::load_hud_config,
            hud_config::save_hud_preferences,
            projects::open_vscode,
            projects::pick_vscode_project,
            projects::open_vscode_project,
            projects::remove_vscode_project,
            wsl::list_wsl_distributions,
            wsl::open_wsl_terminal,
        ]);
    #[cfg(not(target_os = "windows"))]
    let builder =
        builder.invoke_handler(tauri::generate_handler![hud_visibility, fullscreen_covered]);

    let app = builder
        .setup(|app| {
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| std::io::Error::other("找不到 HUD 窗口"))?;

            #[cfg(target_os = "windows")]
            desktop::setup(
                app,
                &window,
                Arc::clone(&app.state::<HudVisibilityState>().0),
            )?;

            window.show()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    #[cfg(target_os = "windows")]
    let mut fullscreen_monitor = None;

    app.run(move |_app, _event| {
        #[cfg(target_os = "windows")]
        match _event {
            tauri::RunEvent::Ready => {
                if autostart_launch {
                    println!("[desktop] 检测到 Windows 登录自启动");
                }
                autostart::repair_stale_entry_if_needed();
                let hide_icons = hud_config::config_path(_app)
                    .and_then(|path| hud_config::HudConfig::load(&path))
                    .map_or(true, |config| config.preferences.hide_desktop_icons);
                let needs_icon_retry = _app
                    .state::<desktop::DesktopIconsState>()
                    .set_hidden(hide_icons);
                if needs_icon_retry || autostart_launch {
                    let app_handle = _app.clone();
                    let _ = std::thread::Builder::new()
                        .name("hud-startup-settle".into())
                        .spawn(move || {
                            let mut pending_icons = needs_icon_retry;
                            let mut settled_window = !autostart_launch;
                            for step in 0..20 {
                                std::thread::sleep(std::time::Duration::from_millis(500));
                                if !settled_window && step >= 2 {
                                    settled_window = true;
                                    let handle = app_handle.clone();
                                    let _ = app_handle.run_on_main_thread(move || {
                                        if let Some(window) = handle.get_webview_window("main")
                                            && let Err(error) = desktop::restore_hud_window(&window)
                                        {
                                            eprintln!(
                                                "[desktop] 自启动后无法重新适配 HUD 窗口：{error}"
                                            );
                                        }
                                    });
                                }
                                if pending_icons {
                                    pending_icons = app_handle
                                        .state::<desktop::DesktopIconsState>()
                                        .retry_hide_if_desired();
                                }
                                if !pending_icons && settled_window {
                                    break;
                                }
                            }
                        });
                }
                let hud_hwnd = _app
                    .get_webview_window("main")
                    .and_then(|window| window.hwnd().ok())
                    .map_or(0, |handle| handle.0 as usize);
                match desktop::FullscreenMonitor::start(_app.clone(), hud_hwnd) {
                    Ok(monitor) => fullscreen_monitor = Some(monitor),
                    Err(error) => eprintln!("[hud] 无法启动遮挡检测：{error}"),
                }
            }
            tauri::RunEvent::Exit => {
                drop(fullscreen_monitor.take());
                _app.state::<desktop::DesktopIconsState>().restore_on_exit();
            }
            _ => {}
        }
    });
}
