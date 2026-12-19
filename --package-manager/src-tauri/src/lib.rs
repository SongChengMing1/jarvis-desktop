use std::sync::atomic::{AtomicU8, Ordering};

use tauri::Manager;

#[cfg(any(target_os = "windows", test))]
mod ai;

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
struct HudVisibilityState(AtomicU8);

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
            hud_visibility,
            fullscreen_covered,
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
            desktop::setup(app, &window)?;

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
                let hide_icons = hud_config::config_path(_app)
                    .and_then(|path| hud_config::HudConfig::load(&path))
                    .map_or(true, |config| config.preferences.hide_desktop_icons);
                _app.state::<desktop::DesktopIconsState>()
                    .set_hidden(hide_icons);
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
