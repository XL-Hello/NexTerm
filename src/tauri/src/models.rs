use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    System,
    Light,
    Dark,
}

impl Default for ThemeMode {
    fn default() -> Self {
        Self::System
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AppLanguage {
    #[serde(rename = "en")]
    En,
    #[serde(rename = "zh-CN")]
    ZhCn,
}

impl Default for AppLanguage {
    fn default() -> Self {
        Self::ZhCn
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthMethodUsed {
    PrivateKey,
    Password,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ServerConnectionState {
    Disconnected,
    Connecting,
    Connected,
    Interrupted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProfile {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub primary_host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mac_address: Option<String>,
    pub port: u16,
    pub timeout_sec: u32,
    pub username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub private_key_path: Option<String>,
    pub remember_password: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_saved_password: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_connected_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveServerInput {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    pub primary_host: String,
    #[serde(default)]
    pub backup_host: Option<String>,
    #[serde(default)]
    pub mac_address: Option<String>,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    #[serde(default = "default_server_timeout_sec")]
    pub timeout_sec: u32,
    pub username: String,
    #[serde(default)]
    pub private_key_path: Option<String>,
    #[serde(default = "default_remember_password")]
    pub remember_password: bool,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub clear_saved_password: Option<bool>,
}

pub(crate) fn default_ssh_port() -> u16 {
    22
}

pub(crate) fn default_server_timeout_sec() -> u32 {
    3
}

fn default_remember_password() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigPathInfo {
    pub effective_path: String,
    pub default_path: String,
    pub is_custom: bool,
    pub exists: bool,
    #[serde(default)]
    pub saved_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHostEntry {
    pub block_index: usize,
    pub file_version: String,
    pub host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    pub is_managed_compatible: bool,
    pub raw_line_start: usize,
    pub raw_line_end: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSshConfigEntryInput {
    pub original_host: Option<String>,
    pub block_index: Option<usize>,
    pub expected_path: Option<String>,
    pub expected_file_version: Option<String>,
    pub host: String,
    pub host_name: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
    pub preserve_port: Option<bool>,
    pub overwrite_existing: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SshConfigUpsertStatus {
    Saved,
    Conflict,
    VersionChanged,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigUpsertResult {
    pub status: SshConfigUpsertStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry: Option<SshConfigHostEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub existing_entry: Option<SshConfigHostEntry>,
    pub effective_path: String,
    pub file_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalSshSessionMode {
    SavedHost,
    AdhocForm,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSshSessionStartInput {
    pub mode: LocalSshSessionMode,
    pub host: Option<String>,
    pub host_name: Option<String>,
    pub user: Option<String>,
    pub identity_file: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSshSessionInfo {
    pub session_id: String,
    pub command_display: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSshDataEvent {
    pub session_id: String,
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSshExitedEvent {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConnectAttemptError {
    pub host: String,
    pub role: String, // "primary" | "backup"
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerRuntimeStatus {
    pub server_id: String,
    pub state: ServerConnectionState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_host_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_method_used: Option<AuthMethodUsed>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connecting_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub errors: Option<Vec<ServerConnectAttemptError>>,
    pub active_task_count: u32,
    pub suspended_task_count: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub manual_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbDevice {
    pub serial: String,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdbStatus {
    pub enabled: bool,
    pub manual_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detection_error: Option<String>,
    pub devices: Vec<AdbDevice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query_error: Option<String>,
    pub refreshing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SyncEndpoint {
    Local {
        path: String,
    },
    Ssh {
        #[serde(rename = "deviceId")]
        device_id: String,
        path: String,
    },
    Adb {
        #[serde(rename = "deviceId")]
        device_id: String,
        path: String,
    },
}

impl SyncEndpoint {
    pub fn path(&self) -> &str {
        match self {
            SyncEndpoint::Local { path }
            | SyncEndpoint::Ssh { path, .. }
            | SyncEndpoint::Adb { path, .. } => path,
        }
    }

    pub fn kind_str(&self) -> &'static str {
        match self {
            SyncEndpoint::Local { .. } => "local",
            SyncEndpoint::Ssh { .. } => "ssh",
            SyncEndpoint::Adb { .. } => "adb",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEndpoints {
    pub source: SyncEndpoint,
    pub target: SyncEndpoint,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SyncDirection {
    #[serde(rename = "remote-to-local")]
    RemoteToLocal,
    #[serde(rename = "local-to-remote")]
    LocalToRemote,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SyncMode {
    Copy,
    Mirror,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncItem {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoints: Option<SyncEndpoints>,
    pub id: String,
    pub server_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub remote_path: String,
    pub local_path: String,
    pub direction: SyncDirection,
    pub mode: SyncMode,
    pub interval_sec: u32,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSyncItemInput {
    #[serde(default)]
    pub endpoints: Option<SyncEndpoints>,
    #[serde(default)]
    pub id: Option<String>,
    pub server_id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub remote_path: String,
    pub local_path: String,
    pub direction: SyncDirection,
    pub mode: SyncMode,
    pub interval_sec: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SyncTaskPhase {
    #[serde(rename = "idle")]
    Idle,
    #[serde(rename = "running")]
    Running,
    #[serde(rename = "polling-wait")]
    PollingWait,
    #[serde(rename = "suspended")]
    Suspended,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_file: Option<String>,
    pub files_done: u64,
    pub files_total: u64,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub percent: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTaskLastResult {
    pub status: String, // "success" | "error" | "cancelled"
    pub finished_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files_transferred: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_transferred: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTaskRuntime {
    pub item_id: String,
    pub server_id: String,
    pub phase: SyncTaskPhase,
    pub continuous: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<SyncProgress>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_result: Option<SyncTaskLastResult>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Info,
    Warn,
    Error,
    Success,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub id: String,
    pub server_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub task_name: String,
    pub level: LogLevel,
    pub message: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalPreset {
    pub id: String,
    pub server_id: String,
    pub name: String,
    pub remote_path: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTerminalPresetInput {
    #[serde(default)]
    pub id: Option<String>,
    pub server_id: String,
    pub name: String,
    pub remote_path: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalTabStatus {
    Running,
    Exited,
    Interrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalSourceKind {
    Ssh,
    Local,
    Wsl,
    Adb,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalTabInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub id: String,
    pub server_id: String,
    pub source_kind: TerminalSourceKind,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_path: Option<String>,
    pub status: TerminalTabStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTerminalTabInput {
    pub server_id: String,
    #[serde(default)]
    pub source_kind: Option<TerminalSourceKind>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub preset_id: Option<String>,
    #[serde(default)]
    pub remote_path: Option<String>,
    #[serde(default)]
    pub cols: Option<u16>,
    #[serde(default)]
    pub rows: Option<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuiltinEnvKind {
    Local,
    Wsl,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinEnvInfo {
    pub id: String,
    pub name: String,
    pub kind: BuiltinEnvKind,
    pub executable: String,
    pub visible_in_terminal: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QuickCommandScope {
    Global,
    Server,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QuickCommandEnvType {
    All,
    Ssh,
    Local,
    Wsl,
    Adb,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandGroup {
    pub id: String,
    pub name: String,
    pub scope: QuickCommandScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_type: Option<QuickCommandEnvType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collapsed: Option<bool>,
    pub order: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandItem {
    pub id: String,
    pub group_id: String,
    pub name: String,
    pub command: String,
    pub confirm_before_run: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_type: Option<QuickCommandEnvType>,
    pub order: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveQuickCommandGroupInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub scope: QuickCommandScope,
    #[serde(default)]
    pub server_id: Option<String>,
    #[serde(default)]
    pub env_type: Option<QuickCommandEnvType>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveQuickCommandItemInput {
    #[serde(default)]
    pub id: Option<String>,
    pub group_id: String,
    pub name: String,
    pub command: String,
    pub confirm_before_run: bool,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub env_type: Option<QuickCommandEnvType>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeleteQuickCommandGroupMode {
    #[serde(rename = "move-to-default")]
    MoveToDefault,
    #[serde(rename = "delete-commands")]
    DeleteCommands,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandsExportCommand {
    pub name: String,
    pub command: String,
    pub confirm_before_run: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_type: Option<QuickCommandEnvType>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandsExportGroup {
    pub name: String,
    pub scope: QuickCommandScope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_type: Option<QuickCommandEnvType>,
    pub commands: Vec<QuickCommandsExportCommand>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandsExportFile {
    pub schema_version: u32,
    pub app: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    pub exported_at: String,
    pub groups: Vec<QuickCommandsExportGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandExportResult {
    pub file_path: String,
    pub group_count: usize,
    pub command_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandImportPreviewGroup {
    pub name: String,
    pub scope: QuickCommandScope,
    pub command_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandImportPreview {
    pub file_path: String,
    pub group_count: usize,
    pub command_count: usize,
    pub has_server_scoped_groups: bool,
    pub groups: Vec<QuickCommandImportPreviewGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandImportOptions {
    pub file_path: String,
    #[serde(default)]
    pub server_id: Option<String>,
    pub map_server_scope_to: String, // "current" | "global"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommandImportResultWithData {
    pub added_groups: usize,
    pub added_commands: usize,
    pub skipped_commands: usize,
    pub groups: Vec<QuickCommandGroup>,
    pub items: Vec<QuickCommandItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteQuickCommandGroupResult {
    pub groups: Vec<QuickCommandGroup>,
    pub items: Vec<QuickCommandItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfigData {
    #[serde(default)]
    pub servers: Vec<ServerProfile>,
    #[serde(default)]
    pub sync_items: Vec<SyncItem>,
    #[serde(default)]
    pub terminal_presets: Vec<TerminalPreset>,
    #[serde(default)]
    pub quick_command_groups: Vec<QuickCommandGroup>,
    #[serde(default)]
    pub quick_command_items: Vec<QuickCommandItem>,
    #[serde(default)]
    pub theme: ThemeMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<AppLanguage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_selected_server_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub always_on_top: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_terminal_font_size: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adb: Option<AdbSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub builtin_env_visibility: Option<HashMap<String, bool>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_config_path: Option<String>,
    #[serde(default)]
    pub ssh_config_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppEnvInfo {
    pub app_version: String,
    pub platform: String,
    pub tauri_version: String,
    pub backend_runtime: String,
    pub ssh_engine: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickLocalPathOptions {
    pub mode: String, // "directory" | "file" | "any"
    #[serde(default)]
    pub default_path: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult<T = serde_json::Value> {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl<T> ActionResult<T> {
    pub fn ok(data: T) -> Self {
        Self {
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn err(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            data: None,
            error: Some(msg.into()),
        }
    }
}

impl ActionResult<serde_json::Value> {
    pub fn ok_empty() -> Self {
        Self {
            ok: true,
            data: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacLookupMatch {
    pub ip: String,
    pub mac: String,
    pub interface_index: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interface_alias: Option<String>,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacLookupResult {
    pub mac: String,
    pub matches: Vec<MacLookupMatch>,
    pub from_cache: bool,
    pub elapsed_ms: u64,
    pub scanned_hosts: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacLookupProgress {
    pub stage: String, // "cache" | "discover" | "scan" | "done"
    pub message: String,
    pub percent: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scanned: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalDataPayload {
    pub tab_id: String,
    pub server_id: String,
    pub data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalTabClosedPayload {
    pub tab_id: String,
    pub server_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum FileBrowserTarget {
    #[serde(rename_all = "camelCase")]
    Ssh { server_id: String },
    #[serde(rename_all = "camelCase")]
    Adb { serial: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBrowserEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime: i64,
    pub permissions: String,
    pub is_hidden: bool,
    pub is_symlink: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBrowserListResult {
    pub resolved_path: String,
    pub entries: Vec<FileBrowserEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBrowserTextFile {
    pub path: String,
    pub content: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FileBrowserTransferDirection {
    Upload,
    Download,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FileBrowserTransferStatus {
    Running,
    Done,
    Error,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBrowserTransferItem {
    pub id: String,
    pub direction: FileBrowserTransferDirection,
    pub target_kind: String, // "ssh" | "adb"
    pub target_label: String,
    pub name: String,
    pub local_path: String,
    pub remote_path: String,
    pub transferred_bytes: u64,
    pub total_bytes: u64,
    pub progress: u8,
    pub status: FileBrowserTransferStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: i64,
}
