use crate::models::{
    default_server_timeout_sec, default_ssh_port, AdbSettings, AppConfigData, AppLanguage,
    DeleteQuickCommandGroupMode, DeleteQuickCommandGroupResult, QuickCommandEnvType,
    QuickCommandGroup, QuickCommandImportResultWithData, QuickCommandItem, QuickCommandScope,
    QuickCommandsExportCommand, QuickCommandsExportFile, QuickCommandsExportGroup,
    SaveQuickCommandGroupInput, SaveQuickCommandItemInput, SaveServerInput, SaveSyncItemInput,
    SaveTerminalPresetInput, ServerProfile, SyncDirection, SyncEndpoints, SyncItem,
    TerminalPreset, ThemeMode,
};
use crate::services::path_safety::{
    sync_uses_ssh, validate_endpoints_safety, validate_sync_item_safety,
};
use crate::services::quick_commands::{
    DEFAULT_QUICK_COMMAND_GROUP_ID, DEFAULT_QUICK_COMMAND_GROUP_NAME,
};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use uuid::Uuid;

const CONFIG_FILENAME: &str = "nexterm-config.json";
const DEFAULT_TERMINAL_FONT_SIZE: u32 = 14;
const MIN_TERMINAL_FONT_SIZE: u32 = 10;
const MAX_TERMINAL_FONT_SIZE: u32 = 22;
const KEYRING_SERVICE: &str = "com.nexterm.workbench";

pub trait SecretStore: Send + Sync {
    fn get_password(&self, server_id: &str) -> Option<String>;
    fn set_password(&self, server_id: &str, password: &str) -> Result<(), String>;
    fn delete_password(&self, server_id: &str);
    fn has_password(&self, server_id: &str) -> bool {
        self.get_password(server_id)
            .map(|p| !p.is_empty())
            .unwrap_or(false)
    }
}

pub struct KeyringSecretStore;

impl SecretStore for KeyringSecretStore {
    fn get_password(&self, server_id: &str) -> Option<String> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, server_id).ok()?;
        entry.get_password().ok().filter(|p| !p.is_empty())
    }

    fn set_password(&self, server_id: &str, password: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, server_id)
            .map_err(|e| format!("无法访问系统凭据库: {}", e))?;
        entry
            .set_password(password)
            .map_err(|e| format!("保存密码到系统凭据库失败: {}", e))
    }

    fn delete_password(&self, server_id: &str) {
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, server_id) {
            let _ = entry.delete_credential();
        }
    }
}

pub struct MemorySecretStore {
    map: RwLock<HashMap<String, String>>,
}

impl MemorySecretStore {
    pub fn new() -> Self {
        Self {
            map: RwLock::new(HashMap::new()),
        }
    }
}

impl SecretStore for MemorySecretStore {
    fn get_password(&self, server_id: &str) -> Option<String> {
        self.map.read().ok()?.get(server_id).cloned()
    }

    fn set_password(&self, server_id: &str, password: &str) -> Result<(), String> {
        self.map
            .write()
            .map_err(|_| "lock poisoned".to_string())?
            .insert(server_id.to_string(), password.to_string());
        Ok(())
    }

    fn delete_password(&self, server_id: &str) {
        if let Ok(mut guard) = self.map.write() {
            guard.remove(server_id);
        }
    }
}

fn clamp_font_size(size: u32) -> u32 {
    size.clamp(MIN_TERMINAL_FONT_SIZE, MAX_TERMINAL_FONT_SIZE)
}

fn create_default_quick_command_group() -> QuickCommandGroup {
    QuickCommandGroup {
        id: DEFAULT_QUICK_COMMAND_GROUP_ID.to_string(),
        name: DEFAULT_QUICK_COMMAND_GROUP_NAME.to_string(),
        scope: QuickCommandScope::Global,
        server_id: None,
        env_type: Some(QuickCommandEnvType::All),
        collapsed: Some(false),
        order: 0,
    }
}

fn default_config() -> AppConfigData {
    AppConfigData {
        servers: Vec::new(),
        sync_items: Vec::new(),
        terminal_presets: Vec::new(),
        quick_command_groups: vec![create_default_quick_command_group()],
        quick_command_items: Vec::new(),
        theme: ThemeMode::System,
        language: Some(AppLanguage::ZhCn),
        last_selected_server_id: None,
        always_on_top: Some(false),
        default_terminal_font_size: Some(DEFAULT_TERMINAL_FONT_SIZE),
        adb: Some(AdbSettings::default()),
        builtin_env_visibility: Some(HashMap::new()),
        ssh_config_path: None,
        ssh_config_paths: Vec::new(),
    }
}

