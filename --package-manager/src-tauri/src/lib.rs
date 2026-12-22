use std::sync::{
    Arc,
    atomic::{AtomicU8, Ordering},
};

use tauri::Manager;

#[cfg(any(target_os = "windows", test))]
mod ai;
#[cfg(any(target_os = "windows", test))]
mod autostart;
#[cfg(any(target_os = "windows", test))]
mod cloud;

#[cfg(target_os = "windows")]
mod desktop;
#[cfg(any(target_os = "windows", test))]
mod diagnostics;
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
#[cfg(any(target_os = "windows", test))]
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
    if let Some(log_dir) = diagnostics::default_windows_log_dir() {
        diagnostics::init_logging(log_dir);
    }

    #[cfg(target_os = "windows")]
    {
        let previous_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let location = info
                .location()
                .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
                .unwrap_or_else(|| "unknown".into());
            let payload = if let Some(msg) = info.payload().downcast_ref::<&str>() {
                (*msg).to_string()
            } else if let Some(msg) = info.payload().downcast_ref::<String>() {
                msg.clone()
            } else {
                "non-string panic payload".into()
            };
            diagnostics::log_error("panic", format!("发生未捕获异常 @{location}: {payload}"));
            let _ = desktop::force_restore_desktop_icons();
            previous_hook(info);
        }));
    }

    #[cfg(target_os = "windows")]
    let autostart_launch = autostart::is_autostart_launch(std::env::args());

    #[cfg(target_os = "windows")]
    let _instance = match desktop::SingleInstance::acquire() {
        Ok(Some(instance)) => instance,
        Ok(None) => {
            let woken = desktop::notify_existing_instance();
            diagnostics::log_info(
                "desktop",
                format!("检测到 HUD 已在运行，已退出重复实例（唤醒已有窗口: {woken}）"),
            );
            return;
        }
        Err(error) => {
            diagnostics::log_error("desktop", format!("无法检查是否已有实例：{error}"));
            return;
        }
    };

    #[cfg(target_os = "windows")]
    diagnostics::log_info(
        "app",
        format!(
            "启动 JARVIS Desktop v{} ({}/{}, autostart={})",
            diagnostics::APP_VERSION,
            std::env::consts::OS,
            std::env::consts::ARCH,
            autostart_launch
        ),
    );

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(HudVisibilityState::default());
    #[cfg(target_os = "windows")]
    let builder = builder
        .manage(system_metrics::native::Metrics::default())
        .manage(desktop::DesktopIconsState::default())
        .manage(perf_diagnostics::native::PerfDiagnosticsState::default())
        .manage(cloud::native::CloudState::default())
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
            ai::native::cloud_notes_ai_stream,
            ai::native::cloud_notes_ai_stop,
            system_metrics::native::get_system_metrics,
            system_metrics::native::get_gpu_metrics,
            perf_diagnostics::native::get_hud_process_metrics,
            hud_visibility,
            fullscreen_covered,
            autostart::get_autostart_status,
            autostart::set_autostart_enabled,
            desktop::get_display_info,
            desktop::restore_desktop_icons_now,
            diagnostics::get_app_diagnostics,
            diagnostics::log_frontend_event,
            diagnostics::open_logs_dir,
            hud_config::load_hud_config,
            hud_config::save_hud_preferences,
            projects::open_vscode,
            projects::pick_vscode_project,
            projects::open_vscode_project,
            projects::remove_vscode_project,
            wsl::list_wsl_distributions,
            wsl::open_wsl_terminal,
            cloud::native::cloud_get_status,
            cloud::native::cloud_save_custom_oauth,
            cloud::native::cloud_clear_custom_oauth,
            cloud::native::cloud_connect_google_drive,
            cloud::native::cloud_cancel_oauth,
            cloud::native::cloud_disconnect_google_drive,
            cloud::native::cloud_ensure_workspace,
            cloud::drive_ops::cloud_list_files,
            cloud::drive_ops::cloud_create_folder,
            cloud::drive_ops::cloud_rename_item,
            cloud::drive_ops::cloud_trash_item,
            cloud::drive_ops::cloud_cancel_transfer,
            cloud::drive_ops::cloud_pick_and_upload_files,
            cloud::drive_ops::cloud_upload_dropped_file,
            cloud::drive_ops::cloud_download_file,
            cloud::drive_ops::cloud_reveal_local_file,
            cloud::drive_ops::cloud_notes_list,
            cloud::drive_ops::cloud_notes_read,
            cloud::drive_ops::cloud_notes_save_local,
            cloud::drive_ops::cloud_notes_sync,
            cloud::drive_ops::cloud_notes_create_folder,
            cloud::drive_ops::cloud_notes_rename,
            cloud::drive_ops::cloud_notes_move,
            cloud::drive_ops::cloud_notes_upload_md_files,
            cloud::drive_ops::cloud_notes_upload_folder,
            cloud::drive_ops::cloud_notes_trash,
            cloud::drive_ops::cloud_vault_status,
            cloud::drive_ops::cloud_vault_init,
            cloud::drive_ops::cloud_vault_unlock,
            cloud::drive_ops::cloud_vault_lock,
            cloud::drive_ops::cloud_vault_list_summaries,
            cloud::drive_ops::cloud_vault_get_entry,
            cloud::drive_ops::cloud_vault_upsert_entry,
            cloud::drive_ops::cloud_vault_delete_entry,
            cloud::drive_ops::cloud_vault_resolve_conflict,
            cloud::drive_ops::cloud_vault_change_master_password,
            cloud::drive_ops::cloud_vault_set_idle_timeout,
            cloud::drive_ops::cloud_vault_export_encrypted,
            cloud::drive_ops::cloud_vault_import_encrypted,
        ]);
    #[cfg(not(target_os = "windows"))]
    let builder =
        builder.invoke_handler(tauri::generate_handler![hud_visibility, fullscreen_covered]);

    let app = builder
        .setup(|app| {
            #[cfg(target_os = "windows")]
            if let Ok(log_dir) = app.path().app_log_dir() {
                diagnostics::init_logging(log_dir);
            }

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
                    diagnostics::log_info("desktop", "检测到 Windows 登录自启动");
                }
                autostart::repair_stale_entry_if_needed();
                let had_unclean_exit = desktop::consume_unclean_icons_marker();
                if had_unclean_exit {
                    diagnostics::mark_previous_unclean_exit();
                    diagnostics::log_warn(
                        "desktop",
                        "检测到上次会话异常退出（存在残留桌面图标隐藏标记）",
                    );
                }
                let hide_icons = hud_config::config_path(_app)
                    .and_then(|path| hud_config::HudConfig::load_or_recover(&path))
                    .map_or(true, |outcome| {
                        if let Some(backup) = outcome.recovered_backup.as_deref() {
                            diagnostics::record_config_recovery(backup);
                            diagnostics::log_warn(
                                "config",
                                format!(
                                    "启动阶段检测到损坏的 hud.json，已备份为 {backup} 并恢复默认配置"
                                ),
                            );
                        }
                        outcome.config.preferences.hide_desktop_icons
                    });
                if had_unclean_exit && !hide_icons {
                    desktop::force_restore_desktop_icons();
                }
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
                                            diagnostics::log_warn(
                                                "desktop",
                                                format!("自启动后无法重新适配 HUD 窗口：{error}"),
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
                    Err(error) => {
                        diagnostics::log_error("hud", format!("无法启动遮挡检测：{error}"));
                    }
                }
            }
            tauri::RunEvent::Exit => {
                diagnostics::log_info("app", "HUD 正在正常退出并清理桌面状态");
                drop(fullscreen_monitor.take());
                _app.state::<desktop::DesktopIconsState>().restore_on_exit();
            }
            _ => {}
        }
    });
}
