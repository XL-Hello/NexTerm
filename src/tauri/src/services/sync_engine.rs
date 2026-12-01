use crate::models::{
    ActionResult, LogEntry, LogLevel, SyncEndpoint, SyncEndpoints, SyncItem, SyncMode,
    SyncProgress, SyncTaskLastResult, SyncTaskPhase, SyncTaskRuntime,
};
use crate::services::adb_service::{quote_android_path, AdbEvent, AdbService};
use crate::services::config_store::ConfigStore;
use crate::services::path_safety::{get_sync_endpoints, get_sync_item_display_name, sync_uses_ssh};
use crate::services::sftp_transfer::{
    build_local_manifest, build_remote_manifest, clear_local_dir_extras, clear_remote_dir_extras,
    download_file_stream, ensure_remote_dir, join_posix, open_sftp, upload_file_stream,
};
use crate::services::ssh_session_manager::{SshEvent, SshSessionManager};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const MAX_LOGS: usize = 1000;
const PROGRESS_THROTTLE_MS: u64 = 120;

#[derive(Debug, Clone)]
pub enum SyncEvent {
    RuntimeChanged(SyncTaskRuntime),
    LogAppended(LogEntry),
}

struct InternalTaskState {
    runtime: SyncTaskRuntime,
    cancel: Option<CancellationToken>,
    poll_cancel: Option<CancellationToken>,
    active_endpoints: Option<SyncEndpoints>,
}

pub struct SyncEngine {
    config_store: Arc<ConfigStore>,
    ssh_manager: Arc<SshSessionManager>,
    adb_service: Arc<AdbService>,
    tasks: Mutex<HashMap<String, InternalTaskState>>,
    logs: Mutex<Vec<LogEntry>>,
    events_tx: broadcast::Sender<SyncEvent>,
}

impl SyncEngine {
    pub fn new(
        config_store: Arc<ConfigStore>,
        ssh_manager: Arc<SshSessionManager>,
        adb_service: Arc<AdbService>,
    ) -> Arc<Self> {
        let (events_tx, _) = broadcast::channel(256);
        Arc::new(Self {
            config_store,
            ssh_manager,
            adb_service,
            tasks: Mutex::new(HashMap::new()),
            logs: Mutex::new(Vec::new()),
            events_tx,
        })
    }

    pub fn start_listeners(self: &Arc<Self>) {
        let eng_ssh = Arc::clone(self);
        let mut ssh_rx = self.ssh_manager.subscribe();
        tauri::async_runtime::spawn(async move {
            while let Ok(evt) = ssh_rx.recv().await {
                match evt {
                    SshEvent::Interrupted(sid) => eng_ssh.handle_server_interrupted(&sid),
                    SshEvent::Connected(sid) => eng_ssh.handle_server_connected(&sid),
                    SshEvent::Disconnected(sid) => eng_ssh.handle_server_disconnected(&sid),
                    SshEvent::StatusChanged(_) => {}
                }
            }
        });

        let eng_adb = Arc::clone(self);
        let mut adb_rx = self.adb_service.subscribe();
        tauri::async_runtime::spawn(async move {
            while let Ok(evt) = adb_rx.recv().await {
                match evt {
                    AdbEvent::Reset => eng_adb.abort_adb_transfers(None),
                    AdbEvent::Devices(devices) => {
                        let online: HashSet<String> = devices
                            .into_iter()
                            .filter(|d| d.state == "device")
                            .map(|d| d.serial)
                            .collect();
                        eng_adb.abort_adb_transfers(Some(&online));
                    }
                    AdbEvent::Status(_) => {}
                }
            }
        });
    }

    pub fn subscribe(&self) -> broadcast::Receiver<SyncEvent> {
        self.events_tx.subscribe()
    }

    pub fn is_item_locked(&self, item_id: &str) -> bool {
        let guard = self.tasks.lock().unwrap();
        guard
            .get(item_id)
            .map(|t| t.runtime.phase != SyncTaskPhase::Idle || t.runtime.continuous)
            .unwrap_or(false)
    }

    pub fn get_runtimes(&self) -> HashMap<String, SyncTaskRuntime> {
        let guard = self.tasks.lock().unwrap();
        guard
            .iter()
            .map(|(k, v)| (k.clone(), v.runtime.clone()))
            .collect()
    }

