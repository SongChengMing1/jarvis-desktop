use tauri::Manager;

#[cfg(any(target_os = "windows", test))]
mod ai;
#[cfg(any(target_os = "windows", test))]
mod autostart;
#[cfg(any(target_os = "windows", test))]
mod capsule;
#[cfg(any(target_os = "windows", test))]
mod cloud;

#[cfg(target_os = "windows")]
mod desktop;
#[cfg(any(target_os = "windows", test))]
mod diagnostics;
#[cfg(target_os = "windows")]
mod http;
#[cfg(any(target_os = "windows", test))]
mod hud_config;
#[cfg(any(target_os = "windows", test))]
mod news;
#[cfg(any(target_os = "windows", test))]
mod shell;
#[cfg(any(target_os = "windows", test))]
mod trending;
#[cfg(any(target_os = "windows", test))]
mod updater;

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
                format!("检测到应用已在运行，已退出重复实例（唤醒主工作台: {woken}）"),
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
            "启动 Trove（案匣） v{} ({}/{}, autostart={})",
            diagnostics::APP_VERSION,
            std::env::consts::OS,
            std::env::consts::ARCH,
            autostart_launch
        ),
    );

    let builder = tauri::Builder::default();

    #[cfg(target_os = "windows")]
    let builder = builder
        .manage(desktop::WorkbenchState::default())
        .manage(cloud::native::CloudState::default())
        .manage(updater::UpdaterState::default())
        .invoke_handler(tauri::generate_handler![
            ai::native::ai_settings,
            ai::native::save_ai_settings,
            ai::native::clear_ai_settings,
            ai::native::test_ai_connection,
            ai::native::translate_news_titles,
            ai::native::translate_repo_descriptions,
            news::fetch_news,
            trending::fetch_trending,
            ai::native::stream_chat,
            ai::native::stop_chat,
            ai::native::cloud_notes_ai_stream,
            ai::native::cloud_notes_ai_stop,
            autostart::get_autostart_status,
            autostart::set_autostart_enabled,
            desktop::get_display_info,
            desktop::get_workbench_state,
            desktop::show_main_workbench,
            desktop::toggle_main_workbench,
            desktop::hide_main_workbench,
            desktop::minimize_main_workbench,
            desktop::toggle_maximize_main_workbench,
            desktop::open_quick_chat,
            desktop::hide_quick_chat,
            desktop::toggle_quick_chat,
            desktop::set_quick_chat_height,
            desktop::handoff_quick_chat_to_main,
            desktop::drag_edge_capsule,
            desktop::commit_edge_capsule,
            desktop::set_edge_capsule_enabled,
            desktop::set_edge_capsule_side,
            desktop::reset_edge_capsule,
            desktop::open_capsule_menu,
            desktop::set_quick_chat_hotkey_enabled,
            desktop::broadcast_event,
            diagnostics::get_app_diagnostics,
            diagnostics::log_frontend_event,
            diagnostics::open_logs_dir,
            hud_config::load_hud_config,
            hud_config::save_hud_preferences,
            shell::open_external_url,
            updater::get_update_status,
            updater::check_for_updates,
            updater::set_update_preferences,
            updater::snooze_update,
            updater::skip_update_version,
            updater::open_release_url,
            cloud::native::cloud_get_status,
            cloud::native::cloud_save_custom_oauth,
            cloud::native::cloud_clear_custom_oauth,
            cloud::native::cloud_connect_google_drive,
            cloud::native::cloud_cancel_oauth,
            cloud::native::cloud_disconnect_google_drive,
            cloud::native::cloud_ensure_workspace,
            cloud::drive_ops::cloud_list_files,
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
            cloud::drive_ops::cloud_vault_set_security_prefs,
            cloud::clipboard::read_clipboard_text,
            cloud::drive_ops::cloud_vault_copy_secret,
            cloud::drive_ops::cloud_vault_clear_clipboard,
            cloud::drive_ops::cloud_vault_touch_activity,
            cloud::drive_ops::cloud_vault_export_encrypted,
            cloud::drive_ops::cloud_vault_import_encrypted,
        ]);

    let app = builder
        .setup(move |app| {
            #[cfg(target_os = "windows")]
            if let Ok(log_dir) = app.path().app_log_dir() {
                diagnostics::init_logging(log_dir);
            }

            #[cfg(target_os = "windows")]
            if let Ok(path) = hud_config::config_path(app.handle())
                && let Ok(outcome) = hud_config::HudConfig::load_or_recover(&path)
            {
                if let Some(backup) = outcome.recovered_backup.as_deref() {
                    diagnostics::record_config_recovery(backup);
                    diagnostics::log_warn(
                        "config",
                        format!("启动阶段检测到损坏的 hud.json，已备份为 {backup} 并恢复默认配置"),
                    );
                }
                app.state::<desktop::WorkbenchState>().apply_initial_config(
                    outcome.config.capsule,
                    outcome.config.preferences.quick_chat_hotkey_enabled,
                );
                app.state::<cloud::native::CloudState>()
                    .apply_vault_preferences(outcome.config.vault);
            }

            let main = if let Some(existing) = app.get_webview_window("main") {
                existing
            } else {
                let main_cfg = app
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|w| w.label == "main")
                    .cloned()
                    .ok_or_else(|| std::io::Error::other("找不到主工作台窗口配置"))?;
                let mut builder = tauri::WebviewWindowBuilder::from_config(app, &main_cfg)?;
                #[cfg(target_os = "windows")]
                {
                    builder = builder
                        .on_navigation(|url| {
                            let ok =
                                desktop::is_allowed_app_navigation(url, cfg!(debug_assertions));
                            if !ok {
                                diagnostics::log_warn(
                                    "security",
                                    format!("已拦截主窗口外部导航请求（{}）", url.scheme()),
                                );
                            }
                            ok
                        })
                        .on_new_window(|url, _| {
                            diagnostics::log_warn(
                                "security",
                                format!("已拦截主窗口新窗口请求（{}）", url.scheme()),
                            );
                            tauri::webview::NewWindowResponse::Deny
                        });
                }
                builder.build()?
            };

            #[cfg(target_os = "windows")]
            desktop::setup(app, &main, autostart_launch)?;

            #[cfg(not(target_os = "windows"))]
            main.show()?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    #[cfg(target_os = "windows")]
    let mut fullscreen_monitor = None;
    #[cfg(target_os = "windows")]
    let mut vault_idle_watcher = None;

    app.run(move |_app, _event| {
        #[cfg(target_os = "windows")]
        match _event {
            tauri::RunEvent::Ready => {
                if autostart_launch {
                    diagnostics::log_info(
                        "desktop",
                        "检测到 Windows 登录自启动，已静默驻留托盘与侧边入口",
                    );
                }
                autostart::repair_stale_entry_if_needed();
                desktop::restore_legacy_hidden_icons_if_needed();

                match desktop::FullscreenMonitor::start(_app.clone()) {
                    Ok(monitor) => fullscreen_monitor = Some(monitor),
                    Err(error) => {
                        diagnostics::log_warn(
                            "desktop",
                            format!("无法启动全屏自动隐藏监测：{error}"),
                        );
                    }
                }
                match cloud::drive_ops::start_vault_idle_watcher(_app.clone()) {
                    Ok(watcher) => vault_idle_watcher = Some(watcher),
                    Err(error) => {
                        diagnostics::log_warn(
                            "security",
                            format!("无法启动密码本空闲锁定监测：{error}"),
                        );
                    }
                }
            }
            tauri::RunEvent::Exit => {
                diagnostics::log_info("app", "Trove（案匣）正在正常退出");
                cloud::drive_ops::lock_vault_internal(_app, "manual");
                _app.state::<cloud::native::CloudState>()
                    .clipboard
                    .shutdown();
                drop(vault_idle_watcher.take());
                drop(fullscreen_monitor.take());
            }
            _ => {}
        }
    });
}
