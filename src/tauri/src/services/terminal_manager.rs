use crate::models::{
    CreateTerminalTabInput, TerminalDataPayload, TerminalSourceKind, TerminalTabClosedPayload,
    TerminalTabInfo, TerminalTabStatus,
};
use crate::services::adb_service::{quote_android_path, AdbService};
use crate::services::builtin_env_service::BuiltinEnvService;
use crate::services::config_store::ConfigStore;
use crate::services::sftp_transfer::open_sftp;
use crate::services::ssh_session_manager::{SshEvent, SshSessionManager};
use crate::services::terminal_cwd::{extract_cwd_from_terminal_output, resolve_terminal_source_kind};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use russh::ChannelMsg;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;

#[derive(Debug, Clone)]
pub enum TerminalEvent {
    Data(TerminalDataPayload),
    TabChanged(TerminalTabInfo),
    TabClosed(TerminalTabClosedPayload),
}

enum BackendCmd {
    Write(Vec<u8>),
    Resize(u16, u16),
    Close,
}

struct ManagedTab {
    info: TerminalTabInfo,
    cmd_tx: Option<mpsc::UnboundedSender<BackendCmd>>,
    cols: u16,
    rows: u16,
    closing: bool,
}

fn escape_single_quoted_posix(input: &str) -> String {
    input.replace('\'', "'\\''")
}

fn default_tab_title(server_id: &str, source_kind: TerminalSourceKind) -> String {
    match source_kind {
        TerminalSourceKind::Adb => server_id.strip_prefix("adb:").unwrap_or(server_id).to_string(),
        TerminalSourceKind::Wsl => {
            let d = server_id
                .strip_prefix("builtin:wsl:")
                .unwrap_or("")
                .trim();
            if d.is_empty() {
                "WSL".to_string()
            } else {
                d.to_string()
            }
        }
        TerminalSourceKind::Local => match server_id {
            "builtin:powershell" => "PowerShell".to_string(),
            "builtin:pwsh" => "PowerShell 7".to_string(),
            "builtin:cmd" => "CMD".to_string(),
            "builtin:git-bash" => "Git Bash".to_string(),
            "builtin:zsh" => "Zsh".to_string(),
            "builtin:bash" => "Bash".to_string(),
            "builtin:fish" => "Fish".to_string(),
            "builtin:sh" => "sh".to_string(),
            _ => "Terminal".to_string(),
        },
        TerminalSourceKind::Ssh => "SSH".to_string(),
    }
}

fn default_local_args(env_id: &str) -> Vec<&'static str> {
    match env_id {
        "builtin:powershell" | "builtin:pwsh" => vec!["-NoLogo"],
        "builtin:git-bash" => vec!["--login", "-i"],
        _ => Vec::new(),
    }
}

pub struct TerminalManager {
    config_store: Arc<ConfigStore>,
    ssh_manager: Arc<SshSessionManager>,
    builtin_env_service: Arc<BuiltinEnvService>,
    adb_service: Arc<AdbService>,
    tabs: Mutex<HashMap<String, ManagedTab>>,
    events_tx: broadcast::Sender<TerminalEvent>,
}

impl TerminalManager {
    pub fn new(
        config_store: Arc<ConfigStore>,
        ssh_manager: Arc<SshSessionManager>,
        builtin_env_service: Arc<BuiltinEnvService>,
        adb_service: Arc<AdbService>,
    ) -> Arc<Self> {
        let (events_tx, _) = broadcast::channel(1024);
        Arc::new(Self {
            config_store,
            ssh_manager,
            builtin_env_service,
            adb_service,
            tabs: Mutex::new(HashMap::new()),
            events_tx,
        })
    }

    pub fn start_listeners(self: &Arc<Self>) {
        let mgr_ssh = Arc::clone(self);
        let mut ssh_rx = self.ssh_manager.subscribe();
        tauri::async_runtime::spawn(async move {
            while let Ok(evt) = ssh_rx.recv().await {
                match evt {
                    SshEvent::Interrupted(sid) => {
                        mgr_ssh.mark_server_tabs(&sid, TerminalTabStatus::Interrupted);
                    }
                    SshEvent::Disconnected(sid) => {
                        mgr_ssh.mark_server_tabs(&sid, TerminalTabStatus::Exited);
                    }
                    _ => {}
                }
            }
        });
    }

    pub fn subscribe(&self) -> broadcast::Receiver<TerminalEvent> {
        self.events_tx.subscribe()
    }

    fn emit_tab_changed(&self, info: TerminalTabInfo) {
        let _ = self.events_tx.send(TerminalEvent::TabChanged(info));
    }

