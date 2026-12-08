use crate::models::{
    ActionResult, AdbSettings, AdbStatus, AppConfigData, AppEnvInfo, AppLanguage, BuiltinEnvInfo,
    CreateTerminalTabInput, DeleteQuickCommandGroupMode, DeleteQuickCommandGroupResult,
    FileBrowserListResult, FileBrowserTarget, FileBrowserTextFile, FileBrowserTransferItem,
    LocalSshSessionInfo, LocalSshSessionMode, LocalSshSessionStartInput, LogEntry, MacLookupResult,
    PickLocalPathOptions, QuickCommandExportResult, QuickCommandGroup, QuickCommandImportOptions,
    QuickCommandImportPreview, QuickCommandImportPreviewGroup, QuickCommandImportResultWithData,
    QuickCommandItem, QuickCommandScope, SaveQuickCommandGroupInput, SaveQuickCommandItemInput,
    SaveServerInput, SaveSshConfigEntryInput, SaveSyncItemInput, SaveTerminalPresetInput,
    ServerProfile, ServerRuntimeStatus, SshConfigHostEntry, SshConfigPathInfo,
    SshConfigUpsertResult, SyncItem, SyncTaskRuntime, TerminalPreset, TerminalTabInfo, ThemeMode,
};
use crate::services::adb_service::AdbService;
use crate::services::builtin_env_service::BuiltinEnvService;
use crate::services::config_store::{ConfigStore, SshConfigPaths};
use crate::services::file_browser_service::FileBrowserService;
use crate::services::local_ssh_session_service::LocalSshSessionService;
use crate::services::mac_lookup_service::MacLookupService;
use crate::services::quick_commands::validate_quick_commands_export_file;
use crate::services::ssh_config_service::SshConfigService;
use crate::services::ssh_session_manager::SshSessionManager;
use crate::services::sync_engine::SyncEngine;
use crate::services::terminal_manager::TerminalManager;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_opener::OpenerExt;

pub struct AppState {
    pub config_store: Arc<ConfigStore>,
    pub adb_service: Arc<AdbService>,
    pub builtin_env_service: Arc<BuiltinEnvService>,
    pub ssh_manager: Arc<SshSessionManager>,
    pub sync_engine: Arc<SyncEngine>,
    pub terminal_manager: Arc<TerminalManager>,
    pub mac_lookup_service: Arc<MacLookupService>,
    pub ssh_config_service: Arc<SshConfigService>,
    pub local_ssh_session_service: Arc<LocalSshSessionService>,
    pub file_browser_service: Arc<FileBrowserService>,
}

fn file_path_to_string(fp: FilePath) -> Option<String> {
    match fp {
        FilePath::Path(p) => Some(p.to_string_lossy().to_string()),
        FilePath::Url(u) => u.to_file_path().ok().map(|p| p.to_string_lossy().to_string()),
    }
}

#[tauri::command]
pub fn adb_get_status(state: State<'_, AppState>) -> AdbStatus {
    state.adb_service.get_status()
}

#[tauri::command]
pub async fn adb_detect(state: State<'_, AppState>) -> Result<AdbStatus, String> {
    Ok(state.adb_service.detect().await)
}

#[tauri::command]
pub async fn adb_refresh(state: State<'_, AppState>) -> Result<AdbStatus, String> {
    Ok(state.adb_service.refresh_devices().await)
}

#[tauri::command]
pub async fn adb_set_settings(
    state: State<'_, AppState>,
    settings: AdbSettings,
) -> Result<AdbStatus, String> {
    let next = AdbSettings {
        enabled: settings.enabled,
        manual_path: settings.manual_path.trim().to_string(),
    };
    state.config_store.set_adb_settings(next.clone());
    Ok(state.adb_service.set_settings(next).await)
}

