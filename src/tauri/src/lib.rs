pub mod commands;
pub mod models;
pub mod services;

use commands::AppState;
use services::adb_service::{AdbEvent, AdbService};
use services::builtin_env_service::BuiltinEnvService;
use services::config_store::{resolve_data_dir, ConfigStore, KeyringSecretStore};
use services::file_browser_service::FileBrowserService;
use services::local_ssh_session_service::{LocalSshEvent, LocalSshSessionService};
use services::mac_lookup_service::MacLookupService;
use services::ssh_config_service::SshConfigService;
use services::ssh_session_manager::{SshEvent, SshSessionManager};
use services::sync_engine::{SyncEngine, SyncEvent};
use services::terminal_manager::{TerminalEvent, TerminalManager};
use std::sync::Arc;
use tauri::{Emitter, Manager, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let data_dir = resolve_data_dir();
    let config_store = Arc::new(ConfigStore::new(data_dir, Box::new(KeyringSecretStore)));
    let initial_cfg = config_store.get_config();

    let builtin_env_service = Arc::new(BuiltinEnvService::new());
    let ssh_manager = SshSessionManager::new(Arc::clone(&config_store));
    let adb_service = AdbService::new(initial_cfg.adb.clone().unwrap_or_default());
    let sync_engine = SyncEngine::new(
        Arc::clone(&config_store),
        Arc::clone(&ssh_manager),
        Arc::clone(&adb_service),
    );
    let terminal_manager = TerminalManager::new(
        Arc::clone(&config_store),
        Arc::clone(&ssh_manager),
        Arc::clone(&builtin_env_service),
        Arc::clone(&adb_service),
    );
    let mac_lookup_service = MacLookupService::new();
    let (local_ssh_session_service, mut local_ssh_rx) = LocalSshSessionService::new();
    let file_browser_service = FileBrowserService::new(
        Arc::clone(&config_store),
        Arc::clone(&ssh_manager),
        Arc::clone(&adb_service),
    );

    let state = AppState {
        config_store: Arc::clone(&config_store),
        adb_service: Arc::clone(&adb_service),
        builtin_env_service,
        ssh_manager: Arc::clone(&ssh_manager),
        sync_engine: Arc::clone(&sync_engine),
        terminal_manager: Arc::clone(&terminal_manager),
        mac_lookup_service: Arc::clone(&mac_lookup_service),
        ssh_config_service: Arc::new(SshConfigService::default()),
        local_ssh_session_service: Arc::new(local_ssh_session_service),
        file_browser_service: Arc::clone(&file_browser_service),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(state)
        .setup(move |app| {
            let handle = app.handle().clone();

            // Start internal service event listeners now that Tauri's Tokio runtime is active
            sync_engine.start_listeners();
            terminal_manager.start_listeners();

            // Forward SSH events
            let h_ssh = handle.clone();
            let mut ssh_rx = ssh_manager.subscribe();
            tauri::async_runtime::spawn(async move {
                while let Ok(evt) = ssh_rx.recv().await {
                    if let SshEvent::StatusChanged(status) = evt {
                        let _ = h_ssh.emit("event:serverStatusChanged", status);
                    }
                }
            });

            // Forward Sync events
            let h_sync = handle.clone();
            let mut sync_rx = sync_engine.subscribe();
            tauri::async_runtime::spawn(async move {
                while let Ok(evt) = sync_rx.recv().await {
                    match evt {
                        SyncEvent::RuntimeChanged(rt) => {
                            let _ = h_sync.emit("event:syncRuntimeChanged", rt);
                        }
                        SyncEvent::LogAppended(entry) => {
                            let _ = h_sync.emit("event:logAppended", entry);
                        }
                    }
                }
            });

            // Forward Terminal events
            let h_term = handle.clone();
            let mut term_rx = terminal_manager.subscribe();
            tauri::async_runtime::spawn(async move {
                while let Ok(evt) = term_rx.recv().await {
                    match evt {
                        TerminalEvent::Data(payload) => {
                            let _ = h_term.emit("event:terminalData", payload);
                        }
                        TerminalEvent::TabChanged(tab) => {
                            let _ = h_term.emit("event:terminalTabChanged", tab);
                        }
                        TerminalEvent::TabClosed(payload) => {
                            let _ = h_term.emit("event:terminalTabClosed", payload);
                        }
                    }
                }
            });

            // Forward local SSH events
            let h_local_ssh = handle.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(event) = local_ssh_rx.recv().await {
                    // Keep one event in flight to the UI thread so bursts stay in the bounded queue.
                    let (delivered, delivery) = tokio::sync::oneshot::channel();
                    let app = h_local_ssh.clone();
                    if h_local_ssh
                        .run_on_main_thread(move || {
                            match event {
                                LocalSshEvent::Data(payload) => {
                                    let _ = app.emit("event:localSshData", payload);
                                }
                                LocalSshEvent::Exited(payload) => {
                                    let _ = app.emit("event:localSshExited", payload);
                                }
                            }
                            let _ = delivered.send(());
                        })
                        .is_err()
                        || delivery.await.is_err()
                    {
                        break;
                    }
                }
            });

            // Forward ADB events
            let h_adb = handle.clone();
            let mut adb_rx = adb_service.subscribe();
            tauri::async_runtime::spawn(async move {
                while let Ok(evt) = adb_rx.recv().await {
                    if let AdbEvent::Status(st) = evt {
                        let _ = h_adb.emit("event:adbStatusChanged", st);
                    }
                }
            });

            // Forward MAC lookup progress
            let h_mac = handle.clone();
            let mut mac_rx = mac_lookup_service.subscribe_progress();
            tauri::async_runtime::spawn(async move {
                while let Ok(progress) = mac_rx.recv().await {
                    let _ = h_mac.emit("event:macLookupProgress", progress);
                }
            });

            // Forward File Browser transfer events
            let h_fb = handle.clone();
            let mut fb_rx = file_browser_service.subscribe();
            tauri::async_runtime::spawn(async move {
                while let Ok(item) = fb_rx.recv().await {
                    let _ = h_fb.emit("event:fbTransferChanged", item);
                }
            });

            // Kick off ADB auto-detection
            let adb_boot = Arc::clone(&adb_service);
            tauri::async_runtime::spawn(async move {
                let _ = adb_boot.detect().await;
            });

            if let Some(win) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                {
                    let _ = win.set_decorations(true);
                    let _ = win.set_title_bar_style(tauri::TitleBarStyle::Overlay);
                }
                if initial_cfg.always_on_top == Some(true) {
                    let _ = win.set_always_on_top(true);
                }
                let _ = win.show();
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let window = window.clone();
                tauri::async_runtime::spawn(async move {
                    let state = window.state::<AppState>();
                    state.local_ssh_session_service.close_all().await;
                    state.file_browser_service.cancel_all();
                    state.adb_service.dispose();
                    state.mac_lookup_service.dispose();
                    state.terminal_manager.dispose_all();
                    state.sync_engine.dispose_all();
                    state.ssh_manager.dispose_all();
                    let _ = window.destroy();
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::adb_get_status,
            commands::adb_detect,
            commands::adb_refresh,
            commands::adb_set_settings,
            commands::app_get_env_info,
            commands::config_get,
            commands::config_set_theme,
            commands::config_set_language,
            commands::config_set_last_selected_server,
            commands::window_set_always_on_top,
            commands::window_toggle_fullscreen,
            commands::config_set_default_terminal_font_size,
            commands::env_get_builtins,
            commands::config_set_builtin_env_visibility,
            commands::app_open_config_dir,
            commands::app_quit,
            commands::config_detect_default_private_key,
            commands::dialog_pick_local_path,
            commands::shell_open_local_folder,
            commands::server_save,
            commands::ssh_config_get_path,
            commands::ssh_config_set_path,
            commands::ssh_config_add_path,
            commands::ssh_config_remove_path,
            commands::ssh_config_list_entries,
            commands::ssh_config_upsert_entry,
            commands::ssh_config_delete_entry,
            commands::ssh_config_import_servers,
            commands::local_ssh_start_session,
            commands::local_ssh_write,
            commands::local_ssh_resize,
            commands::local_ssh_close_session,
            commands::server_delete,
            commands::server_get_statuses,
            commands::server_connect,
            commands::server_cancel_connect,
            commands::server_disconnect,
            commands::sync_save_item,
            commands::sync_delete_item,
            commands::sync_flip_direction,
            commands::sync_get_runtimes,
            commands::sync_start_single,
            commands::sync_cancel_single,
            commands::sync_start_continuous,
            commands::sync_stop_continuous,
            commands::sync_get_logs,
            commands::sync_clear_logs,
            commands::terminal_save_preset,
            commands::terminal_delete_preset,
            commands::terminal_set_default_preset,
            commands::terminal_get_tabs,
            commands::terminal_create_tab,
            commands::terminal_duplicate_tab,
            commands::terminal_rename_tab,
            commands::terminal_write,
            commands::terminal_resize,
            commands::terminal_reconnect_tab,
            commands::terminal_close_tab,
            commands::network_find_ip_by_mac,
            commands::network_cancel_find_mac,
            commands::quick_cmd_save_group,
            commands::quick_cmd_delete_group,
            commands::quick_cmd_toggle_group_collapse,
            commands::quick_cmd_save_item,
            commands::quick_cmd_delete_item,
            commands::quick_cmd_export_to_file,
            commands::quick_cmd_pick_import_file,
            commands::quick_cmd_import_from_file,
            commands::file_browser_resolve_home,
            commands::file_browser_list_dir,
            commands::file_browser_create_dir,
            commands::file_browser_create_file,
            commands::file_browser_rename,
            commands::file_browser_delete,
            commands::file_browser_paste,
            commands::file_browser_read_text,
            commands::file_browser_write_text,
            commands::file_browser_upload,
            commands::file_browser_download,
            commands::file_browser_cancel_transfer,
            commands::file_browser_get_transfers,
            commands::file_browser_clear_finished_transfers,
        ])
        .run(tauri::generate_context!())
        .expect("error while running NexTerm Tauri application");
}