fn ensure_default_group(config: &mut AppConfigData) {
    if !config
        .quick_command_groups
        .iter()
        .any(|g| g.id == DEFAULT_QUICK_COMMAND_GROUP_ID)
    {
        config
            .quick_command_groups
            .insert(0, create_default_quick_command_group());
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn trimmed_option(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn ssh_config_path_key(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        use std::path::Component;

        let path = if path.is_absolute() {
            path
        } else {
            std::env::current_dir().map_or(path.clone(), |cwd| cwd.join(&path))
        };
        let mut normalized = PathBuf::new();
        for component in path.components() {
            match component {
                Component::CurDir => {}
                Component::ParentDir if normalized.file_name().is_some() => {
                    normalized.pop();
                }
                Component::ParentDir if normalized.has_root() => {}
                _ => normalized.push(component),
            }
        }
        let normalized = super::path_safety::normalize_path_for_compare(
            &normalized.to_string_lossy(),
            true,
        );
        if let Some(unc) = normalized.strip_prefix(r"\\?\unc\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(drive_path) = normalized.strip_prefix(r"\\?\") {
            if drive_path.as_bytes().get(1) == Some(&b':') {
                return PathBuf::from(drive_path);
            }
        }
        PathBuf::from(normalized)
    }
    #[cfg(not(windows))]
    path
}

fn custom_ssh_config_path(path: Option<&str>, default_key: Option<&Path>) -> Option<String> {
    trimmed_option(path).filter(|value| {
        let key = ssh_config_path_key(super::expand_home_path(value));
        Some(key.as_path()) != default_key
    })
}

fn select_ssh_config_path(config: &mut AppConfigData, path: Option<String>) {
    config.ssh_config_path = path.map(|path| {
        let key = ssh_config_path_key(super::expand_home_path(&path));
        if let Some(saved) = config
            .ssh_config_paths
            .iter()
            .find(|saved| ssh_config_path_key(super::expand_home_path(saved)) == key)
        {
            return saved.clone();
        }
        config.ssh_config_paths.push(path.clone());
        path
    });
}

pub type SshConfigPaths = (Option<String>, Vec<String>);

fn server_profile(input: &SaveServerInput, id: String) -> Result<ServerProfile, String> {
    let primary_host = input.primary_host.trim();
    let username = input.username.trim();
    if primary_host.is_empty() {
        return Err("主地址不能为空".to_string());
    }
    if username.is_empty() {
        return Err("用户名不能为空".to_string());
    }
    Ok(ServerProfile {
        id,
        name: trimmed_option(input.name.as_deref()),
        primary_host: primary_host.to_owned(),
        backup_host: trimmed_option(input.backup_host.as_deref()),
        mac_address: trimmed_option(input.mac_address.as_deref()),
        port: if input.port == 0 {
            default_ssh_port()
        } else {
            input.port
        },
        timeout_sec: input.timeout_sec.clamp(2, 120),
        username: username.to_owned(),
        private_key_path: trimmed_option(input.private_key_path.as_deref()),
        remember_password: input.remember_password,
        has_saved_password: Some(false),
        last_connected_at: None,
    })
}

pub struct ConfigStore {
    base_dir: PathBuf,
    secrets: Box<dyn SecretStore>,
    data: RwLock<AppConfigData>,
}

impl ConfigStore {
    pub fn new(base_dir: PathBuf, secrets: Box<dyn SecretStore>) -> Self {
        let _ = fs::create_dir_all(&base_dir);
        let config_path = base_dir.join(CONFIG_FILENAME);
        let mut loaded = fs::read_to_string(&config_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<AppConfigData>(&raw).ok())
            .unwrap_or_else(default_config);

        ensure_default_group(&mut loaded);
        if loaded.default_terminal_font_size.is_none() {
            loaded.default_terminal_font_size = Some(DEFAULT_TERMINAL_FONT_SIZE);
        } else if let Some(sz) = loaded.default_terminal_font_size {
            loaded.default_terminal_font_size = Some(clamp_font_size(sz));
        }
        if loaded.adb.is_none() {
            loaded.adb = Some(AdbSettings::default());
        }
        if loaded.builtin_env_visibility.is_none() {
            loaded.builtin_env_visibility = Some(HashMap::new());
        }
        let default_key = super::default_ssh_config_path().map(ssh_config_path_key);
        let mut seen = HashSet::new();
        loaded.ssh_config_paths = loaded
            .ssh_config_paths
            .iter()
            .filter_map(|path| custom_ssh_config_path(Some(path), default_key.as_deref()))
            .filter(|path| seen.insert(ssh_config_path_key(super::expand_home_path(path))))
            .collect();
        let selected = custom_ssh_config_path(loaded.ssh_config_path.as_deref(), default_key.as_deref());
        select_ssh_config_path(&mut loaded, selected);

        Self {
            base_dir,
            secrets,
            data: RwLock::new(loaded),
        }
    }

    pub fn get_base_dir(&self) -> PathBuf {
        self.base_dir.clone()
    }

    fn try_persist_locked(&self, cfg: &AppConfigData) -> Result<(), String> {
        let target = self.base_dir.join(CONFIG_FILENAME);
        let json = serde_json::to_vec_pretty(cfg).map_err(|error| error.to_string())?;
        super::write_atomic(&target, &json)
            .map_err(|error| format!("Could not save {}: {error}", target.display()))
    }

    fn persist_locked(&self, cfg: &AppConfigData) {
        let _ = self.try_persist_locked(cfg);
    }

    pub fn get_ssh_config_paths(&self) -> SshConfigPaths {
        let cfg = self.data.read().unwrap();
        (cfg.ssh_config_path.clone(), cfg.ssh_config_paths.clone())
    }

    pub fn with_ssh_config_path<T>(&self, operation: impl FnOnce(Option<&str>) -> T) -> T {
        let config = self.data.read().unwrap();
        operation(config.ssh_config_path.as_deref())
    }

    pub fn set_ssh_config_path(&self, path: Option<String>) -> Result<SshConfigPaths, String> {
        self.update_ssh_config_paths(|updated, default_key| {
            let path = custom_ssh_config_path(path.as_deref(), Some(default_key));
            select_ssh_config_path(updated, path);
        })
    }

    pub fn add_ssh_config_path(&self, path: String) -> Result<SshConfigPaths, String> {
        if path.trim().is_empty() {
            return Err("SSH config path is empty".into());
        }
        self.set_ssh_config_path(Some(path))
    }

    pub fn remove_ssh_config_path(&self, path: &str) -> Result<SshConfigPaths, String> {
        let key = ssh_config_path_key(super::expand_home_path(path.trim()));
        self.update_ssh_config_paths(|updated, _| {
            let matches = |saved: &str| ssh_config_path_key(super::expand_home_path(saved)) == key;
            updated.ssh_config_paths.retain(|saved| !matches(saved));
            if updated.ssh_config_path.as_deref().is_some_and(matches) {
                updated.ssh_config_path = None;
            }
        })
    }

    fn update_ssh_config_paths(
        &self,
        update: impl FnOnce(&mut AppConfigData, &Path),
    ) -> Result<SshConfigPaths, String> {
        let default_key = super::default_ssh_config_path()
            .map(ssh_config_path_key)
            .ok_or_else(|| "Could not locate the home directory".to_string())?;
        let mut cfg = self.data.write().unwrap();
        let mut updated = cfg.clone();
        update(&mut updated, &default_key);
        self.try_persist_locked(&updated)?;
        *cfg = updated;
        Ok((cfg.ssh_config_path.clone(), cfg.ssh_config_paths.clone()))
    }

    pub fn get_config(&self) -> AppConfigData {
        let mut cfg = self.data.read().unwrap().clone();
        for srv in &mut cfg.servers {
            srv.has_saved_password = Some(self.secrets.has_password(&srv.id));
        }
        cfg
    }

    pub fn get_server(&self, server_id: &str) -> Option<ServerProfile> {
        let cfg = self.data.read().unwrap();
        cfg.servers.iter().find(|s| s.id == server_id).map(|s| {
            let mut copy = s.clone();
            copy.has_saved_password = Some(self.secrets.has_password(&copy.id));
            copy
        })
    }

    pub fn get_server_password(&self, server_id: &str) -> Option<String> {
        self.secrets.get_password(server_id)
    }

    pub fn mark_server_connected(&self, server_id: &str) {
        let mut cfg = self.data.write().unwrap();
        if let Some(srv) = cfg.servers.iter_mut().find(|s| s.id == server_id) {
            srv.last_connected_at = Some(now_ms());
            self.persist_locked(&cfg);
        }
    }

    pub fn set_theme(&self, theme: ThemeMode) {
        let mut cfg = self.data.write().unwrap();
        cfg.theme = theme;
        self.persist_locked(&cfg);
    }

    pub fn set_language(&self, language: AppLanguage) {
        let mut cfg = self.data.write().unwrap();
        cfg.language = Some(language);
        self.persist_locked(&cfg);
    }

    pub fn set_last_selected_server(&self, server_id: Option<String>) {
        let mut cfg = self.data.write().unwrap();
        cfg.last_selected_server_id = server_id;
        self.persist_locked(&cfg);
    }

    pub fn set_always_on_top(&self, flag: bool) {
        let mut cfg = self.data.write().unwrap();
        cfg.always_on_top = Some(flag);
        self.persist_locked(&cfg);
    }

    pub fn set_default_terminal_font_size(&self, size: u32) {
        let mut cfg = self.data.write().unwrap();
        cfg.default_terminal_font_size = Some(clamp_font_size(size));
        self.persist_locked(&cfg);
    }

    pub fn set_adb_settings(&self, settings: AdbSettings) {
        let mut cfg = self.data.write().unwrap();
        cfg.adb = Some(settings);
        self.persist_locked(&cfg);
    }

    pub fn set_builtin_env_visibility(&self, env_id: String, visible: bool) {
        let mut cfg = self.data.write().unwrap();
        cfg.builtin_env_visibility
            .get_or_insert_with(HashMap::new)
            .insert(env_id, visible);
        self.persist_locked(&cfg);
    }

    pub fn detect_default_private_key(&self) -> Option<String> {
        let home = dirs::home_dir()?;
        let ssh_dir = home.join(".ssh");
        for name in ["id_ed25519", "id_rsa", "id_ecdsa"] {
            let candidate = ssh_dir.join(name);
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
        None
    }

    pub fn save_server(&self, input: SaveServerInput) -> Result<ServerProfile, String> {
        let id = input
            .id
            .as_ref()
            .filter(|s| !s.trim().is_empty())
            .cloned()
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let mut profile = server_profile(&input, id)?;
        let id = &profile.id;
        let mut cfg = self.data.write().unwrap();

        if input.clear_saved_password == Some(true) || !input.remember_password {
            self.secrets.delete_password(id);
        } else if let Some(pwd) = &input.password {
            if !pwd.is_empty() {
                self.secrets.set_password(id, pwd)?;
            }
        }
        profile.has_saved_password = Some(self.secrets.has_password(id));
        if let Some(slot) = cfg.servers.iter_mut().find(|s| s.id == *id) {
            profile.last_connected_at = slot.last_connected_at;
            *slot = profile.clone();
        } else {
            cfg.servers.push(profile.clone());
        }
        self.persist_locked(&cfg);
        Ok(profile)
    }

    pub fn import_servers_from_ssh_config(
        &self,
        inputs: Vec<SaveServerInput>,
    ) -> Result<Vec<ServerProfile>, String> {
        let mut profiles = Vec::with_capacity(inputs.len());
        for mut input in inputs {
            if input.timeout_sec == 0 {
                input.timeout_sec = default_server_timeout_sec();
            }
            profiles.push(server_profile(&input, Uuid::new_v4().to_string())?);
        }
        if !profiles.is_empty() {
            let mut cfg = self.data.write().unwrap();
            let mut updated = cfg.clone();
            updated.servers.extend(profiles.iter().cloned());
            self.try_persist_locked(&updated)?;
            *cfg = updated;
        }
        Ok(profiles)
    }

    pub fn delete_server(&self, server_id: &str) -> bool {
        let mut cfg = self.data.write().unwrap();
        let before = cfg.servers.len();
        cfg.servers.retain(|s| s.id != server_id);
        if cfg.servers.len() == before {
            return false;
        }
        self.secrets.delete_password(server_id);
        cfg.sync_items.retain(|i| !sync_uses_ssh(i, server_id) && i.server_id != server_id);
        cfg.terminal_presets.retain(|p| p.server_id != server_id);
        if cfg.last_selected_server_id.as_deref() == Some(server_id) {
            cfg.last_selected_server_id = cfg.servers.first().map(|s| s.id.clone());
        }
        self.persist_locked(&cfg);
        true
    }

    pub fn get_sync_item(&self, item_id: &str) -> Option<SyncItem> {
        let cfg = self.data.read().unwrap();
        cfg.sync_items.iter().find(|i| i.id == item_id).cloned()
    }

    pub fn save_sync_item(&self, input: SaveSyncItemInput) -> Result<SyncItem, String> {
        let safety = if let Some(ep) = &input.endpoints {
            validate_endpoints_safety(ep, input.mode)
        } else {
            validate_sync_item_safety(
                input.direction,
                input.mode,
                &input.remote_path,
                &input.local_path,
            )
        };
        if safety.blocked {
            return Err(safety.reason.unwrap_or_else(|| "路径安全校验未通过".to_string()));
        }

        let mut cfg = self.data.write().unwrap();
        let now = now_ms();
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let created_at = cfg
            .sync_items
            .iter()
            .find(|i| i.id == id)
            .map(|i| i.created_at)
            .unwrap_or(now);

        let item = SyncItem {
            endpoints: input.endpoints,
            id: id.clone(),
            server_id: input.server_id,
            name: input
                .name
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            remote_path: input.remote_path.trim().to_string(),
            local_path: input.local_path.trim().to_string(),
            direction: input.direction,
            mode: input.mode,
            interval_sec: input.interval_sec.max(1),
            created_at,
            updated_at: now,
        };

        if let Some(slot) = cfg.sync_items.iter_mut().find(|i| i.id == id) {
            *slot = item.clone();
        } else {
            cfg.sync_items.push(item.clone());
        }
        self.persist_locked(&cfg);
        Ok(item)
    }

    pub fn delete_sync_item(&self, item_id: &str) -> bool {
        let mut cfg = self.data.write().unwrap();
        let before = cfg.sync_items.len();
        cfg.sync_items.retain(|i| i.id != item_id);
        if cfg.sync_items.len() == before {
            return false;
        }
        self.persist_locked(&cfg);
        true
    }

    pub fn flip_sync_direction(&self, item_id: &str) -> Result<SyncItem, String> {
        let mut cfg = self.data.write().unwrap();
        let idx = cfg
            .sync_items
            .iter()
            .position(|i| i.id == item_id)
            .ok_or_else(|| "未找到指定的同步项".to_string())?;

        let mut candidate = cfg.sync_items[idx].clone();
        if let Some(ep) = &candidate.endpoints {
            let flipped = SyncEndpoints {
                source: ep.target.clone(),
                target: ep.source.clone(),
            };
            let check = validate_endpoints_safety(&flipped, candidate.mode);
            if check.blocked {
                return Err(check.reason.unwrap_or_else(|| "切换方向后触发高危路径拦截".to_string()));
            }
            candidate.endpoints = Some(flipped);
            candidate.direction = match candidate.direction {
                SyncDirection::RemoteToLocal => SyncDirection::LocalToRemote,
                SyncDirection::LocalToRemote => SyncDirection::RemoteToLocal,
            };
        } else {
            let next_dir = match candidate.direction {
                SyncDirection::RemoteToLocal => SyncDirection::LocalToRemote,
                SyncDirection::LocalToRemote => SyncDirection::RemoteToLocal,
            };
            let check = validate_sync_item_safety(
                next_dir,
                candidate.mode,
                &candidate.remote_path,
                &candidate.local_path,
            );
            if check.blocked {
                return Err(check.reason.unwrap_or_else(|| "切换方向后触发高危路径拦截".to_string()));
            }
            candidate.direction = next_dir;
        }
        candidate.updated_at = now_ms();
        cfg.sync_items[idx] = candidate.clone();
        self.persist_locked(&cfg);
        Ok(candidate)
    }

    pub fn save_terminal_preset(&self, input: SaveTerminalPresetInput) -> Result<TerminalPreset, String> {
        let name = input.name.trim().to_string();
        let remote_path = input.remote_path.trim().to_string();
        if name.is_empty() || remote_path.is_empty() {
            return Err("预设名称与路径不能为空".to_string());
        }

        let mut cfg = self.data.write().unwrap();
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        if input.is_default {
            for p in &mut cfg.terminal_presets {
                if p.server_id == input.server_id {
                    p.is_default = false;
                }
            }
        }

        let preset = TerminalPreset {
            id: id.clone(),
            server_id: input.server_id,
            name,
            remote_path,
            is_default: input.is_default,
        };

        if let Some(slot) = cfg.terminal_presets.iter_mut().find(|p| p.id == id) {
            *slot = preset.clone();
        } else {
            cfg.terminal_presets.push(preset.clone());
        }
        self.persist_locked(&cfg);
        Ok(preset)
    }

    pub fn delete_terminal_preset(&self, preset_id: &str) -> bool {
        let mut cfg = self.data.write().unwrap();
        let before = cfg.terminal_presets.len();
        cfg.terminal_presets.retain(|p| p.id != preset_id);
        if cfg.terminal_presets.len() == before {
            return false;
        }
        self.persist_locked(&cfg);
        true
    }

    pub fn set_default_terminal_preset(
        &self,
        server_id: &str,
        preset_id: Option<String>,
    ) -> Vec<TerminalPreset> {
        let mut cfg = self.data.write().unwrap();
        for p in &mut cfg.terminal_presets {
            if p.server_id == server_id {
                p.is_default = preset_id.as_deref() == Some(p.id.as_str());
            }
        }
        self.persist_locked(&cfg);
        cfg.terminal_presets
            .iter()
            .filter(|p| p.server_id == server_id)
            .cloned()
            .collect()
    }

    pub fn save_quick_command_group(
        &self,
        input: SaveQuickCommandGroupInput,
    ) -> Result<QuickCommandGroup, String> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err("分组名称不能为空".to_string());
        }
        if input.scope == QuickCommandScope::Server
            && input
                .server_id
                .as_deref()
                .map(|s| s.trim().is_empty())
                .unwrap_or(true)
        {
            return Err("服务器专属分组必须绑定服务器".to_string());
        }

        let mut cfg = self.data.write().unwrap();
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let existing = cfg.quick_command_groups.iter().find(|g| g.id == id).cloned();
        let order = existing
            .as_ref()
            .map(|g| g.order)
            .unwrap_or_else(|| {
                cfg.quick_command_groups
                    .iter()
                    .map(|g| g.order)
                    .max()
                    .unwrap_or(0)
                    + 1
            });

        let group = QuickCommandGroup {
            id: id.clone(),
            name,
            scope: input.scope,
            server_id: if input.scope == QuickCommandScope::Server {
                input.server_id
            } else {
                None
            },
            env_type: input.env_type.or(Some(QuickCommandEnvType::All)),
            collapsed: existing.and_then(|g| g.collapsed).or(Some(false)),
            order,
        };

        if let Some(slot) = cfg.quick_command_groups.iter_mut().find(|g| g.id == id) {
            *slot = group.clone();
        } else {
            cfg.quick_command_groups.push(group.clone());
        }
        self.persist_locked(&cfg);
        Ok(group)
    }

    pub fn delete_quick_command_group(
        &self,
        group_id: &str,
        mode: DeleteQuickCommandGroupMode,
    ) -> Result<DeleteQuickCommandGroupResult, String> {
        if group_id == DEFAULT_QUICK_COMMAND_GROUP_ID {
            return Err("默认分组不允许删除".to_string());
        }
        let mut cfg = self.data.write().unwrap();
        let before = cfg.quick_command_groups.len();
        cfg.quick_command_groups.retain(|g| g.id != group_id);
        if cfg.quick_command_groups.len() == before {
            return Err("未找到指定的快捷命令分组".to_string());
        }
        ensure_default_group(&mut cfg);

        match mode {
            DeleteQuickCommandGroupMode::MoveToDefault => {
                for item in &mut cfg.quick_command_items {
                    if item.group_id == group_id {
                        item.group_id = DEFAULT_QUICK_COMMAND_GROUP_ID.to_string();
                    }
                }
            }
            DeleteQuickCommandGroupMode::DeleteCommands => {
                cfg.quick_command_items.retain(|i| i.group_id != group_id);
            }
        }
        self.persist_locked(&cfg);
        Ok(DeleteQuickCommandGroupResult {
            groups: cfg.quick_command_groups.clone(),
            items: cfg.quick_command_items.clone(),
        })
    }

    pub fn toggle_quick_command_group_collapse(&self, group_id: &str, collapsed: bool) {
        let mut cfg = self.data.write().unwrap();
        if let Some(g) = cfg.quick_command_groups.iter_mut().find(|g| g.id == group_id) {
            g.collapsed = Some(collapsed);
            self.persist_locked(&cfg);
        }
    }

    pub fn save_quick_command_item(
        &self,
        input: SaveQuickCommandItemInput,
    ) -> Result<QuickCommandItem, String> {
        let name = input.name.trim().to_string();
        if name.is_empty() || input.command.trim().is_empty() {
            return Err("命令名称与内容不能为空".to_string());
        }
        let mut cfg = self.data.write().unwrap();
        if !cfg
            .quick_command_groups
            .iter()
            .any(|g| g.id == input.group_id)
        {
            return Err("指定的分组不存在".to_string());
        }

        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let order = cfg
            .quick_command_items
            .iter()
            .find(|i| i.id == id)
            .map(|i| i.order)
            .unwrap_or_else(|| {
                cfg.quick_command_items
                    .iter()
                    .filter(|i| i.group_id == input.group_id)
                    .map(|i| i.order)
                    .max()
                    .unwrap_or(-1)
                    + 1
            });

        let item = QuickCommandItem {
            id: id.clone(),
            group_id: input.group_id,
            name,
            command: input.command,
            confirm_before_run: input.confirm_before_run,
            description: input
                .description
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            env_type: input.env_type,
            order,
        };

        if let Some(slot) = cfg.quick_command_items.iter_mut().find(|i| i.id == id) {
            *slot = item.clone();
        } else {
            cfg.quick_command_items.push(item.clone());
        }
        self.persist_locked(&cfg);
        Ok(item)
    }

    pub fn delete_quick_command_item(&self, item_id: &str) -> bool {
        let mut cfg = self.data.write().unwrap();
        let before = cfg.quick_command_items.len();
        cfg.quick_command_items.retain(|i| i.id != item_id);
        if cfg.quick_command_items.len() == before {
            return false;
        }
        self.persist_locked(&cfg);
        true
    }

    pub fn build_quick_commands_export(
        &self,
        group_ids: &[String],
        app_version: &str,
    ) -> Result<QuickCommandsExportFile, String> {
        let cfg = self.data.read().unwrap();
        let selected: HashSet<&str> = group_ids.iter().map(|s| s.as_str()).collect();
        let groups: Vec<QuickCommandsExportGroup> = cfg
            .quick_command_groups
            .iter()
            .filter(|g| selected.is_empty() || selected.contains(g.id.as_str()))
            .map(|g| {
                let mut cmds: Vec<&QuickCommandItem> = cfg
                    .quick_command_items
                    .iter()
                    .filter(|i| i.group_id == g.id)
                    .collect();
                cmds.sort_by_key(|c| c.order);
                QuickCommandsExportGroup {
                    name: g.name.clone(),
                    scope: g.scope,
                    env_type: g.env_type,
                    commands: cmds
                        .into_iter()
                        .map(|c| QuickCommandsExportCommand {
                            name: c.name.clone(),
                            command: c.command.clone(),
                            confirm_before_run: c.confirm_before_run,
                            description: c.description.clone(),
                            env_type: c.env_type,
                        })
                        .collect(),
                }
            })
            .collect();

        if groups.is_empty() {
            return Err("未选中任何可导出的分组".to_string());
        }

        Ok(QuickCommandsExportFile {
            schema_version: 1,
            app: "NexTerm".to_string(),
            app_version: Some(app_version.to_string()),
            exported_at: chrono::Utc::now().to_rfc3339(),
            groups,
        })
    }

    pub fn import_quick_commands_data(
        &self,
        file: &QuickCommandsExportFile,
        server_id: Option<String>,
        map_server_scope_to: &str,
    ) -> QuickCommandImportResultWithData {
        let mut cfg = self.data.write().unwrap();
        let mut added_groups = 0usize;
        let mut added_commands = 0usize;
        let mut skipped_commands = 0usize;

        for exp_group in &file.groups {
            let (target_scope, target_server_id) =
                if exp_group.scope == QuickCommandScope::Server && map_server_scope_to == "current"
                {
                    if let Some(sid) = &server_id {
                        (QuickCommandScope::Server, Some(sid.clone()))
                    } else {
                        (QuickCommandScope::Global, None)
                    }
                } else {
                    (QuickCommandScope::Global, None)
                };

            let existing_group_id = cfg
                .quick_command_groups
                .iter()
                .find(|g| {
                    g.name == exp_group.name
                        && g.scope == target_scope
                        && g.server_id == target_server_id
                })
                .map(|g| g.id.clone());

            let group_id = if let Some(id) = existing_group_id {
                id
            } else {
                let next_order = cfg
                    .quick_command_groups
                    .iter()
                    .map(|g| g.order)
                    .max()
                    .unwrap_or(0)
                    + 1;
                let new_id = Uuid::new_v4().to_string();
                cfg.quick_command_groups.push(QuickCommandGroup {
                    id: new_id.clone(),
                    name: exp_group.name.clone(),
                    scope: target_scope,
                    server_id: target_server_id,
                    env_type: exp_group.env_type.or(Some(QuickCommandEnvType::All)),
                    collapsed: Some(false),
                    order: next_order,
                });
                added_groups += 1;
                new_id
            };

            let mut next_cmd_order = cfg
                .quick_command_items
                .iter()
                .filter(|i| i.group_id == group_id)
                .map(|i| i.order)
                .max()
                .unwrap_or(-1)
                + 1;

            for cmd in &exp_group.commands {
                let duplicate = cfg.quick_command_items.iter().any(|i| {
                    i.group_id == group_id && i.name == cmd.name && i.command == cmd.command
                });
                if duplicate {
                    skipped_commands += 1;
                    continue;
                }
                cfg.quick_command_items.push(QuickCommandItem {
                    id: Uuid::new_v4().to_string(),
                    group_id: group_id.clone(),
                    name: cmd.name.clone(),
                    command: cmd.command.clone(),
                    confirm_before_run: cmd.confirm_before_run,
                    description: cmd.description.clone(),
                    env_type: cmd.env_type,
                    order: next_cmd_order,
                });
                next_cmd_order += 1;
                added_commands += 1;
            }
        }

        self.persist_locked(&cfg);
        QuickCommandImportResultWithData {
            added_groups,
            added_commands,
            skipped_commands,
            groups: cfg.quick_command_groups.clone(),
            items: cfg.quick_command_items.clone(),
        }
    }
}

pub fn resolve_data_dir() -> PathBuf {
    if let Ok(env_dir) = std::env::var("NEXTERM_DATA_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let args: Vec<String> = std::env::args().collect();
    for (idx, arg) in args.iter().enumerate() {
        if let Some(val) = arg.strip_prefix("--user-data-dir=") {
            if !val.trim().is_empty() {
                return PathBuf::from(val.trim());
            }
        } else if arg == "--user-data-dir" {
            if let Some(next) = args.get(idx + 1) {
                if !next.trim().is_empty() {
                    return PathBuf::from(next.trim());
                }
            }
        }
    }
    dirs::config_dir()
        .unwrap_or_else(|| Path::new(".").to_path_buf())
        .join("NexTerm")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn ssh_config_path_round_trips_and_loads_legacy_config() {
        let dir = tempdir().unwrap();
        let path = dir.path().join(CONFIG_FILENAME);
        let legacy = serde_json::json!({
            "servers": [{
                "id": "legacy",
                "name": "Old server",
                "primaryHost": "example.test",
                "backupHost": "backup.test",
                "username": "dev",
                "port": 22,
                "privateKeyPath": "~/.ssh/key",
                "timeoutSec": 3,
                "rememberPassword": true
            }],
            "theme": "dark",
            "sshConfigPath": "  legacy config  "
        });
        fs::write(&path, legacy.to_string()).unwrap();
        let reopen =
            || ConfigStore::new(dir.path().to_path_buf(), Box::new(MemorySecretStore::new()));
        let store = reopen();
        assert_eq!(
            store.get_ssh_config_paths(),
            (Some("legacy config".into()), vec!["legacy config".into()])
        );
        let expected = vec!["legacy config".into(), "custom config".into()];
        assert_eq!(
            store.add_ssh_config_path("  custom config  ".into()).unwrap(),
            (Some("custom config".into()), expected.clone())
        );
        let store = reopen();
        assert_eq!(store.get_ssh_config_paths(), (Some("custom config".into()), expected.clone()));
        assert_eq!(
            store.set_ssh_config_path(Some(" \t ".into())).unwrap(),
            (None, expected.clone())
        );
        assert_eq!(reopen().get_ssh_config_paths(), (None, expected));
        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["servers"], legacy["servers"]);
        assert_eq!(saved["theme"], legacy["theme"]);
        assert!(saved.get("sshConfigPath").is_none());
    }

    #[test]
    fn ssh_config_paths_switch_and_remove_without_deleting_files() {
        let dir = tempdir().unwrap();
        let reopen =
            || ConfigStore::new(dir.path().to_path_buf(), Box::new(MemorySecretStore::new()));
        let store = reopen();
        let first_file = dir.path().join("config one");
        let second_file = dir.path().join("config two");
        fs::write(&first_file, "Host one\n").unwrap();
        fs::write(&second_file, "Host two\n").unwrap();
        let first = first_file.to_string_lossy().into_owned();
        let second = second_file.to_string_lossy().into_owned();

        store.add_ssh_config_path(first.clone()).unwrap();
        store.set_ssh_config_path(Some(second.clone())).unwrap();
        assert_eq!(
            store.add_ssh_config_path(first.clone()).unwrap(),
            (Some(first.clone()), vec![first.clone(), second.clone()])
        );
        assert_eq!(
            store.set_ssh_config_path(None).unwrap(),
            (None, vec![first.clone(), second.clone()])
        );
        store.set_ssh_config_path(Some(first.clone())).unwrap();
        assert_eq!(
            store.remove_ssh_config_path(&second).unwrap(),
            (Some(first.clone()), vec![first.clone()])
        );
        assert_eq!(store.remove_ssh_config_path(&first).unwrap(), (None, vec![]));
        assert_eq!(reopen().get_ssh_config_paths(), (None, vec![]));
        assert_eq!(fs::read_to_string(first_file).unwrap(), "Host one\n");
        assert_eq!(fs::read_to_string(second_file).unwrap(), "Host two\n");
    }

    #[test]
    fn ssh_config_paths_exclude_default_from_loaded_and_added_paths() {
        let dir = tempdir().unwrap();
        let default = super::super::default_ssh_config_path().unwrap();
        let input = serde_json::json!({
            "sshConfigPath": "~/.ssh/config",
            "sshConfigPaths": ["~/.ssh/config", default, "custom", "custom"]
        });
        fs::write(dir.path().join(CONFIG_FILENAME), input.to_string()).unwrap();
        let store = ConfigStore::new(dir.path().to_path_buf(), Box::new(MemorySecretStore::new()));
        assert_eq!(store.get_ssh_config_paths(), (None, vec!["custom".into()]));
        store.set_ssh_config_path(Some("custom".into())).unwrap();
        assert_eq!(
            store.add_ssh_config_path(default.to_string_lossy().into_owned()).unwrap(),
            (None, vec!["custom".into()])
        );
    }

    #[cfg(windows)]
    #[test]
    fn ssh_config_paths_deduplicate_windows_spellings_without_existing_files() {
        let dir = tempdir().unwrap();
        let store = ConfigStore::new(dir.path().to_path_buf(), Box::new(MemorySecretStore::new()));
        let first = r"C:\Ssh\Custom Config".to_string();
        store.add_ssh_config_path(first.clone()).unwrap();
        for duplicate in ["c:/ssh/./custom config", r"C:\ssh\other\..\CUSTOM CONFIG", r"\\?\C:\ssh\custom config"] {
            assert_eq!(
                store.add_ssh_config_path(duplicate.into()).unwrap(),
                (Some(first.clone()), vec![first.clone()])
            );
        }
        assert_eq!(store.remove_ssh_config_path("c:/SSH/custom config").unwrap(), (None, vec![]));
    }

    #[test]
    fn imports_new_profiles_using_defaults_and_persists_the_batch() {
        let dir = tempdir().unwrap();
        let reopen =
            || ConfigStore::new(dir.path().to_path_buf(), Box::new(MemorySecretStore::new()));
        let store = reopen();
        let inputs = serde_json::from_value(serde_json::json!([
            { "name": " Dev ", "primaryHost": " dev.example.test ", "username": " ops " },
            {
                "name": "Dev",
                "primaryHost": "backup.test",
                "username": "admin",
                "port": 2222,
                "timeoutSec": 6,
                "rememberPassword": false,
                "privateKeyPath": "~/my key"
            }
        ]))
        .unwrap();
        let imported = store.import_servers_from_ssh_config(inputs).unwrap();
        assert_eq!(imported.len(), 2);
        assert_ne!(imported[0].id, imported[1].id);
        assert_eq!(imported[0].name, imported[1].name);
        let store = reopen();
        let first = store.get_server(&imported[0].id).unwrap();
        assert_eq!(first.primary_host, "dev.example.test");
        assert_eq!(first.username, "ops");
        assert_eq!(first.port, 22);
        assert_eq!(first.timeout_sec, 3);
        assert!(first.remember_password);
        let second = store.get_server(&imported[1].id).unwrap();
        assert_eq!(second.port, 2222);
        assert_eq!(second.timeout_sec, 6);
        assert!(!second.remember_password);
        assert_eq!(second.private_key_path.as_deref(), Some("~/my key"));
    }

    #[test]
    fn invalid_import_and_persistence_errors_leave_config_unmodified() {
        let dir = tempdir().unwrap();
        let store = ConfigStore::new(dir.path().to_path_buf(), Box::new(MemorySecretStore::new()));
        let valid = serde_json::from_value::<SaveServerInput>(serde_json::json!({
            "primaryHost": "valid.test",
            "username": "dev"
        }))
        .unwrap();
        let mut invalid = valid.clone();
        invalid.primary_host.clear();
        assert!(store
            .import_servers_from_ssh_config(vec![valid.clone(), invalid])
            .is_err());
        let path = dir.path().join(CONFIG_FILENAME);
        assert!(!path.exists());
        assert!(store.get_config().servers.is_empty());

        fs::create_dir(&path).unwrap();
        assert!(store
            .set_ssh_config_path(Some("another config".into()))
            .is_err());
        assert!(store.import_servers_from_ssh_config(vec![valid]).is_err());
        assert_eq!(store.get_ssh_config_paths(), (None, vec![]));
        assert!(store.get_config().servers.is_empty());
        assert!(path.is_dir());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn saves_and_reloads_server_with_secrets() {
        let dir = tempdir().unwrap();
        let store = ConfigStore::new(dir.path().to_path_buf(), Box::new(MemorySecretStore::new()));
        let saved = store
            .save_server(SaveServerInput {
                id: None,
                name: Some("Dev".to_string()),
                primary_host: "10.0.0.2".to_string(),
                backup_host: Some("10.0.0.3".to_string()),
                mac_address: None,
                port: 22,
                timeout_sec: 10,
                username: "root".to_string(),
                private_key_path: None,
                remember_password: true,
                password: Some("secret123".to_string()),
                clear_saved_password: None,
            })
            .unwrap();

        assert_eq!(saved.has_saved_password, Some(true));
        assert_eq!(store.get_server_password(&saved.id).as_deref(), Some("secret123"));
        assert!(dir.path().join(CONFIG_FILENAME).is_file());
    }
}