#[tauri::command]
pub fn app_get_env_info(app: AppHandle) -> AppEnvInfo {
    let platform = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    AppEnvInfo {
        app_version: app.package_info().version.to_string(),
        platform: platform.to_string(),
        tauri_version: format!("Tauri {}", tauri::VERSION),
        backend_runtime: "Rust (Native)".to_string(),
        ssh_engine: "russh (Native)".to_string(),
    }
}

#[tauri::command]
pub fn config_get(state: State<'_, AppState>) -> AppConfigData {
    state.config_store.get_config()
}

#[tauri::command]
pub fn config_set_theme(state: State<'_, AppState>, theme: ThemeMode) {
    state.config_store.set_theme(theme);
}

#[tauri::command]
pub fn config_set_language(state: State<'_, AppState>, language: AppLanguage) {
    state.config_store.set_language(language);
}

#[tauri::command]
pub fn config_set_last_selected_server(
    state: State<'_, AppState>,
    server_id: Option<String>,
) {
    state.config_store.set_last_selected_server(server_id);
}

#[tauri::command]
pub fn window_set_always_on_top(
    app: AppHandle,
    state: State<'_, AppState>,
    flag: bool,
) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_always_on_top(flag);
    }
    state.config_store.set_always_on_top(flag);
    flag
}

#[tauri::command]
pub fn window_toggle_fullscreen(app: AppHandle) -> bool {
    if let Some(win) = app.get_webview_window("main") {
        let cur = win.is_fullscreen().unwrap_or(false);
        let next = !cur;
        let _ = win.set_fullscreen(next);
        return next;
    }
    false
}

#[tauri::command]
pub fn config_set_default_terminal_font_size(state: State<'_, AppState>, size: u32) {
    state.config_store.set_default_terminal_font_size(size);
}

#[tauri::command]
pub async fn env_get_builtins(state: State<'_, AppState>) -> Result<Vec<BuiltinEnvInfo>, String> {
    let cfg = state.config_store.get_config();
    Ok(state
        .builtin_env_service
        .discover(cfg.builtin_env_visibility.as_ref())
        .await)
}

#[tauri::command]
pub fn config_set_builtin_env_visibility(
    state: State<'_, AppState>,
    env_id: String,
    visible: bool,
) {
    state
        .config_store
        .set_builtin_env_visibility(env_id, visible);
}

#[tauri::command]
pub fn app_open_config_dir(app: AppHandle, state: State<'_, AppState>) -> ActionResult {
    let base_dir = state.config_store.get_base_dir();
    let _ = std::fs::create_dir_all(&base_dir);
    match app
        .opener()
        .open_path(base_dir.to_string_lossy().to_string(), None::<&str>)
    {
        Ok(_) => ActionResult::ok_empty(),
        Err(e) => ActionResult::err(e.to_string()),
    }
}

