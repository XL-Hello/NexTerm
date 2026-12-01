use crate::models::{
    AuthMethodUsed, ServerConnectAttemptError, ServerConnectionState, ServerProfile,
    ServerRuntimeStatus,
};
use crate::services::config_store::ConfigStore;
use async_trait::async_trait;
use russh::client::{self, Handle};
use russh::keys::key::PrivateKeyWithHashAlg;
use russh::keys::load_secret_key;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub enum SshEvent {
    StatusChanged(ServerRuntimeStatus),
    Connected(String),
    Disconnected(String),
    Interrupted(String),
}

pub struct SshClientHandler {
    server_id: String,
    manager: std::sync::Weak<SshSessionManager>,
    attempt_seq: u64,
}

#[async_trait]
impl client::Handler for SshClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _server_public_key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }

    async fn disconnected(
        &mut self,
        _reason: client::DisconnectReason<Self::Error>,
    ) -> Result<(), Self::Error> {
        if let Some(mgr) = self.manager.upgrade() {
            mgr.handle_transport_closed(&self.server_id, self.attempt_seq);
        }
        Ok(())
    }
}

struct ManagedSession {
    status: ServerRuntimeStatus,
    handle: Option<Arc<Handle<SshClientHandler>>>,
    intentional_disconnect: bool,
    cancel: Option<CancellationToken>,
    attempt_seq: u64,
}

impl ManagedSession {
    fn new(server_id: &str) -> Self {
        Self {
            status: ServerRuntimeStatus {
                server_id: server_id.to_string(),
                state: ServerConnectionState::Disconnected,
                active_host: None,
                active_host_role: None,
                auth_method_used: None,
                connecting_message: None,
                errors: None,
                active_task_count: 0,
                suspended_task_count: 0,
            },
            handle: None,
            intentional_disconnect: false,
            cancel: None,
            attempt_seq: 0,
        }
    }
}

pub struct SshSessionManager {
    config_store: Arc<ConfigStore>,
    sessions: Mutex<HashMap<String, ManagedSession>>,
    events_tx: broadcast::Sender<SshEvent>,
}