    fn mark_server_tabs(&self, server_id: &str, status: TerminalTabStatus) {
        let mut changed = Vec::new();
        {
            let mut guard = self.tabs.lock().unwrap();
            for tab in guard.values_mut() {
                if tab.info.server_id == server_id
                    && tab.info.source_kind == TerminalSourceKind::Ssh
                    && tab.info.status == TerminalTabStatus::Running
                {
                    tab.info.status = status;
                    if let Some(tx) = tab.cmd_tx.take() {
                        let _ = tx.send(BackendCmd::Close);
                    }
                    changed.push(tab.info.clone());
                }
            }
        }
        for info in changed {
            self.emit_tab_changed(info);
        }
    }

    pub fn get_tabs(&self, server_id: Option<&str>) -> Vec<TerminalTabInfo> {
        let guard = self.tabs.lock().unwrap();
        let mut out: Vec<TerminalTabInfo> = guard
            .values()
            .filter(|t| match server_id {
                Some(sid) => t.info.server_id == sid,
                None => true,
            })
            .map(|t| t.info.clone())
            .collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    pub async fn create_tab(
        self: &Arc<Self>,
        input: CreateTerminalTabInput,
    ) -> Result<TerminalTabInfo, String> {
        let source_kind = input
            .source_kind
            .unwrap_or_else(|| resolve_terminal_source_kind(&input.server_id));
        let cols = input.cols.unwrap_or(100).max(20);
        let rows = input.rows.unwrap_or(30).max(5);

        let cfg = self.config_store.get_config();
        let resolved_preset = if let Some(pid) = &input.preset_id {
            cfg.terminal_presets
                .iter()
                .find(|p| &p.id == pid)
                .cloned()
        } else if input.remote_path.is_none() && source_kind == TerminalSourceKind::Ssh {
            cfg.terminal_presets
                .iter()
                .find(|p| p.server_id == input.server_id && p.is_default)
                .cloned()
        } else {
            None
        };

        let remote_path = input
            .remote_path
            .filter(|s| !s.trim().is_empty())
            .or_else(|| resolved_preset.as_ref().map(|p| p.remote_path.clone()));

        let existing_count = self
            .tabs
            .lock()
            .unwrap()
            .values()
            .filter(|t| t.info.server_id == input.server_id)
            .count();

        let title = input
            .title
            .filter(|s| !s.trim().is_empty())
            .or_else(|| resolved_preset.as_ref().map(|p| p.name.clone()))
            .unwrap_or_else(|| {
                let base = default_tab_title(&input.server_id, source_kind);
                if existing_count == 0 {
                    base
                } else {
                    format!("{} #{}", base, existing_count + 1)
                }
            });

        let tab_id = Uuid::new_v4().to_string();
        let session_id = Uuid::new_v4().to_string();

        let info = TerminalTabInfo {
            session_id: Some(session_id.clone()),
            id: tab_id.clone(),
            server_id: input.server_id.clone(),
            source_kind,
            title,
            preset_id: resolved_preset.map(|p| p.id),
            remote_path: remote_path.clone(),
            current_path: remote_path.clone(),
            status: TerminalTabStatus::Running,
        };

        {
            let mut guard = self.tabs.lock().unwrap();
            guard.insert(
                tab_id.clone(),
                ManagedTab {
                    info: info.clone(),
                    cmd_tx: None,
                    cols,
                    rows,
                    closing: false,
                },
            );
        }

        if let Err(err) = self
            .spawn_backend(&tab_id, &session_id, &input.server_id, source_kind, remote_path.as_deref(), cols, rows)
            .await
        {
            self.tabs.lock().unwrap().remove(&tab_id);
            return Err(err);
        }

        self.emit_tab_changed(info.clone());
        Ok(info)
    }

    pub async fn duplicate_tab(self: &Arc<Self>, tab_id: &str) -> Result<TerminalTabInfo, String> {
        let (server_id, source_kind, title, preset_id, remote_path, cols, rows) = {
            let guard = self.tabs.lock().unwrap();
            let tab = guard
                .get(tab_id)
                .ok_or_else(|| "未找到要复制的终端标签页".to_string())?;
            let path = tab
                .info
                .current_path
                .clone()
                .or_else(|| tab.info.remote_path.clone());
            (
                tab.info.server_id.clone(),
                tab.info.source_kind,
                format!("{} (副本)", tab.info.title),
                tab.info.preset_id.clone(),
                path,
                tab.cols,
                tab.rows,
            )
        };

        self.create_tab(CreateTerminalTabInput {
            server_id,
            source_kind: Some(source_kind),
            title: Some(title),
            preset_id,
            remote_path,
            cols: Some(cols),
            rows: Some(rows),
        })
        .await
    }

    pub fn rename_tab(&self, tab_id: &str, title: &str) -> Result<(), String> {
        let trimmed = title.trim();
        if trimmed.is_empty() {
            return Err("标签页名称不能为空".to_string());
        }
        let info = {
            let mut guard = self.tabs.lock().unwrap();
            let tab = guard
                .get_mut(tab_id)
                .ok_or_else(|| "未找到指定的终端标签页".to_string())?;
            tab.info.title = trimmed.to_string();
            tab.info.clone()
        };
        self.emit_tab_changed(info);
        Ok(())
    }

    pub fn write(&self, tab_id: &str, data: &str) -> bool {
        let guard = self.tabs.lock().unwrap();
        let Some(tab) = guard.get(tab_id) else {
            return false;
        };
        if let Some(tx) = &tab.cmd_tx {
            tx.send(BackendCmd::Write(data.as_bytes().to_vec())).is_ok()
        } else {
            false
        }
    }

    pub fn write_command(&self, tab_id: &str, data: &str, session_id: &str) -> bool {
        let guard = self.tabs.lock().unwrap();
        let Some(tab) = guard.get(tab_id) else {
            return false;
        };
        if tab.info.session_id.as_deref() != Some(session_id) {
            return false;
        }
        if let Some(tx) = &tab.cmd_tx {
            tx.send(BackendCmd::Write(data.as_bytes().to_vec())).is_ok()
        } else {
            false
        }
    }

    pub fn resize(&self, tab_id: &str, cols: u16, rows: u16) {
        let cols = cols.max(10);
        let rows = rows.max(3);
        let mut guard = self.tabs.lock().unwrap();
        if let Some(tab) = guard.get_mut(tab_id) {
            tab.cols = cols;
            tab.rows = rows;
            if let Some(tx) = &tab.cmd_tx {
                let _ = tx.send(BackendCmd::Resize(cols, rows));
            }
        }
    }

    pub async fn reconnect_tab(self: &Arc<Self>, tab_id: &str) -> Result<(), String> {
        let (server_id, source_kind, remote_path, cols, rows, new_session_id, old_tx) = {
            let mut guard = self.tabs.lock().unwrap();
            let tab = guard
                .get_mut(tab_id)
                .ok_or_else(|| "未找到指定的终端标签页".to_string())?;
            let new_sid = Uuid::new_v4().to_string();
            tab.info.session_id = Some(new_sid.clone());
            let old = tab.cmd_tx.take();
            let path = tab
                .info
                .current_path
                .clone()
                .or_else(|| tab.info.remote_path.clone());
            (
                tab.info.server_id.clone(),
                tab.info.source_kind,
                path,
                tab.cols,
                tab.rows,
                new_sid,
                old,
            )
        };

        if let Some(tx) = old_tx {
            let _ = tx.send(BackendCmd::Close);
        }

        self.spawn_backend(
            tab_id,
            &new_session_id,
            &server_id,
            source_kind,
            remote_path.as_deref(),
            cols,
            rows,
        )
        .await?;

        let info = {
            let mut guard = self.tabs.lock().unwrap();
            if let Some(tab) = guard.get_mut(tab_id) {
                tab.info.status = TerminalTabStatus::Running;
                Some(tab.info.clone())
            } else {
                None
            }
        };
        if let Some(info) = info {
            self.emit_tab_changed(info);
        }
        Ok(())
    }

    pub fn close_tab(&self, tab_id: &str) {
        let removed = {
            let mut guard = self.tabs.lock().unwrap();
            if let Some(mut tab) = guard.remove(tab_id) {
                tab.closing = true;
                if let Some(tx) = tab.cmd_tx.take() {
                    let _ = tx.send(BackendCmd::Close);
                }
                Some(tab.info.server_id)
            } else {
                None
            }
        };
        if let Some(server_id) = removed {
            let _ = self.events_tx.send(TerminalEvent::TabClosed(
                TerminalTabClosedPayload {
                    tab_id: tab_id.to_string(),
                    server_id,
                },
            ));
        }
    }

    pub fn dispose_all(&self) {
        let ids: Vec<String> = {
            let guard = self.tabs.lock().unwrap();
            guard.keys().cloned().collect()
        };
        for id in ids {
            self.close_tab(&id);
        }
    }

    async fn spawn_backend(
        self: &Arc<Self>,
        tab_id: &str,
        session_id: &str,
        server_id: &str,
        source_kind: TerminalSourceKind,
        initial_path: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> Result<(), String> {
        match source_kind {
            TerminalSourceKind::Ssh => {
                self.spawn_ssh_backend(tab_id, session_id, server_id, initial_path, cols, rows)
                    .await
            }
            TerminalSourceKind::Local | TerminalSourceKind::Wsl | TerminalSourceKind::Adb => {
                self.spawn_pty_backend(
                    tab_id,
                    session_id,
                    server_id,
                    source_kind,
                    initial_path,
                    cols,
                    rows,
                )
                .await
            }
        }
    }

    async fn spawn_ssh_backend(
        self: &Arc<Self>,
        tab_id: &str,
        session_id: &str,
        server_id: &str,
        initial_path: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> Result<(), String> {
        let handle = self
            .ssh_manager
            .get_handle(server_id)
            .ok_or_else(|| "SSH 服务器未连接，请先连接服务器".to_string())?;

        // Optionally validate initial_path via SFTP
        let valid_dir = if let Some(path) = initial_path {
            let trimmed = path.trim();
            if !trimmed.is_empty() {
                if let Ok(sftp) = open_sftp(&handle).await {
                    sftp.metadata(trimmed)
                        .await
                        .map(|m| m.is_dir())
                        .unwrap_or(false)
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        };

        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("无法打开 SSH 终端通道: {}", e))?;

        channel
            .request_pty(true, "xterm-256color", cols as u32, rows as u32, 0, 0, &[])
            .await
            .map_err(|e| format!("请求远端 PTY 失败: {}", e))?;

        channel
            .request_shell(true)
            .await
            .map_err(|e| format!("启动远端 Shell 失败: {}", e))?;

        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<BackendCmd>();
        if valid_dir {
            if let Some(path) = initial_path {
                let cd_cmd = format!("cd '{}'\n", escape_single_quoted_posix(path.trim()));
                let _ = cmd_tx.send(BackendCmd::Write(cd_cmd.into_bytes()));
            }
        }

        {
            let mut guard = self.tabs.lock().unwrap();
            if let Some(tab) = guard.get_mut(tab_id) {
                tab.cmd_tx = Some(cmd_tx);
            }
        }

        let mgr = Arc::clone(self);
        let tab_id_owned = tab_id.to_string();
        let session_id_owned = session_id.to_string();
        let server_id_owned = server_id.to_string();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    maybe_cmd = cmd_rx.recv() => {
                        match maybe_cmd {
                            Some(BackendCmd::Write(bytes)) => {
                                if channel.data(&bytes[..]).await.is_err() {
                                    break;
                                }
                            }
                            Some(BackendCmd::Resize(c, r)) => {
                                let _ = channel.window_change(c as u32, r as u32, 0, 0).await;
                            }
                            Some(BackendCmd::Close) | None => {
                                let _ = channel.eof().await;
                                let _ = channel.close().await;
                                break;
                            }
                        }
                    }
                    maybe_msg = channel.wait() => {
                        match maybe_msg {
                            Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                                let text = String::from_utf8_lossy(&data).into_owned();
                                mgr.handle_output(&tab_id_owned, &session_id_owned, &server_id_owned, text);
                            }
                            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }
            mgr.handle_backend_exit(&tab_id_owned, &session_id_owned);
        });

        Ok(())
    }

    async fn spawn_pty_backend(
        self: &Arc<Self>,
        tab_id: &str,
        session_id: &str,
        server_id: &str,
        source_kind: TerminalSourceKind,
        initial_path: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> Result<(), String> {
        let mut cmd_builder = match source_kind {
            TerminalSourceKind::Adb => {
                let serial = server_id
                    .strip_prefix("adb:")
                    .ok_or_else(|| "无效的 ADB 设备 ID".to_string())?;
                let adb_status = self.adb_service.get_status();
                let exec = adb_status
                    .executable
                    .ok_or_else(|| "未检测到可用的 ADB 可执行文件".to_string())?;
                let mut cb = CommandBuilder::new(exec);
                cb.args(["-s", serial, "shell"]);
                if let Some(p) = initial_path.filter(|s| !s.trim().is_empty()) {
                    cb.arg(format!("cd {} && exec sh", quote_android_path(p.trim())));
                }
                cb
            }
            TerminalSourceKind::Wsl => {
                let distro = server_id
                    .strip_prefix("builtin:wsl:")
                    .ok_or_else(|| "无效的 WSL 发行版 ID".to_string())?;
                let mut cb = CommandBuilder::new("wsl.exe");
                cb.args(["-d", distro]);
                if let Some(p) = initial_path.filter(|s| !s.trim().is_empty()) {
                    cb.args(["--cd", p.trim()]);
                }
                cb
            }
            TerminalSourceKind::Local => {
                let envs = self
                    .builtin_env_service
                    .discover(self.config_store.get_config().builtin_env_visibility.as_ref())
                    .await;
                let exec = envs
                    .into_iter()
                    .find(|e| e.id == server_id)
                    .map(|e| e.executable)
                    .unwrap_or_else(|| {
                        if cfg!(target_os = "windows") {
                            "powershell.exe".to_string()
                        } else {
                            std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string())
                        }
                    });
                let mut cb = CommandBuilder::new(exec);
                for arg in default_local_args(server_id) {
                    cb.arg(arg);
                }
                if let Some(p) = initial_path.filter(|s| !s.trim().is_empty()) {
                    if std::path::Path::new(p.trim()).is_dir() {
                        cb.cwd(p.trim());
                    }
                }
                cb
            }
            TerminalSourceKind::Ssh => unreachable!(),
        };

        cmd_builder.env("TERM", "xterm-256color");

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("打开本地 PTY 失败: {}", e))?;

        let mut child = pair
            .slave
            .spawn_command(cmd_builder)
            .map_err(|e| format!("启动终端进程失败: {}", e))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("无法读取 PTY 输出: {}", e))?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("无法写入 PTY 输入: {}", e))?;
        let master: Box<dyn MasterPty + Send> = pair.master;

        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<BackendCmd>();
        {
            let mut guard = self.tabs.lock().unwrap();
            if let Some(tab) = guard.get_mut(tab_id) {
                tab.cmd_tx = Some(cmd_tx);
            }
        }