#[tauri::command]
pub async fn app_quit(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.local_ssh_session_service.close_all().await;
    state.adb_service.dispose();
    state.mac_lookup_service.dispose();
    state.terminal_manager.dispose_all();
    state.sync_engine.dispose_all();
    state.ssh_manager.dispose_all();
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub fn config_detect_default_private_key(state: State<'_, AppState>) -> Option<String> {
    state.config_store.detect_default_private_key()
}

#[tauri::command]
pub fn ssh_config_get_path(state: State<'_, AppState>) -> Result<SshConfigPathInfo, String> {
    let (custom, saved_paths) = state.config_store.get_ssh_config_paths();
    state
        .ssh_config_service
        .resolve_paths(custom.as_deref(), saved_paths)
}

#[tauri::command]
pub async fn ssh_config_set_path(
    state: State<'_, AppState>,
    path: Option<String>,
) -> Result<SshConfigPathInfo, String> {
    update_ssh_config_paths(&state, move |store| store.set_ssh_config_path(path)).await
}

#[tauri::command]
pub async fn ssh_config_add_path(
    state: State<'_, AppState>,
    path: String,
) -> Result<ActionResult<SshConfigPathInfo>, String> {
    Ok(match update_ssh_config_paths(&state, move |store| store.add_ssh_config_path(path)).await {
        Ok(info) => ActionResult::ok(info),
        Err(error) => ActionResult::err(error),
    })
}

#[tauri::command]
pub async fn ssh_config_remove_path(
    state: State<'_, AppState>,
    path: String,
) -> Result<ActionResult<SshConfigPathInfo>, String> {
    Ok(match update_ssh_config_paths(&state, move |store| store.remove_ssh_config_path(&path)).await {
        Ok(info) => ActionResult::ok(info),
        Err(error) => ActionResult::err(error),
    })
}

async fn update_ssh_config_paths(
    state: &AppState,
    update: impl FnOnce(&ConfigStore) -> Result<SshConfigPaths, String> + Send + 'static,
) -> Result<SshConfigPathInfo, String> {
    let service = Arc::clone(&state.ssh_config_service);
    let store = Arc::clone(&state.config_store);
    tauri::async_runtime::spawn_blocking(move || {
        let (custom, saved_paths) = update(&store)?;
        service.resolve_paths(custom.as_deref(), saved_paths)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn ssh_config_list_entries(
    state: State<'_, AppState>,
) -> Result<Vec<SshConfigHostEntry>, String> {
    let path = ssh_config_get_path(state.clone())?;
    state
        .ssh_config_service
        .list_entries(Path::new(&path.effective_path))
}

#[tauri::command]
pub async fn ssh_config_upsert_entry(
    state: State<'_, AppState>,
    input: SaveSshConfigEntryInput,
) -> Result<SshConfigUpsertResult, String> {
    let service = Arc::clone(&state.ssh_config_service);
    let store = Arc::clone(&state.config_store);
    tauri::async_runtime::spawn_blocking(move || {
        store.with_ssh_config_path(|custom| {
            let path = service.resolve_path(custom)?;
            service.upsert_entry(Path::new(&path.effective_path), input)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn ssh_config_delete_entry(
    state: State<'_, AppState>,
    host: String,
    block_index: Option<usize>,
    expected_file_version: Option<String>,
) -> Result<(), String> {
    let service = Arc::clone(&state.ssh_config_service);
    let store = Arc::clone(&state.config_store);
    tauri::async_runtime::spawn_blocking(move || {
        store.with_ssh_config_path(|custom| {
            let path = service.resolve_path(custom)?;
            service.delete_entry(
                Path::new(&path.effective_path),
                &host,
                block_index,
                expected_file_version.as_deref(),
            )
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn ssh_config_import_servers(
    state: State<'_, AppState>,
    inputs: Vec<SaveServerInput>,
) -> Result<Vec<ServerProfile>, String> {
    state.config_store.import_servers_from_ssh_config(inputs)
}

#[tauri::command]
pub async fn local_ssh_start_session(
    app: AppHandle,
    input: LocalSshSessionStartInput,
) -> Result<LocalSshSessionInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let config = match input.mode {
            LocalSshSessionMode::SavedHost => Some(ssh_config_get_path(state.clone())?),
            LocalSshSessionMode::AdhocForm => None,
        };
        let path = config.as_ref().map(|info| Path::new(&info.effective_path));
        state.local_ssh_session_service.start_session(path, input)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn local_ssh_write(
    state: State<'_, AppState>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    state.local_ssh_session_service.write(&session_id, data).await
}

#[tauri::command]
pub async fn local_ssh_resize(
    state: State<'_, AppState>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state
        .local_ssh_session_service
        .resize(&session_id, cols, rows)
        .await
}

#[tauri::command]
pub async fn local_ssh_close_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    state.local_ssh_session_service.close_session(&session_id).await
}

#[tauri::command]
pub async fn dialog_pick_local_path(
    app: AppHandle,
    options: PickLocalPathOptions,
) -> Result<Option<String>, String> {
    let mut builder = app.dialog().file();
    if let Some(title) = options.title.filter(|s| !s.trim().is_empty()) {
        builder = builder.set_title(title);
    }
    if let Some(def) = options.default_path.filter(|s| !s.trim().is_empty()) {
        let p = Path::new(&def);
        if p.is_dir() {
            builder = builder.set_directory(p);
        } else if let Some(parent) = p.parent() {
            if parent.is_dir() {
                builder = builder.set_directory(parent);
            }
        }
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    if options.mode == "directory" {
        builder.pick_folder(move |fp| {
            let _ = tx.send(fp.and_then(file_path_to_string));
        });
    } else {
        builder.pick_file(move |fp| {
            let _ = tx.send(fp.and_then(file_path_to_string));
        });
    }
    Ok(rx.await.unwrap_or(None))
}

#[tauri::command]
pub fn shell_open_local_folder(app: AppHandle, local_path: String) -> ActionResult {
    let target = local_path.trim();
    if target.is_empty() {
        return ActionResult::err("本地路径不能为空");
    }
    let p = Path::new(target);
    if !p.exists() {
        return ActionResult::err(format!("本地路径不存在: {}", target));
    }
    let res = if p.is_file() {
        app.opener().reveal_item_in_dir(p)
    } else {
        app.opener().open_path(target, None::<&str>)
    };
    match res {
        Ok(_) => ActionResult::ok_empty(),
        Err(e) => ActionResult::err(e.to_string()),
    }
}

#[tauri::command]
pub fn server_save(
    state: State<'_, AppState>,
    input: SaveServerInput,
) -> ActionResult<ServerProfile> {
    match state.config_store.save_server(input) {
        Ok(profile) => ActionResult::ok(profile),
        Err(e) => ActionResult::err(e),
    }
}

#[tauri::command]
pub fn server_delete(state: State<'_, AppState>, server_id: String) -> ActionResult {
    state.ssh_manager.disconnect(&server_id);
    if state.config_store.delete_server(&server_id) {
        ActionResult::ok_empty()
    } else {
        ActionResult::err("未找到要删除的服务器")
    }
}

#[tauri::command]
pub fn server_get_statuses(state: State<'_, AppState>) -> HashMap<String, ServerRuntimeStatus> {
    state.ssh_manager.get_all_statuses()
}

#[tauri::command]
pub async fn server_connect(
    state: State<'_, AppState>,
    server_id: String,
    one_time_password: Option<String>,
) -> Result<ServerRuntimeStatus, String> {
    Ok(state
        .ssh_manager
        .connect(&server_id, one_time_password)
        .await)
}

#[tauri::command]
pub fn server_cancel_connect(state: State<'_, AppState>, server_id: String) {
    state.ssh_manager.cancel_connect(&server_id);
}

#[tauri::command]
pub fn server_disconnect(state: State<'_, AppState>, server_id: String) {
    state.ssh_manager.disconnect(&server_id);
}

#[tauri::command]
pub fn sync_save_item(
    state: State<'_, AppState>,
    input: SaveSyncItemInput,
) -> ActionResult<SyncItem> {
    if let Some(id) = &input.id {
        if state.sync_engine.is_item_locked(id) {
            return ActionResult::err("该同步项正在执行或处于持续同步阶段，请先停止后再编辑配置");
        }
    }
    match state.config_store.save_sync_item(input) {
        Ok(item) => ActionResult::ok(item),
        Err(e) => ActionResult::err(e),
    }
}

#[tauri::command]
pub fn sync_delete_item(state: State<'_, AppState>, item_id: String) -> ActionResult {
    if state.sync_engine.is_item_locked(&item_id) {
        return ActionResult::err("该同步项正在执行或处于持续同步阶段，请先停止后再删除");
    }
    if state.config_store.delete_sync_item(&item_id) {
        ActionResult::ok_empty()
    } else {
        ActionResult::err("未找到指定的同步项")
    }
}

#[tauri::command]
pub fn sync_flip_direction(state: State<'_, AppState>, item_id: String) -> ActionResult<SyncItem> {
    if state.sync_engine.is_item_locked(&item_id) {
        return ActionResult::err("该同步项正在执行或处于持续同步阶段，请先停止后再切换方向");
    }
    match state.config_store.flip_sync_direction(&item_id) {
        Ok(item) => ActionResult::ok(item),
        Err(e) => ActionResult::err(e),
    }
}

#[tauri::command]
pub fn sync_get_runtimes(state: State<'_, AppState>) -> HashMap<String, SyncTaskRuntime> {
    state.sync_engine.get_runtimes()
}

#[tauri::command]
pub fn sync_start_single(state: State<'_, AppState>, item_id: String) -> ActionResult {
    state.sync_engine.start_single_sync(&item_id)
}

#[tauri::command]
pub fn sync_cancel_single(state: State<'_, AppState>, item_id: String) -> ActionResult {
    state.sync_engine.cancel_single_sync(&item_id)
}

#[tauri::command]
pub fn sync_start_continuous(state: State<'_, AppState>, item_id: String) -> ActionResult {
    state.sync_engine.start_continuous_sync(&item_id)
}

#[tauri::command]
pub fn sync_stop_continuous(state: State<'_, AppState>, item_id: String) -> ActionResult {
    state.sync_engine.stop_continuous_sync(&item_id)
}

#[tauri::command]
pub fn sync_get_logs(state: State<'_, AppState>, server_id: Option<String>) -> Vec<LogEntry> {
    state.sync_engine.get_logs(server_id.as_deref())
}

#[tauri::command]
pub fn sync_clear_logs(state: State<'_, AppState>, server_id: Option<String>) {
    state.sync_engine.clear_logs(server_id.as_deref());
}

#[tauri::command]
pub fn terminal_save_preset(
    state: State<'_, AppState>,
    input: SaveTerminalPresetInput,
) -> ActionResult<TerminalPreset> {
    match state.config_store.save_terminal_preset(input) {
        Ok(preset) => ActionResult::ok(preset),
        Err(e) => ActionResult::err(e),
    }
}

#[tauri::command]
pub fn terminal_delete_preset(state: State<'_, AppState>, preset_id: String) -> ActionResult {
    if state.config_store.delete_terminal_preset(&preset_id) {
        ActionResult::ok_empty()
    } else {
        ActionResult::err("未找到指定的终端路径预设")
    }
}

#[tauri::command]
pub fn terminal_set_default_preset(
    state: State<'_, AppState>,
    server_id: String,
    preset_id: Option<String>,
) -> Vec<TerminalPreset> {
    state
        .config_store
        .set_default_terminal_preset(&server_id, preset_id)
}

#[tauri::command]
pub fn terminal_get_tabs(
    state: State<'_, AppState>,
    server_id: Option<String>,
) -> Vec<TerminalTabInfo> {
    state.terminal_manager.get_tabs(server_id.as_deref())
}

#[tauri::command]
pub async fn terminal_create_tab(
    state: State<'_, AppState>,
    input: CreateTerminalTabInput,
) -> Result<ActionResult<TerminalTabInfo>, String> {
    Ok(match state.terminal_manager.create_tab(input).await {
        Ok(tab) => ActionResult::ok(tab),
        Err(e) => ActionResult::err(e),
    })
}

#[tauri::command]
pub async fn terminal_duplicate_tab(
    state: State<'_, AppState>,
    tab_id: String,
) -> Result<ActionResult<TerminalTabInfo>, String> {
    Ok(match state.terminal_manager.duplicate_tab(&tab_id).await {
        Ok(tab) => ActionResult::ok(tab),
        Err(e) => ActionResult::err(e),
    })
}

#[tauri::command]
pub fn terminal_rename_tab(
    state: State<'_, AppState>,
    tab_id: String,
    title: String,
) -> ActionResult {
    match state.terminal_manager.rename_tab(&tab_id, &title) {
        Ok(_) => ActionResult::ok_empty(),
        Err(e) => ActionResult::err(e),
    }
}

#[tauri::command]
pub fn terminal_write(
    state: State<'_, AppState>,
    tab_id: String,
    data: String,
    session_id: Option<String>,
) -> bool {
    match session_id {
        Some(sid) => state.terminal_manager.write_command(&tab_id, &data, &sid),
        None => state.terminal_manager.write(&tab_id, &data),
    }
}

#[tauri::command]
pub fn terminal_resize(state: State<'_, AppState>, tab_id: String, cols: u16, rows: u16) {
    state.terminal_manager.resize(&tab_id, cols, rows);
}

#[tauri::command]
pub async fn terminal_reconnect_tab(
    state: State<'_, AppState>,
    tab_id: String,
) -> Result<ActionResult, String> {
    Ok(match state.terminal_manager.reconnect_tab(&tab_id).await {
        Ok(_) => ActionResult::ok_empty(),
        Err(e) => ActionResult::err(e),
    })
}

#[tauri::command]
pub fn terminal_close_tab(state: State<'_, AppState>, tab_id: String) {
    state.terminal_manager.close_tab(&tab_id);
}

#[tauri::command]
pub async fn network_find_ip_by_mac(
    state: State<'_, AppState>,
    mac: String,
) -> Result<ActionResult<MacLookupResult>, String> {
    Ok(state.mac_lookup_service.find_ip_by_mac(&mac).await)
}

#[tauri::command]
pub fn network_cancel_find_mac(state: State<'_, AppState>) {
    state.mac_lookup_service.cancel();
}

#[tauri::command]
pub fn quick_cmd_save_group(
    state: State<'_, AppState>,
    input: SaveQuickCommandGroupInput,
) -> ActionResult<QuickCommandGroup> {
    match state.config_store.save_quick_command_group(input) {
        Ok(g) => ActionResult::ok(g),
        Err(e) => ActionResult::err(e),
    }
}

#[tauri::command]
pub fn quick_cmd_delete_group(
    state: State<'_, AppState>,
    group_id: String,
    mode: DeleteQuickCommandGroupMode,
) -> ActionResult<DeleteQuickCommandGroupResult> {
    match state
        .config_store
        .delete_quick_command_group(&group_id, mode)
    {
        Ok(res) => ActionResult::ok(res),
        Err(e) => ActionResult::err(e),
    }
}

#[tauri::command]
pub fn quick_cmd_toggle_group_collapse(
    state: State<'_, AppState>,
    group_id: String,
    collapsed: bool,
) {
    state
        .config_store
        .toggle_quick_command_group_collapse(&group_id, collapsed);
}

#[tauri::command]
pub fn quick_cmd_save_item(
    state: State<'_, AppState>,
    input: SaveQuickCommandItemInput,
) -> ActionResult<QuickCommandItem> {
    match state.config_store.save_quick_command_item(input) {
        Ok(item) => ActionResult::ok(item),
        Err(e) => ActionResult::err(e),
    }
}

#[tauri::command]
pub fn quick_cmd_delete_item(state: State<'_, AppState>, item_id: String) -> ActionResult {
    if state.config_store.delete_quick_command_item(&item_id) {
        ActionResult::ok_empty()
    } else {
        ActionResult::err("未找到指定的快捷命令")
    }
}

#[tauri::command]
pub async fn quick_cmd_export_to_file(
    app: AppHandle,
    state: State<'_, AppState>,
    group_ids: Vec<String>,
) -> Result<ActionResult<QuickCommandExportResult>, String> {
    let app_ver = app.package_info().version.to_string();
    let payload = match state
        .config_store
        .build_quick_commands_export(&group_ids, &app_ver)
    {
        Ok(p) => p,
        Err(e) => return Ok(ActionResult::err(e)),
    };

    let date_str = chrono::Local::now().format("%Y%m%d").to_string();
    let default_name = format!("nexterm-quick-commands-{}.json", date_str);

    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("导出快捷命令")
        .set_file_name(&default_name)
        .add_filter("JSON 文件", &["json"])
        .save_file(move |fp| {
            let _ = tx.send(fp.and_then(file_path_to_string));
        });

    let Some(file_path) = rx.await.unwrap_or(None) else {
        return Ok(ActionResult::err("已取消导出"));
    };

    let json = match serde_json::to_string_pretty(&payload) {
        Ok(j) => j,
        Err(e) => return Ok(ActionResult::err(e.to_string())),
    };
    if let Err(e) = std::fs::write(&file_path, json) {
        return Ok(ActionResult::err(e.to_string()));
    }

    let group_count = payload.groups.len();
    let command_count = payload.groups.iter().map(|g| g.commands.len()).sum();
    Ok(ActionResult::ok(QuickCommandExportResult {
        file_path,
        group_count,
        command_count,
    }))
}

#[tauri::command]
pub async fn quick_cmd_pick_import_file(
    app: AppHandle,
) -> Result<ActionResult<QuickCommandImportPreview>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择快捷命令导入文件")
        .add_filter("JSON 文件", &["json"])
        .pick_file(move |fp| {
            let _ = tx.send(fp.and_then(file_path_to_string));
        });

    let Some(file_path) = rx.await.unwrap_or(None) else {
        return Ok(ActionResult::err("已取消导入"));
    };

    let raw = match std::fs::read_to_string(&file_path) {
        Ok(r) => r,
        Err(e) => return Ok(ActionResult::err(e.to_string())),
    };
    let parsed: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return Ok(ActionResult::err("导入文件不是合法的 JSON 格式")),
    };
    let validated = match validate_quick_commands_export_file(&parsed) {
        Ok(v) => v,
        Err(e) => return Ok(ActionResult::err(e)),
    };

    let groups: Vec<QuickCommandImportPreviewGroup> = validated
        .groups
        .iter()
        .map(|g| QuickCommandImportPreviewGroup {
            name: g.name.clone(),
            scope: g.scope,
            command_count: g.commands.len(),
        })
        .collect();
    let command_count = groups.iter().map(|g| g.command_count).sum();
    let has_server_scoped_groups = groups.iter().any(|g| g.scope == QuickCommandScope::Server);

    Ok(ActionResult::ok(QuickCommandImportPreview {
        file_path,
        group_count: groups.len(),
        command_count,
        has_server_scoped_groups,
        groups,
    }))
}

#[tauri::command]
pub fn quick_cmd_import_from_file(
    state: State<'_, AppState>,
    options: QuickCommandImportOptions,
) -> ActionResult<QuickCommandImportResultWithData> {
    let raw = match std::fs::read_to_string(&options.file_path) {
        Ok(r) => r,
        Err(e) => return ActionResult::err(e.to_string()),
    };
    let parsed: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return ActionResult::err("导入文件不是合法的 JSON 格式"),
    };
    let validated = match validate_quick_commands_export_file(&parsed) {
        Ok(v) => v,
        Err(e) => return ActionResult::err(e),
    };
    let data = state.config_store.import_quick_commands_data(
        &validated,
        options.server_id,
        &options.map_server_scope_to,
    );
    ActionResult::ok(data)
}

#[tauri::command]
pub async fn file_browser_resolve_home(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
) -> Result<ActionResult<String>, String> {
    Ok(match state.file_browser_service.resolve_home(&target).await {
        Ok(p) => ActionResult::ok(p),
        Err(e) => ActionResult::err(e),
    })
}

#[tauri::command]
pub async fn file_browser_list_dir(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
    path: String,
) -> Result<ActionResult<FileBrowserListResult>, String> {
    Ok(
        match state.file_browser_service.list_dir(&target, &path).await {
            Ok(res) => ActionResult::ok(res),
            Err(e) => ActionResult::err(e),
        },
    )
}

#[tauri::command]
pub async fn file_browser_create_dir(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
    parent_path: String,
    name: String,
) -> Result<ActionResult, String> {
    Ok(
        match state
            .file_browser_service
            .create_dir(&target, &parent_path, &name)
            .await
        {
            Ok(()) => ActionResult::ok_empty(),
            Err(e) => ActionResult::err(e),
        },
    )
}

#[tauri::command]
pub async fn file_browser_create_file(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
    parent_path: String,
    name: String,
) -> Result<ActionResult, String> {
    Ok(
        match state
            .file_browser_service
            .create_file(&target, &parent_path, &name)
            .await
        {
            Ok(()) => ActionResult::ok_empty(),
            Err(e) => ActionResult::err(e),
        },
    )
}

#[tauri::command]
pub async fn file_browser_rename(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
    path: String,
    new_name: String,
) -> Result<ActionResult, String> {
    Ok(
        match state
            .file_browser_service
            .rename(&target, &path, &new_name)
            .await
        {
            Ok(()) => ActionResult::ok_empty(),
            Err(e) => ActionResult::err(e),
        },
    )
}

#[tauri::command]
pub async fn file_browser_delete(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
    paths: Vec<String>,
) -> Result<ActionResult, String> {
    Ok(
        match state.file_browser_service.delete(&target, &paths).await {
            Ok(()) => ActionResult::ok_empty(),
            Err(e) => ActionResult::err(e),
        },
    )
}

#[tauri::command]
pub async fn file_browser_paste(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
    source_paths: Vec<String>,
    dest_dir: String,
    mode: String,
) -> Result<ActionResult<usize>, String> {
    Ok(
        match state
            .file_browser_service
            .paste(&target, &source_paths, &dest_dir, &mode)
            .await
        {
            Ok(n) => ActionResult::ok(n),
            Err(e) => ActionResult::err(e),
        },
    )
}

#[tauri::command]
pub async fn file_browser_read_text(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
    path: String,
) -> Result<ActionResult<FileBrowserTextFile>, String> {
    Ok(
        match state.file_browser_service.read_text(&target, &path).await {
            Ok(file) => ActionResult::ok(file),
            Err(e) => ActionResult::err(e),
        },
    )
}

#[tauri::command]
pub async fn file_browser_write_text(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
    path: String,
    content: String,
) -> Result<ActionResult, String> {
    Ok(
        match state
            .file_browser_service
            .write_text(&target, &path, &content)
            .await
        {
            Ok(()) => ActionResult::ok_empty(),
            Err(e) => ActionResult::err(e),
        },
    )
}

#[tauri::command]
pub async fn file_browser_upload(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
    local_paths: Vec<String>,
    remote_dir: String,
) -> Result<ActionResult<Vec<FileBrowserTransferItem>>, String> {
    Ok(
        match state
            .file_browser_service
            .upload(target, local_paths, remote_dir)
            .await
        {
            Ok(items) => ActionResult::ok(items),
            Err(e) => ActionResult::err(e),
        },
    )
}

#[tauri::command]
pub async fn file_browser_download(
    state: State<'_, AppState>,
    target: FileBrowserTarget,
    remote_paths: Vec<String>,
    local_dir: String,
) -> Result<ActionResult<Vec<FileBrowserTransferItem>>, String> {
    Ok(
        match state
            .file_browser_service
            .download(target, remote_paths, local_dir)
            .await
        {
            Ok(items) => ActionResult::ok(items),
            Err(e) => ActionResult::err(e),
        },
    )
}

#[tauri::command]
pub fn file_browser_cancel_transfer(
    state: State<'_, AppState>,
    transfer_id: String,
) -> ActionResult {
    match state.file_browser_service.cancel_transfer(&transfer_id) {
        Ok(()) => ActionResult::ok_empty(),
        Err(e) => ActionResult::err(e),
    }
}

#[tauri::command]
pub fn file_browser_get_transfers(state: State<'_, AppState>) -> Vec<FileBrowserTransferItem> {
    state.file_browser_service.get_transfers()
}

#[tauri::command]
pub fn file_browser_clear_finished_transfers(state: State<'_, AppState>) {
    state.file_browser_service.clear_finished_transfers();
}