impl SshSessionManager {
    pub fn new(config_store: Arc<ConfigStore>) -> Arc<Self> {
        let (events_tx, _) = broadcast::channel(128);
        Arc::new(Self {
            config_store,
            sessions: Mutex::new(HashMap::new()),
            events_tx,
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<SshEvent> {
        self.events_tx.subscribe()
    }

    fn emit_status(&self, status: ServerRuntimeStatus) {
        let _ = self.events_tx.send(SshEvent::StatusChanged(status));
    }

    pub fn get_handle(&self, server_id: &str) -> Option<Arc<Handle<SshClientHandler>>> {
        let guard = self.sessions.lock().unwrap();
        let session = guard.get(server_id)?;
        if session.status.state != ServerConnectionState::Connected {
            return None;
        }
        session.handle.clone()
    }

    pub fn get_status(&self, server_id: &str) -> ServerRuntimeStatus {
        let guard = self.sessions.lock().unwrap();
        guard
            .get(server_id)
            .map(|s| s.status.clone())
            .unwrap_or_else(|| ManagedSession::new(server_id).status)
    }

    pub fn get_all_statuses(&self) -> HashMap<String, ServerRuntimeStatus> {
        let cfg = self.config_store.get_config();
        let mut out = HashMap::new();
        for srv in cfg.servers {
            out.insert(srv.id.clone(), self.get_status(&srv.id));
        }
        out
    }

    pub fn update_task_counts(&self, server_id: &str, active: u32, suspended: u32) {
        let maybe_status = {
            let mut guard = self.sessions.lock().unwrap();
            let session = guard
                .entry(server_id.to_string())
                .or_insert_with(|| ManagedSession::new(server_id));
            if session.status.active_task_count != active
                || session.status.suspended_task_count != suspended
            {
                session.status.active_task_count = active;
                session.status.suspended_task_count = suspended;
                Some(session.status.clone())
            } else {
                None
            }
        };
        if let Some(st) = maybe_status {
            self.emit_status(st);
        }
    }

    pub fn cancel_connect(&self, server_id: &str) {
        let maybe_status = {
            let mut guard = self.sessions.lock().unwrap();
            if let Some(session) = guard.get_mut(server_id) {
                if let Some(tok) = session.cancel.take() {
                    tok.cancel();
                }
                if session.status.state == ServerConnectionState::Connecting {
                    session.status.state = ServerConnectionState::Disconnected;
                    session.status.connecting_message = None;
                    Some(session.status.clone())
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(st) = maybe_status {
            self.emit_status(st);
        }
    }

    pub fn disconnect(&self, server_id: &str) {
        let (old_handle, maybe_status) = {
            let mut guard = self.sessions.lock().unwrap();
            let Some(session) = guard.get_mut(server_id) else {
                return;
            };
            session.intentional_disconnect = true;
            session.attempt_seq += 1;
            if let Some(tok) = session.cancel.take() {
                tok.cancel();
            }
            let h = session.handle.take();
            session.status.state = ServerConnectionState::Disconnected;
            session.status.active_host = None;
            session.status.active_host_role = None;
            session.status.auth_method_used = None;
            session.status.connecting_message = None;
            (h, Some(session.status.clone()))
        };

        if let Some(h) = old_handle {
            tauri::async_runtime::spawn(async move {
                let _ = h
                    .disconnect(russh::Disconnect::ByApplication, "User disconnected", "en")
                    .await;
            });
        }
        if let Some(st) = maybe_status {
            self.emit_status(st);
            let _ = self.events_tx.send(SshEvent::Disconnected(server_id.to_string()));
        }
    }

    fn handle_transport_closed(&self, server_id: &str, seq: u64) {
        let (became_interrupted, maybe_status) = {
            let mut guard = self.sessions.lock().unwrap();
            let Some(session) = guard.get_mut(server_id) else {
                return;
            };
            if session.attempt_seq != seq {
                return;
            }
            session.handle = None;
            if session.intentional_disconnect {
                return;
            }
            if session.status.state == ServerConnectionState::Connected {
                session.status.state = ServerConnectionState::Interrupted;
                session.status.connecting_message = None;
                (true, Some(session.status.clone()))
            } else {
                (false, None)
            }
        };

        if let Some(st) = maybe_status {
            self.emit_status(st);
            if became_interrupted {
                let _ = self.events_tx.send(SshEvent::Interrupted(server_id.to_string()));
            }
        }
    }

    pub async fn connect(
        self: &Arc<Self>,
        server_id: &str,
        one_time_password: Option<String>,
    ) -> ServerRuntimeStatus {
        let Some(profile) = self.config_store.get_server(server_id) else {
            return ServerRuntimeStatus {
                server_id: server_id.to_string(),
                state: ServerConnectionState::Disconnected,
                active_host: None,
                active_host_role: None,
                auth_method_used: None,
                connecting_message: None,
                errors: Some(vec![ServerConnectAttemptError {
                    host: String::new(),
                    role: "primary".to_string(),
                    reason: "未找到服务器配置".to_string(),
                }]),
                active_task_count: 0,
                suspended_task_count: 0,
            };
        };

        let saved_password = self.config_store.get_server_password(server_id);
        let password = one_time_password
            .filter(|p| !p.is_empty())
            .or(saved_password);

        let (attempt_seq, cancel, old_handle) = {
            let mut guard = self.sessions.lock().unwrap();
            let session = guard
                .entry(server_id.to_string())
                .or_insert_with(|| ManagedSession::new(server_id));
            if let Some(old_tok) = session.cancel.take() {
                old_tok.cancel();
            }
            let old_h = session.handle.take();
            session.intentional_disconnect = false;
            session.attempt_seq += 1;
            let seq = session.attempt_seq;
            let tok = CancellationToken::new();
            session.cancel = Some(tok.clone());
            session.status.state = ServerConnectionState::Connecting;
            session.status.errors = None;
            session.status.connecting_message = Some(format!("正在连接主地址 {}...", profile.primary_host));
            let st = session.status.clone();
            drop(guard);
            self.emit_status(st);
            (seq, tok, old_h)
        };

        if let Some(h) = old_handle {
            let _ = h
                .disconnect(russh::Disconnect::ByApplication, "Reconnecting", "en")
                .await;
        }

        let mut candidates: Vec<(String, &'static str)> =
            vec![(profile.primary_host.clone(), "primary")];
        if let Some(backup) = &profile.backup_host {
            let b = backup.trim();
            if !b.is_empty() && b != profile.primary_host.trim() {
                candidates.push((b.to_string(), "backup"));
            }
        }

        let mut errors: Vec<ServerConnectAttemptError> = Vec::new();

        for (host, role) in candidates {
            if cancel.is_cancelled() {
                return self.get_status(server_id);
            }

            {
                let mut guard = self.sessions.lock().unwrap();
                if let Some(session) = guard.get_mut(server_id) {
                    if session.attempt_seq != attempt_seq {
                        return session.status.clone();
                    }
                    session.status.connecting_message = Some(if role == "primary" {
                        format!("正在连接主地址 {}...", host)
                    } else {
                        format!("主地址失败，正在尝试备用地址 {}...", host)
                    });
                    let st = session.status.clone();
                    drop(guard);
                    self.emit_status(st);
                }
            }

            match self
                .try_connect_host(&profile, &host, password.as_deref(), attempt_seq, &cancel)
                .await
            {
                Ok((handle, auth_method)) => {
                    let st = {
                        let mut guard = self.sessions.lock().unwrap();
                        let session = guard
                            .entry(server_id.to_string())
                            .or_insert_with(|| ManagedSession::new(server_id));
                        if session.attempt_seq != attempt_seq {
                            let _ = tokio::spawn(async move {
                                let _ = handle
                                    .disconnect(russh::Disconnect::ByApplication, "Superseded", "en")
                                    .await;
                            });
                            return session.status.clone();
                        }
                        session.handle = Some(Arc::new(handle));
                        session.cancel = None;
                        session.status.state = ServerConnectionState::Connected;
                        session.status.active_host = Some(host);
                        session.status.active_host_role = Some(role.to_string());
                        session.status.auth_method_used = Some(auth_method);
                        session.status.connecting_message = None;
                        session.status.errors = if errors.is_empty() {
                            None
                        } else {
                            Some(errors)
                        };
                        session.status.clone()
                    };
                    self.config_store.mark_server_connected(server_id);
                    self.emit_status(st.clone());
                    let _ = self.events_tx.send(SshEvent::Connected(server_id.to_string()));
                    return st;
                }
                Err(reason) => {
                    if cancel.is_cancelled() {
                        return self.get_status(server_id);
                    }
                    errors.push(ServerConnectAttemptError {
                        host,
                        role: role.to_string(),
                        reason,
                    });
                }
            }
        }

        let final_status = {
            let mut guard = self.sessions.lock().unwrap();
            let session = guard
                .entry(server_id.to_string())
                .or_insert_with(|| ManagedSession::new(server_id));
            if session.attempt_seq == attempt_seq {
                session.cancel = None;
                session.status.state = ServerConnectionState::Disconnected;
                session.status.active_host = None;
                session.status.active_host_role = None;
                session.status.auth_method_used = None;
                session.status.connecting_message = None;
                session.status.errors = Some(errors);
            }
            session.status.clone()
        };
        self.emit_status(final_status.clone());
        final_status
    }

    async fn try_connect_host(
        self: &Arc<Self>,
        profile: &ServerProfile,
        host: &str,
        password: Option<&str>,
        attempt_seq: u64,
        cancel: &CancellationToken,
    ) -> Result<(Handle<SshClientHandler>, AuthMethodUsed), String> {
        let timeout = Duration::from_secs(profile.timeout_sec.max(2) as u64);
        let config = Arc::new(client::Config {
            inactivity_timeout: None,
            keepalive_interval: Some(Duration::from_secs(15)),
            keepalive_max: 3,
            ..Default::default()
        });

        let handler = SshClientHandler {
            server_id: profile.id.clone(),
            manager: Arc::downgrade(self),
            attempt_seq,
        };

        let addr = format!("{}:{}", host, profile.port);
        let connect_fut = client::connect(config, addr.as_str(), handler);

        let mut handle = tokio::select! {
            _ = cancel.cancelled() => return Err("连接已取消".to_string()),
            res = tokio::time::timeout(timeout, connect_fut) => {
                match res {
                    Ok(Ok(h)) => h,
                    Ok(Err(e)) => return Err(format_ssh_error(&e.to_string(), profile.timeout_sec)),
                    Err(_) => return Err(format!("连接超时 ({}s)", profile.timeout_sec)),
                }
            }
        };

        // 1) Try private key authentication first if configured
        let mut auth_errors: Vec<String> = Vec::new();
        if let Some(key_path) = &profile.private_key_path {
            let trimmed = key_path.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                match load_secret_key(trimmed, None) {
                    Ok(key_pair) => {
                        match PrivateKeyWithHashAlg::new(Arc::new(key_pair), None) {
                            Ok(key_with_alg) => match handle
                                .authenticate_publickey(&profile.username, key_with_alg)
                                .await
                            {
                                Ok(true) => return Ok((handle, AuthMethodUsed::PrivateKey)),
                                Ok(false) => auth_errors.push("私钥认证被服务器拒绝".to_string()),
                                Err(e) => auth_errors.push(format!("私钥认证错误: {}", e)),
                            },
                            Err(e) => auth_errors.push(format!("私钥算法初始化失败: {}", e)),
                        }
                    }
                    Err(e) => auth_errors.push(format!("无法加载私钥文件: {}", e)),
                }
            }
        }

        // 2) Fallback to password authentication
        if let Some(pwd) = password {
            match handle.authenticate_password(&profile.username, pwd).await {
                Ok(true) => return Ok((handle, AuthMethodUsed::Password)),
                Ok(false) => auth_errors.push("密码认证失败".to_string()),
                Err(e) => auth_errors.push(format!("密码认证错误: {}", e)),
            }
        }

        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "Auth failed", "en")
            .await;

        if auth_errors.is_empty() {
            Err("认证失败（未提供可用私钥或密码）".to_string())
        } else {
            Err(format!("认证失败（{}）", auth_errors.join("；")))
        }
    }

    pub fn dispose_all(&self) {
        let ids: Vec<String> = {
            let guard = self.sessions.lock().unwrap();
            guard.keys().cloned().collect()
        };
        for id in ids {
            self.disconnect(&id);
        }
    }
}

fn format_ssh_error(msg: &str, timeout_sec: u32) -> String {
    let lower = msg.to_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        format!("连接超时 ({}s)", timeout_sec)
    } else if lower.contains("connection refused") {
        "连接被拒绝 (ECONNREFUSED)".to_string()
    } else if lower.contains("host unreachable") || lower.contains("network is unreachable") {
        "网络不可达".to_string()
    } else if lower.contains("failed to lookup") || lower.contains("no such host") {
        "无法解析主机地址".to_string()
    } else {
        msg.to_string()
    }
}