        // Reader thread for PTY stdout
        let mgr_read = Arc::clone(self);
        let tab_id_r = tab_id.to_string();
        let session_id_r = session_id.to_string();
        let server_id_r = server_id.to_string();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                        mgr_read.handle_output(&tab_id_r, &session_id_r, &server_id_r, text);
                    }
                    Err(_) => break,
                }
            }
            mgr_read.handle_backend_exit(&tab_id_r, &session_id_r);
        });

        // Writer/resize/close task
        tokio::spawn(async move {
            while let Some(cmd) = cmd_rx.recv().await {
                match cmd {
                    BackendCmd::Write(bytes) => {
                        if writer.write_all(&bytes).is_err() {
                            break;
                        }
                        let _ = writer.flush();
                    }
                    BackendCmd::Resize(c, r) => {
                        let _ = master.resize(PtySize {
                            rows: r,
                            cols: c,
                            pixel_width: 0,
                            pixel_height: 0,
                        });
                    }
                    BackendCmd::Close => {
                        let _ = child.kill();
                        break;
                    }
                }
            }
            let _ = child.kill();
        });

        Ok(())
    }

    fn handle_output(&self, tab_id: &str, session_id: &str, server_id: &str, data: String) {
        let maybe_cwd = extract_cwd_from_terminal_output(&data);
        let maybe_changed = {
            let mut guard = self.tabs.lock().unwrap();
            let Some(tab) = guard.get_mut(tab_id) else {
                return;
            };
            if tab.info.session_id.as_deref() != Some(session_id) {
                return;
            }
            if let Some(cwd) = maybe_cwd {
                if tab.info.current_path.as_deref() != Some(cwd.as_str()) {
                    tab.info.current_path = Some(cwd);
                    Some(tab.info.clone())
                } else {
                    None
                }
            } else {
                None
            }
        };

        let _ = self.events_tx.send(TerminalEvent::Data(TerminalDataPayload {
            tab_id: tab_id.to_string(),
            server_id: server_id.to_string(),
            data,
        }));

        if let Some(info) = maybe_changed {
            self.emit_tab_changed(info);
        }
    }

    fn handle_backend_exit(&self, tab_id: &str, session_id: &str) {
        let maybe_changed = {
            let mut guard = self.tabs.lock().unwrap();
            let Some(tab) = guard.get_mut(tab_id) else {
                return;
            };
            if tab.closing || tab.info.session_id.as_deref() != Some(session_id) {
                return;
            }
            tab.cmd_tx = None;
            if tab.info.status == TerminalTabStatus::Running {
                tab.info.status = TerminalTabStatus::Exited;
                Some(tab.info.clone())
            } else {
                None
            }
        };
        if let Some(info) = maybe_changed {
            self.emit_tab_changed(info);
        }
    }
}