    pub fn get_logs(&self, server_id: Option<&str>) -> Vec<LogEntry> {
        let guard = self.logs.lock().unwrap();
        match server_id {
            Some(sid) => guard
                .iter()
                .filter(|l| l.server_id == sid)
                .cloned()
                .collect(),
            None => guard.clone(),
        }
    }

    pub fn clear_logs(&self, server_id: Option<&str>) {
        let mut guard = self.logs.lock().unwrap();
        match server_id {
            Some(sid) => guard.retain(|l| l.server_id != sid),
            None => guard.clear(),
        }
    }

    fn append_log(
        &self,
        server_id: &str,
        task_id: Option<&str>,
        task_name: &str,
        level: LogLevel,
        message: impl Into<String>,
    ) {
        let entry = LogEntry {
            id: Uuid::new_v4().to_string(),
            server_id: server_id.to_string(),
            task_id: task_id.map(|s| s.to_string()),
            task_name: task_name.to_string(),
            level,
            message: message.into(),
            timestamp: chrono::Utc::now().timestamp_millis(),
        };
        {
            let mut guard = self.logs.lock().unwrap();
            guard.push(entry.clone());
            if guard.len() > MAX_LOGS {
                let overflow = guard.len() - MAX_LOGS;
                guard.drain(0..overflow);
            }
        }
        let _ = self.events_tx.send(SyncEvent::LogAppended(entry));
    }

    fn emit_runtime(&self, runtime: SyncTaskRuntime) {
        let sid = runtime.server_id.clone();
        let _ = self.events_tx.send(SyncEvent::RuntimeChanged(runtime));
        self.sync_server_task_counts(&sid);
    }

    fn sync_server_task_counts(&self, server_id: &str) {
        let (active, suspended) = {
            let guard = self.tasks.lock().unwrap();
            let mut a = 0u32;
            let mut s = 0u32;
            for st in guard.values() {
                if st.runtime.server_id == server_id {
                    match st.runtime.phase {
                        SyncTaskPhase::Running | SyncTaskPhase::PollingWait => a += 1,
                        SyncTaskPhase::Suspended => s += 1,
                        SyncTaskPhase::Idle => {}
                    }
                }
            }
            (a, s)
        };
        self.ssh_manager
            .update_task_counts(server_id, active, suspended);
    }

    pub fn start_single_sync(self: &Arc<Self>, item_id: &str) -> ActionResult {
        let Some(item) = self.config_store.get_sync_item(item_id) else {
            return ActionResult::err("未找到指定的同步项");
        };
        {
            let guard = self.tasks.lock().unwrap();
            if let Some(st) = guard.get(item_id) {
                if st.runtime.phase == SyncTaskPhase::Running {
                    return ActionResult::err("该同步项正在执行中");
                }
            }
        }
        let eng = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            eng.run_once(item, false).await;
        });
        ActionResult::ok_empty()
    }

    pub fn cancel_single_sync(&self, item_id: &str) -> ActionResult {
        let mut guard = self.tasks.lock().unwrap();
        if let Some(st) = guard.get_mut(item_id) {
            if let Some(tok) = st.cancel.take() {
                tok.cancel();
            }
            return ActionResult::ok_empty();
        }
        ActionResult::err("该同步项未在运行")
    }

    pub fn start_continuous_sync(self: &Arc<Self>, item_id: &str) -> ActionResult {
        let Some(item) = self.config_store.get_sync_item(item_id) else {
            return ActionResult::err("未找到指定的同步项");
        };

        let poll_cancel = CancellationToken::new();
        {
            let mut guard = self.tasks.lock().unwrap();
            let st = guard
                .entry(item.id.clone())
                .or_insert_with(|| InternalTaskState {
                    runtime: SyncTaskRuntime {
                        item_id: item.id.clone(),
                        server_id: item.server_id.clone(),
                        phase: SyncTaskPhase::Idle,
                        continuous: false,
                        next_run_at: None,
                        progress: None,
                        last_result: None,
                    },
                    cancel: None,
                    poll_cancel: None,
                    active_endpoints: None,
                });
            if st.runtime.continuous {
                return ActionResult::ok_empty();
            }
            st.runtime.continuous = true;
            st.poll_cancel = Some(poll_cancel.clone());
            let rt = st.runtime.clone();
            drop(guard);
            self.emit_runtime(rt);
        }

        let eng = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            loop {
                if poll_cancel.is_cancelled() {
                    break;
                }
                let Some(fresh_item) = eng.config_store.get_sync_item(&item.id) else {
                    break;
                };
                eng.run_once(fresh_item.clone(), true).await;

                if poll_cancel.is_cancelled() {
                    break;
                }

                let wait_sec = fresh_item.interval_sec.max(1) as u64;
                let next_at = chrono::Utc::now().timestamp_millis() + (wait_sec * 1000) as i64;
                {
                    let mut guard = eng.tasks.lock().unwrap();
                    if let Some(st) = guard.get_mut(&item.id) {
                        if !st.runtime.continuous || st.runtime.phase == SyncTaskPhase::Suspended {
                            break;
                        }
                        st.runtime.phase = SyncTaskPhase::PollingWait;
                        st.runtime.next_run_at = Some(next_at);
                        st.runtime.progress = None;
                        let rt = st.runtime.clone();
                        drop(guard);
                        eng.emit_runtime(rt);
                    }
                }

                tokio::select! {
                    _ = poll_cancel.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_secs(wait_sec)) => {}
                }
            }
        });

        ActionResult::ok_empty()
    }

    pub fn stop_continuous_sync(&self, item_id: &str) -> ActionResult {
        let rt = {
            let mut guard = self.tasks.lock().unwrap();
            let Some(st) = guard.get_mut(item_id) else {
                return ActionResult::ok_empty();
            };
            st.runtime.continuous = false;
            st.runtime.next_run_at = None;
            if let Some(tok) = st.poll_cancel.take() {
                tok.cancel();
            }
            if let Some(tok) = st.cancel.take() {
                tok.cancel();
            }
            st.runtime.phase = SyncTaskPhase::Idle;
            st.runtime.progress = None;
            st.runtime.clone()
        };
        self.emit_runtime(rt);
        ActionResult::ok_empty()
    }

    async fn run_once(&self, item: SyncItem, continuous: bool) {
        let display_name = get_sync_item_display_name(&item);
        let endpoints = get_sync_endpoints(&item);
        let cancel = CancellationToken::new();

        {
            let mut guard = self.tasks.lock().unwrap();
            let st = guard
                .entry(item.id.clone())
                .or_insert_with(|| InternalTaskState {
                    runtime: SyncTaskRuntime {
                        item_id: item.id.clone(),
                        server_id: item.server_id.clone(),
                        phase: SyncTaskPhase::Idle,
                        continuous,
                        next_run_at: None,
                        progress: None,
                        last_result: None,
                    },
                    cancel: None,
                    poll_cancel: None,
                    active_endpoints: None,
                });
            st.cancel = Some(cancel.clone());
            st.active_endpoints = Some(endpoints.clone());
            st.runtime.phase = SyncTaskPhase::Running;
            st.runtime.next_run_at = None;
            st.runtime.progress = Some(SyncProgress {
                current_file: None,
                files_done: 0,
                files_total: 0,
                bytes_done: 0,
                bytes_total: 0,
                percent: 0,
            });
            let rt = st.runtime.clone();
            drop(guard);
            self.emit_runtime(rt);
        }

        self.append_log(
            &item.server_id,
            Some(&item.id),
            &display_name,
            LogLevel::Info,
            format!("开始同步: {} -> {}", endpoints.source.path(), endpoints.target.path()),
        );

        let res = self
            .execute_transfer(&item, &endpoints, &cancel)
            .await;

        let finished_at = chrono::Utc::now().timestamp_millis();
        let (last_result, log_level, log_msg) = match res {
            Ok((files, bytes)) => (
                SyncTaskLastResult {
                    status: "success".to_string(),
                    finished_at,
                    message: Some(format!("已传输 {} 个文件", files)),
                    files_transferred: Some(files),
                    bytes_transferred: Some(bytes),
                },
                LogLevel::Success,
                format!("同步完成：{} 个文件（{} 字节）", files, bytes),
            ),
            Err(err) if cancel.is_cancelled() || err.contains("取消") => (
                SyncTaskLastResult {
                    status: "cancelled".to_string(),
                    finished_at,
                    message: Some("任务已取消".to_string()),
                    files_transferred: None,
                    bytes_transferred: None,
                },
                LogLevel::Warn,
                "同步任务已取消".to_string(),
            ),
            Err(err) => (
                SyncTaskLastResult {
                    status: "error".to_string(),
                    finished_at,
                    message: Some(err.clone()),
                    files_transferred: None,
                    bytes_transferred: None,
                },
                LogLevel::Error,
                format!("同步失败：{}", err),
            ),
        };

        self.append_log(
            &item.server_id,
            Some(&item.id),
            &display_name,
            log_level,
            log_msg,
        );

        let rt = {
            let mut guard = self.tasks.lock().unwrap();
            if let Some(st) = guard.get_mut(&item.id) {
                st.cancel = None;
                st.active_endpoints = None;
                st.runtime.last_result = Some(last_result);
                if st.runtime.phase != SyncTaskPhase::Suspended {
                    st.runtime.phase = SyncTaskPhase::Idle;
                }
                st.runtime.progress = None;
                Some(st.runtime.clone())
            } else {
                None
            }
        };
        if let Some(rt) = rt {
            self.emit_runtime(rt);
        }
    }

    async fn execute_transfer(
        &self,
        item: &SyncItem,
        endpoints: &SyncEndpoints,
        cancel: &CancellationToken,
    ) -> Result<(u64, u64), String> {
        match (&endpoints.source, &endpoints.target) {
            (SyncEndpoint::Ssh { device_id, path: src }, SyncEndpoint::Local { path: dst }) => {
                self.transfer_ssh_to_local(&item.id, device_id, src, Path::new(dst), item.mode, cancel)
                    .await
            }
            (SyncEndpoint::Local { path: src }, SyncEndpoint::Ssh { device_id, path: dst }) => {
                self.transfer_local_to_ssh(&item.id, Path::new(src), device_id, dst, item.mode, cancel)
                    .await
            }
            (SyncEndpoint::Local { path: src }, SyncEndpoint::Local { path: dst }) => {
                self.transfer_local_to_local(&item.id, Path::new(src), Path::new(dst), item.mode, cancel)
                    .await
            }
            (SyncEndpoint::Adb { device_id, path: src }, SyncEndpoint::Local { path: dst }) => {
                self.transfer_adb_to_local(device_id, src, Path::new(dst), item.mode, cancel)
                    .await
            }
            (SyncEndpoint::Local { path: src }, SyncEndpoint::Adb { device_id, path: dst }) => {
                self.transfer_local_to_adb(Path::new(src), device_id, dst, item.mode, cancel)
                    .await
            }
            (src, dst) => {
                // Multi-hop via temp staging directory (e.g. SSH <-> ADB or SSH <-> SSH)
                let stage = std::env::temp_dir().join(format!("nexterm-stage-{}", Uuid::new_v4()));
                let _ = tokio::fs::create_dir_all(&stage).await;
                let pull_res = match src {
                    SyncEndpoint::Ssh { device_id, path } => {
                        self.transfer_ssh_to_local(&item.id, device_id, path, &stage, SyncMode::Copy, cancel)
                            .await
                    }
                    SyncEndpoint::Adb { device_id, path } => {
                        self.transfer_adb_to_local(device_id, path, &stage, SyncMode::Copy, cancel)
                            .await
                    }
                    SyncEndpoint::Local { path } => {
                        self.transfer_local_to_local(&item.id, Path::new(path), &stage, SyncMode::Copy, cancel)
                            .await
                    }
                };
                if let Err(e) = pull_res {
                    let _ = tokio::fs::remove_dir_all(&stage).await;
                    return Err(e);
                }
                let push_res = match dst {
                    SyncEndpoint::Ssh { device_id, path } => {
                        self.transfer_local_to_ssh(&item.id, &stage, device_id, path, item.mode, cancel)
                            .await
                    }
                    SyncEndpoint::Adb { device_id, path } => {
                        self.transfer_local_to_adb(&stage, device_id, path, item.mode, cancel)
                            .await
                    }
                    SyncEndpoint::Local { path } => {
                        self.transfer_local_to_local(&item.id, &stage, Path::new(path), item.mode, cancel)
                            .await
                    }
                };
                let _ = tokio::fs::remove_dir_all(&stage).await;
                push_res
            }
        }
    }

    async fn transfer_ssh_to_local(
        &self,
        item_id: &str,
        server_id: &str,
        remote_root: &str,
        local_root: &Path,
        mode: SyncMode,
        cancel: &CancellationToken,
    ) -> Result<(u64, u64), String> {
        let handle = self
            .ssh_manager
            .get_handle(server_id)
            .ok_or_else(|| "SSH 服务器未连接".to_string())?;
        let sftp = open_sftp(&handle).await?;
        let manifest = build_remote_manifest(&sftp, remote_root, cancel).await?;

        let mut files_done = 0u64;
        let mut bytes_done = 0u64;
        let mut last_emit = Instant::now();
        let mut keep_paths = HashSet::new();

        if manifest.is_single_file {
            let entry = &manifest.entries[0];
            let target_file = if local_root.is_dir() {
                local_root.join(&entry.rel_path)
            } else {
                local_root.to_path_buf()
            };
            let n = download_file_stream(&sftp, remote_root, &target_file, cancel, |chunk| {
                bytes_done += chunk;
                if last_emit.elapsed() >= Duration::from_millis(PROGRESS_THROTTLE_MS) {
                    last_emit = Instant::now();
                    self.update_progress(item_id, Some(&entry.rel_path), files_done, 1, bytes_done, manifest.total_bytes);
                }
            })
            .await?;
            files_done = 1;
            self.update_progress(item_id, Some(&entry.rel_path), 1, 1, n, manifest.total_bytes);
            return Ok((files_done, n));
        }

        tokio::fs::create_dir_all(local_root)
            .await
            .map_err(|e| format!("创建本地目标目录失败: {}", e))?;

        for entry in &manifest.entries {
            keep_paths.insert(entry.rel_path.clone());
            if entry.is_dir {
                let dir_path = local_root.join(&entry.rel_path);
                let _ = tokio::fs::create_dir_all(&dir_path).await;
            }
        }

        for entry in manifest.entries.iter().filter(|e| !e.is_dir) {
            let remote_file = join_posix(remote_root, &entry.rel_path);
            let local_file = local_root.join(&entry.rel_path);
            download_file_stream(&sftp, &remote_file, &local_file, cancel, |chunk| {
                bytes_done += chunk;
                if last_emit.elapsed() >= Duration::from_millis(PROGRESS_THROTTLE_MS) {
                    last_emit = Instant::now();
                    self.update_progress(
                        item_id,
                        Some(&entry.rel_path),
                        files_done,
                        manifest.total_files,
                        bytes_done,
                        manifest.total_bytes,
                    );
                }
            })
            .await?;
            files_done += 1;
        }

        if mode == SyncMode::Mirror {
            clear_local_dir_extras(local_root, &keep_paths)?;
        }

        Ok((files_done, bytes_done))
    }

    async fn transfer_local_to_ssh(
        &self,
        item_id: &str,
        local_root: &Path,
        server_id: &str,
        remote_root: &str,
        mode: SyncMode,
        cancel: &CancellationToken,
    ) -> Result<(u64, u64), String> {
        let handle = self
            .ssh_manager
            .get_handle(server_id)
            .ok_or_else(|| "SSH 服务器未连接".to_string())?;
        let sftp = open_sftp(&handle).await?;
        let manifest = build_local_manifest(local_root, cancel)?;

        let mut files_done = 0u64;
        let mut bytes_done = 0u64;
        let mut last_emit = Instant::now();
        let mut keep_paths = HashSet::new();

        if manifest.is_single_file {
            let entry = &manifest.entries[0];
            let remote_file = if sftp
                .metadata(remote_root)
                .await
                .map(|m| m.is_dir())
                .unwrap_or(false)
            {
                join_posix(remote_root, &entry.rel_path)
            } else {
                remote_root.to_string()
            };
            let n = upload_file_stream(&sftp, local_root, &remote_file, cancel, |chunk| {
                bytes_done += chunk;
                if last_emit.elapsed() >= Duration::from_millis(PROGRESS_THROTTLE_MS) {
                    last_emit = Instant::now();
                    self.update_progress(item_id, Some(&entry.rel_path), files_done, 1, bytes_done, manifest.total_bytes);
                }
            })
            .await?;
            return Ok((1, n));
        }

        ensure_remote_dir(&sftp, remote_root).await?;
        for entry in &manifest.entries {
            keep_paths.insert(entry.rel_path.clone());
            if entry.is_dir {
                let remote_dir = join_posix(remote_root, &entry.rel_path);
                ensure_remote_dir(&sftp, &remote_dir).await?;
            }
        }

        for entry in manifest.entries.iter().filter(|e| !e.is_dir) {
            let local_file = local_root.join(&entry.rel_path);
            let remote_file = join_posix(remote_root, &entry.rel_path);
            upload_file_stream(&sftp, &local_file, &remote_file, cancel, |chunk| {
                bytes_done += chunk;
                if last_emit.elapsed() >= Duration::from_millis(PROGRESS_THROTTLE_MS) {
                    last_emit = Instant::now();
                    self.update_progress(
                        item_id,
                        Some(&entry.rel_path),
                        files_done,
                        manifest.total_files,
                        bytes_done,
                        manifest.total_bytes,
                    );
                }
            })
            .await?;
            files_done += 1;
        }

        if mode == SyncMode::Mirror {
            clear_remote_dir_extras(&sftp, remote_root, &keep_paths, cancel).await?;
        }

        Ok((files_done, bytes_done))
    }

    async fn transfer_local_to_local(
        &self,
        item_id: &str,
        src: &Path,
        dst: &Path,
        mode: SyncMode,
        cancel: &CancellationToken,
    ) -> Result<(u64, u64), String> {
        let manifest = build_local_manifest(src, cancel)?;
        let mut files_done = 0u64;
        let mut bytes_done = 0u64;
        let mut keep_paths = HashSet::new();

        if manifest.is_single_file {
            let entry = &manifest.entries[0];
            let target = if dst.is_dir() {
                dst.join(&entry.rel_path)
            } else {
                dst.to_path_buf()
            };
            if let Some(p) = target.parent() {
                let _ = tokio::fs::create_dir_all(p).await;
            }
            let n = tokio::fs::copy(src, &target)
                .await
                .map_err(|e| format!("复制文件失败: {}", e))?;
            self.update_progress(item_id, Some(&entry.rel_path), 1, 1, n, n);
            return Ok((1, n));
        }

        tokio::fs::create_dir_all(dst)
            .await
            .map_err(|e| format!("创建目标目录失败: {}", e))?;
        for entry in &manifest.entries {
            keep_paths.insert(entry.rel_path.clone());
            if entry.is_dir {
                let _ = tokio::fs::create_dir_all(dst.join(&entry.rel_path)).await;
            }
        }
        for entry in manifest.entries.iter().filter(|e| !e.is_dir) {
            if cancel.is_cancelled() {
                return Err("已取消".to_string());
            }
            let s = src.join(&entry.rel_path);
            let t = dst.join(&entry.rel_path);
            if let Some(p) = t.parent() {
                let _ = tokio::fs::create_dir_all(p).await;
            }
            let n = tokio::fs::copy(&s, &t)
                .await
                .map_err(|e| format!("复制文件失败: {}", e))?;
            files_done += 1;
            bytes_done += n;
            self.update_progress(
                item_id,
                Some(&entry.rel_path),
                files_done,
                manifest.total_files,
                bytes_done,
                manifest.total_bytes,
            );
        }
        if mode == SyncMode::Mirror {
            clear_local_dir_extras(dst, &keep_paths)?;
        }
        Ok((files_done, bytes_done))
    }

    async fn transfer_adb_to_local(
        &self,
        serial: &str,
        remote_path: &str,
        local_path: &Path,
        mode: SyncMode,
        cancel: &CancellationToken,
    ) -> Result<(u64, u64), String> {
        if mode == SyncMode::Mirror && local_path.is_dir() {
            let _ = tokio::fs::remove_dir_all(local_path).await;
        }
        let _ = tokio::fs::create_dir_all(local_path).await;
        self.adb_service
            .exec_for_device(
                serial,
                &[
                    "pull".to_string(),
                    remote_path.to_string(),
                    local_path.to_string_lossy().to_string(),
                ],
                cancel,
                None,
            )
            .await?;
        let manifest = build_local_manifest(local_path, cancel).unwrap_or(
            crate::services::sftp_transfer::TransferManifest {
                is_single_file: false,
                entries: Vec::new(),
                total_files: 1,
                total_bytes: 0,
            },
        );
        Ok((manifest.total_files, manifest.total_bytes))
    }

    async fn transfer_local_to_adb(
        &self,
        local_path: &Path,
        serial: &str,
        remote_path: &str,
        mode: SyncMode,
        cancel: &CancellationToken,
    ) -> Result<(u64, u64), String> {
        let manifest = build_local_manifest(local_path, cancel)?;
        if mode == SyncMode::Mirror {
            let cmd = format!(
                "rm -rf {} && mkdir -p {}",
                quote_android_path(remote_path),
                quote_android_path(remote_path)
            );
            let _ = self
                .adb_service
                .exec_for_device(serial, &["shell".to_string(), cmd], cancel, Some(15000))
                .await;
        }
        self.adb_service
            .exec_for_device(
                serial,
                &[
                    "push".to_string(),
                    local_path.to_string_lossy().to_string(),
                    remote_path.to_string(),
                ],
                cancel,
                None,
            )
            .await?;
        Ok((manifest.total_files, manifest.total_bytes))
    }

    fn update_progress(
        &self,
        item_id: &str,
        current_file: Option<&str>,
        files_done: u64,
        files_total: u64,
        bytes_done: u64,
        bytes_total: u64,
    ) {
        let percent = if bytes_total > 0 {
            ((bytes_done.saturating_mul(100)) / bytes_total).min(100) as u8
        } else if files_total > 0 {
            ((files_done.saturating_mul(100)) / files_total).min(100) as u8
        } else {
            0
        };
        let rt = {
            let mut guard = self.tasks.lock().unwrap();
            if let Some(st) = guard.get_mut(item_id) {
                st.runtime.progress = Some(SyncProgress {
                    current_file: current_file.map(|s| s.to_string()),
                    files_done,
                    files_total,
                    bytes_done,
                    bytes_total,
                    percent,
                });
                Some(st.runtime.clone())
            } else {
                None
            }
        };
        if let Some(rt) = rt {
            self.emit_runtime(rt);
        }
    }

    fn handle_server_interrupted(&self, server_id: &str) {
        let items = self.config_store.get_config().sync_items;
        let matching: HashSet<String> = items
            .into_iter()
            .filter(|i| sync_uses_ssh(i, server_id))
            .map(|i| i.id)
            .collect();

        let mut to_emit = Vec::new();
        {
            let mut guard = self.tasks.lock().unwrap();
            for (id, st) in guard.iter_mut() {
                if !matching.contains(id) {
                    continue;
                }
                if let Some(tok) = st.cancel.take() {
                    tok.cancel();
                }
                if st.runtime.continuous {
                    st.runtime.phase = SyncTaskPhase::Suspended;
                    st.runtime.next_run_at = None;
                    st.runtime.progress = None;
                    to_emit.push(st.runtime.clone());
                }
            }
        }
        for rt in to_emit {
            self.emit_runtime(rt);
        }
    }

    fn handle_server_connected(self: &Arc<Self>, server_id: &str) {
        let items = self.config_store.get_config().sync_items;
        let matching: HashSet<String> = items
            .into_iter()
            .filter(|i| sync_uses_ssh(i, server_id))
            .map(|i| i.id)
            .collect();

        let to_resume: Vec<String> = {
            let mut guard = self.tasks.lock().unwrap();
            let mut ids = Vec::new();
            for (id, st) in guard.iter_mut() {
                if matching.contains(id) && st.runtime.phase == SyncTaskPhase::Suspended {
                    st.runtime.continuous = false;
                    st.runtime.phase = SyncTaskPhase::Idle;
                    ids.push(id.clone());
                }
            }
            ids
        };
        for id in to_resume {
            let _ = self.start_continuous_sync(&id);
        }
    }

    fn handle_server_disconnected(&self, server_id: &str) {
        let items = self.config_store.get_config().sync_items;
        for item in items {
            if sync_uses_ssh(&item, server_id) {
                let _ = self.stop_continuous_sync(&item.id);
            }
        }
    }

    fn abort_adb_transfers(&self, online_serials: Option<&HashSet<String>>) {
        let mut guard = self.tasks.lock().unwrap();
        for st in guard.values_mut() {
            let Some(ep) = &st.active_endpoints else {
                continue;
            };
            let should_abort = [&ep.source, &ep.target].iter().any(|e| match e {
                SyncEndpoint::Adb { device_id, .. } => match online_serials {
                    Some(online) => !online.contains(device_id),
                    None => true,
                },
                _ => false,
            });
            if should_abort {
                if let Some(tok) = st.cancel.take() {
                    tok.cancel();
                }
            }
        }
    }

    pub fn dispose_all(&self) {
        let ids: Vec<String> = {
            let guard = self.tasks.lock().unwrap();
            guard.keys().cloned().collect()
        };
        for id in ids {
            let _ = self.stop_continuous_sync(&id);
        }
    }
}
