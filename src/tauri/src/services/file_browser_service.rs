use crate::models::{
    FileBrowserEntry, FileBrowserListResult, FileBrowserTarget, FileBrowserTextFile,
    FileBrowserTransferDirection, FileBrowserTransferItem, FileBrowserTransferStatus,
};
use crate::services::adb_service::{quote_android_path, run_adb_command, AdbService};
use crate::services::config_store::ConfigStore;
use crate::services::path_safety::{check_high_risk_mirror_target, normalize_path_for_compare};
use crate::services::sftp_transfer::{
    build_local_manifest, build_remote_manifest, download_file_stream, ensure_remote_dir,
    join_posix, open_sftp, upload_file_stream,
};
use crate::services::ssh_session_manager::{SshClientHandler, SshSessionManager};
use russh::client::Handle;
use russh::ChannelMsg;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub const MAX_QUICK_EDIT_BYTES: u64 = 1024 * 1024; // 1 MiB
const MAX_TRANSFER_HISTORY: usize = 200;

const HIGH_RISK_ANDROID_PATHS: &[&str] = &[
    "/sdcard",
    "/storage",
    "/storage/emulated",
    "/storage/emulated/0",
    "/data",
    "/data/local",
    "/system",
    "/vendor",
    "/product",
    "/apex",
];

struct TransferEntry {
    item: FileBrowserTransferItem,
    cancel: CancellationToken,
}

pub struct FileBrowserService {
    config_store: Arc<ConfigStore>,
    ssh_manager: Arc<SshSessionManager>,
    adb_service: Arc<AdbService>,
    transfers: Mutex<Vec<TransferEntry>>,
    events_tx: broadcast::Sender<FileBrowserTransferItem>,
}

impl FileBrowserService {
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
            transfers: Mutex::new(Vec::new()),
            events_tx,
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<FileBrowserTransferItem> {
        self.events_tx.subscribe()
    }

    pub fn get_transfers(&self) -> Vec<FileBrowserTransferItem> {
        self.transfers
            .lock()
            .unwrap()
            .iter()
            .map(|e| e.item.clone())
            .collect()
    }

    pub fn clear_finished_transfers(&self) {
        let mut guard = self.transfers.lock().unwrap();
        guard.retain(|e| e.item.status == FileBrowserTransferStatus::Running);
    }

    pub fn cancel_transfer(&self, transfer_id: &str) -> Result<(), String> {
        let updated = {
            let mut guard = self.transfers.lock().unwrap();
            let Some(entry) = guard.iter_mut().find(|e| e.item.id == transfer_id) else {
                return Err("传输任务不存在".to_string());
            };
            entry.cancel.cancel();
            if entry.item.status == FileBrowserTransferStatus::Running {
                entry.item.status = FileBrowserTransferStatus::Cancelled;
                Some(entry.item.clone())
            } else {
                None
            }
        };
        if let Some(item) = updated {
            let _ = self.events_tx.send(item);
        }
        Ok(())
    }

    pub fn cancel_all(&self) {
        let mut guard = self.transfers.lock().unwrap();
        for entry in guard.iter_mut() {
            entry.cancel.cancel();
            if entry.item.status == FileBrowserTransferStatus::Running {
                entry.item.status = FileBrowserTransferStatus::Cancelled;
            }
        }
    }

    fn emit_transfer(&self, item: &FileBrowserTransferItem) {
        let _ = self.events_tx.send(item.clone());
    }

    fn register_transfer(
        &self,
        item: FileBrowserTransferItem,
        cancel: CancellationToken,
    ) -> FileBrowserTransferItem {
        {
            let mut guard = self.transfers.lock().unwrap();
            guard.insert(
                0,
                TransferEntry {
                    item: item.clone(),
                    cancel,
                },
            );
            if guard.len() > MAX_TRANSFER_HISTORY {
                guard.truncate(MAX_TRANSFER_HISTORY);
            }
        }
        self.emit_transfer(&item);
        item
    }

    fn update_transfer<F>(&self, id: &str, f: F)
    where
        F: FnOnce(&mut FileBrowserTransferItem),
    {
        let updated = {
            let mut guard = self.transfers.lock().unwrap();
            if let Some(entry) = guard.iter_mut().find(|e| e.item.id == id) {
                f(&mut entry.item);
                Some(entry.item.clone())
            } else {
                None
            }
        };
        if let Some(item) = updated {
            self.emit_transfer(&item);
        }
    }

    fn target_label(&self, target: &FileBrowserTarget) -> (String, String) {
        match target {
            FileBrowserTarget::Ssh { server_id } => {
                let cfg = self.config_store.get_config();
                let label = cfg
                    .servers
                    .iter()
                    .find(|s| s.id == *server_id)
                    .map(|s| {
                        s.name
                            .as_deref()
                            .map(str::trim)
                            .filter(|n| !n.is_empty())
                            .map(ToOwned::to_owned)
                            .unwrap_or_else(|| format!("{}@{}", s.username, s.primary_host))
                    })
                    .unwrap_or_else(|| server_id.clone());
                ("ssh".to_string(), label)
            }
            FileBrowserTarget::Adb { serial } => ("adb".to_string(), serial.clone()),
        }
    }

    fn require_ssh_handle(&self, server_id: &str) -> Result<Arc<Handle<SshClientHandler>>, String> {
        self.ssh_manager
            .get_handle(server_id)
            .ok_or_else(|| "SSH 设备尚未连接，请先连接后再操作".to_string())
    }

    fn require_adb_executable(&self, serial: &str) -> Result<String, String> {
        let status = self.adb_service.get_status();
        if !status.enabled {
            return Err("ADB 功能未启用，请在全局设置中开启".to_string());
        }
        let exe = status
            .executable
            .ok_or_else(|| "未检测到可用的 adb 可执行文件".to_string())?;
        let is_online = status
            .devices
            .iter()
            .any(|d| d.serial == serial && d.state == "device");
        if !is_online {
            return Err(format!("ADB 设备 {} 当前不在线或未授权", serial));
        }
        Ok(exe)
    }

    pub async fn resolve_home(&self, target: &FileBrowserTarget) -> Result<String, String> {
        match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let sftp = open_sftp(&handle).await?;
                let home = sftp
                    .canonicalize(".")
                    .await
                    .unwrap_or_else(|_| "/".to_string());
                let _ = sftp.close().await;
                Ok(normalize_remote_path(&home))
            }
            FileBrowserTarget::Adb { serial } => {
                let _ = self.require_adb_executable(serial)?;
                Ok("/sdcard".to_string())
            }
        }
    }

    pub async fn list_dir(
        &self,
        target: &FileBrowserTarget,
        path: &str,
    ) -> Result<FileBrowserListResult, String> {
        match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let sftp = open_sftp(&handle).await?;
                let requested = path.trim();
                let resolved = if requested.is_empty() || requested == "~" {
                    sftp.canonicalize(".")
                        .await
                        .unwrap_or_else(|_| "/".to_string())
                } else if let Some(rest) = requested.strip_prefix("~/") {
                    let home = sftp
                        .canonicalize(".")
                        .await
                        .unwrap_or_else(|_| "/".to_string());
                    join_posix(&home, rest)
                } else {
                    normalize_remote_path(requested)
                };

                let rd = sftp
                    .read_dir(&resolved)
                    .await
                    .map_err(|e| format!("读取远端目录失败 ({}): {}", resolved, e))?;

                let mut entries = Vec::new();
                for item in rd {
                    let name = item.file_name();
                    if name == "." || name == ".." {
                        continue;
                    }
                    let meta = item.metadata();
                    let ft = item.file_type();
                    let is_symlink = ft.is_symlink();
                    let full_path = join_posix(&resolved, &name);
                    let is_dir = if is_symlink {
                        sftp.metadata(&full_path)
                            .await
                            .map(|m| m.is_dir())
                            .unwrap_or(false)
                    } else {
                        ft.is_dir()
                    };
                    let size = meta.size.unwrap_or(0);
                    let mtime = meta.mtime.map(|m| (m as i64) * 1000).unwrap_or(0);
                    let permissions = format_unix_mode(meta.permissions, is_dir, is_symlink);
                    let is_hidden = name.starts_with('.');
                    entries.push(FileBrowserEntry {
                        name,
                        path: full_path,
                        is_dir,
                        size,
                        mtime,
                        permissions,
                        is_hidden,
                        is_symlink,
                    });
                }
                let _ = sftp.close().await;
                Ok(FileBrowserListResult {
                    resolved_path: normalize_remote_path(&resolved),
                    entries,
                })
            }
            FileBrowserTarget::Adb { serial } => {
                let exe = self.require_adb_executable(serial)?;
                let resolved = if path.trim().is_empty() || path.trim() == "~" {
                    "/sdcard".to_string()
                } else {
                    normalize_remote_path(path)
                };
                let shell_cmd = format!("ls -la {}", quote_android_path(&resolved));
                let args = vec![
                    "-s".to_string(),
                    serial.clone(),
                    "shell".to_string(),
                    shell_cmd,
                ];
                let cancel = self.adb_service.current_token();
                let output = run_adb_command(&exe, &args, &cancel, Some(15_000)).await?;
                let entries = parse_android_ls_la(&output, &resolved);
                Ok(FileBrowserListResult {
                    resolved_path: resolved,
                    entries,
                })
            }
        }
    }

    pub async fn create_dir(
        &self,
        target: &FileBrowserTarget,
        parent_path: &str,
        name: &str,
    ) -> Result<(), String> {
        let clean_name = validate_entry_name(name)?;
        let full_path = join_posix(&normalize_remote_path(parent_path), clean_name);
        match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let sftp = open_sftp(&handle).await?;
                sftp.create_dir(&full_path)
                    .await
                    .map_err(|e| format!("创建目录失败 ({}): {}", full_path, e))?;
                let _ = sftp.close().await;
                Ok(())
            }
            FileBrowserTarget::Adb { serial } => {
                let exe = self.require_adb_executable(serial)?;
                let cmd = format!("mkdir -p {}", quote_android_path(&full_path));
                let args = vec!["-s".to_string(), serial.clone(), "shell".to_string(), cmd];
                run_adb_command(&exe, &args, &self.adb_service.current_token(), Some(15_000))
                    .await?;
                Ok(())
            }
        }
    }

    pub async fn create_file(
        &self,
        target: &FileBrowserTarget,
        parent_path: &str,
        name: &str,
    ) -> Result<(), String> {
        let clean_name = validate_entry_name(name)?;
        let full_path = join_posix(&normalize_remote_path(parent_path), clean_name);
        match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let sftp = open_sftp(&handle).await?;
                if sftp.try_exists(&full_path).await.unwrap_or(false) {
                    let _ = sftp.close().await;
                    return Err(format!("目标已存在: {}", clean_name));
                }
                let f = sftp
                    .create(&full_path)
                    .await
                    .map_err(|e| format!("创建文件失败 ({}): {}", full_path, e))?;
                drop(f);
                let _ = sftp.close().await;
                Ok(())
            }
            FileBrowserTarget::Adb { serial } => {
                let exe = self.require_adb_executable(serial)?;
                let cmd = format!("touch {}", quote_android_path(&full_path));
                let args = vec!["-s".to_string(), serial.clone(), "shell".to_string(), cmd];
                run_adb_command(&exe, &args, &self.adb_service.current_token(), Some(15_000))
                    .await?;
                Ok(())
            }
        }
    }

    pub async fn rename(
        &self,
        target: &FileBrowserTarget,
        path: &str,
        new_name: &str,
    ) -> Result<(), String> {
        let clean_name = validate_entry_name(new_name)?;
        let src = normalize_remote_path(path);
        validate_safe_delete_path(&src)?;
        let parent = parent_posix(&src);
        let dst = join_posix(&parent, clean_name);
        if src == dst {
            return Ok(());
        }
        match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let sftp = open_sftp(&handle).await?;
                sftp.rename(&src, &dst)
                    .await
                    .map_err(|e| format!("重命名失败: {}", e))?;
                let _ = sftp.close().await;
                Ok(())
            }
            FileBrowserTarget::Adb { serial } => {
                let exe = self.require_adb_executable(serial)?;
                let cmd = format!(
                    "mv -- {} {}",
                    quote_android_path(&src),
                    quote_android_path(&dst)
                );
                let args = vec!["-s".to_string(), serial.clone(), "shell".to_string(), cmd];
                run_adb_command(&exe, &args, &self.adb_service.current_token(), Some(15_000))
                    .await?;
                Ok(())
            }
        }
    }

    pub async fn delete(&self, target: &FileBrowserTarget, paths: &[String]) -> Result<(), String> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut normalized = Vec::with_capacity(paths.len());
        for p in paths {
            let n = normalize_remote_path(p);
            validate_safe_delete_path(&n)?;
            normalized.push(n);
        }

        match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let quoted_list = normalized
                    .iter()
                    .map(|p| quote_android_path(p))
                    .collect::<Vec<_>>()
                    .join(" ");
                let cmd = format!("rm -rf -- {}", quoted_list);
                run_ssh_exec(&handle, &cmd).await?;
                Ok(())
            }
            FileBrowserTarget::Adb { serial } => {
                let exe = self.require_adb_executable(serial)?;
                let quoted_list = normalized
                    .iter()
                    .map(|p| quote_android_path(p))
                    .collect::<Vec<_>>()
                    .join(" ");
                let cmd = format!("rm -rf -- {}", quoted_list);
                let args = vec!["-s".to_string(), serial.clone(), "shell".to_string(), cmd];
                run_adb_command(&exe, &args, &self.adb_service.current_token(), Some(30_000))
                    .await?;
                Ok(())
            }
        }
    }

    pub async fn paste(
        &self,
        target: &FileBrowserTarget,
        source_paths: &[String],
        dest_dir: &str,
        mode: &str,
    ) -> Result<usize, String> {
        if source_paths.is_empty() {
            return Ok(0);
        }
        let is_cut = match mode {
            "copy" => false,
            "cut" => true,
            _ => return Err(format!("不支持的粘贴模式: {}", mode)),
        };

        let dest = normalize_remote_path(dest_dir);
        let listed = self.list_dir(target, &dest).await?;
        let mut existing_names: HashSet<String> =
            listed.entries.into_iter().map(|e| e.name).collect();

        let mut moved_or_copied = 0usize;
        match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let sftp = if is_cut {
                    Some(open_sftp(&handle).await?)
                } else {
                    None
                };

                for raw_src in source_paths {
                    let src = normalize_remote_path(raw_src);
                    let src_parent = parent_posix(&src);
                    let base_name = basename_posix(&src)?;
                    if is_cut && src_parent == dest {
                        continue;
                    }
                    if dest == src || dest.starts_with(&format!("{}/", src)) {
                        return Err(format!("无法将目录「{}」粘贴到其自身或子目录中", base_name));
                    }
                    let final_name = resolve_unique_name(&base_name, &existing_names);
                    existing_names.insert(final_name.clone());
                    let dst = join_posix(&dest, &final_name);

                    if let Some(ref s) = sftp {
                        if s.rename(&src, &dst).await.is_err() {
                            let cmd = format!(
                                "mv -- {} {}",
                                quote_android_path(&src),
                                quote_android_path(&dst)
                            );
                            run_ssh_exec(&handle, &cmd).await?;
                        }
                    } else {
                        let cmd = format!(
                            "cp -a -- {} {}",
                            quote_android_path(&src),
                            quote_android_path(&dst)
                        );
                        run_ssh_exec(&handle, &cmd).await?;
                    }
                    moved_or_copied += 1;
                }
                if let Some(s) = sftp {
                    let _ = s.close().await;
                }
            }
            FileBrowserTarget::Adb { serial } => {
                let exe = self.require_adb_executable(serial)?;
                let cancel = self.adb_service.current_token();
                for raw_src in source_paths {
                    let src = normalize_remote_path(raw_src);
                    let src_parent = parent_posix(&src);
                    let base_name = basename_posix(&src)?;
                    if is_cut && src_parent == dest {
                        continue;
                    }
                    if dest == src || dest.starts_with(&format!("{}/", src)) {
                        return Err(format!("无法将目录「{}」粘贴到其自身或子目录中", base_name));
                    }
                    let final_name = resolve_unique_name(&base_name, &existing_names);
                    existing_names.insert(final_name.clone());
                    let dst = join_posix(&dest, &final_name);

                    let cmd = if is_cut {
                        format!(
                            "mv -- {} {}",
                            quote_android_path(&src),
                            quote_android_path(&dst)
                        )
                    } else {
                        format!(
                            "cp -r -- {} {}",
                            quote_android_path(&src),
                            quote_android_path(&dst)
                        )
                    };
                    let args = vec!["-s".to_string(), serial.clone(), "shell".to_string(), cmd];
                    run_adb_command(&exe, &args, &cancel, Some(60_000)).await?;
                    moved_or_copied += 1;
                }
            }
        }
        Ok(moved_or_copied)
    }

    pub async fn read_text(
        &self,
        target: &FileBrowserTarget,
        path: &str,
    ) -> Result<FileBrowserTextFile, String> {
        let remote = normalize_remote_path(path);
        let bytes = match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let sftp = open_sftp(&handle).await?;
                let meta = sftp
                    .metadata(&remote)
                    .await
                    .map_err(|e| format!("无法获取文件信息 ({}): {}", remote, e))?;
                if meta.is_dir() {
                    let _ = sftp.close().await;
                    return Err("不能将目录作为文本文件打开".to_string());
                }
                if meta.size.unwrap_or(0) > MAX_QUICK_EDIT_BYTES {
                    let _ = sftp.close().await;
                    return Err("文件超过 1 MB，超出快捷编辑上限，请右键下载后查看".to_string());
                }
                let mut f = sftp
                    .open(&remote)
                    .await
                    .map_err(|e| format!("打开远端文件失败: {}", e))?;
                let mut buf = Vec::new();
                let mut chunk = [0u8; 32 * 1024];
                loop {
                    let n = f
                        .read(&mut chunk)
                        .await
                        .map_err(|e| format!("读取远端文件失败: {}", e))?;
                    if n == 0 {
                        break;
                    }
                    if (buf.len() + n) as u64 > MAX_QUICK_EDIT_BYTES {
                        let _ = sftp.close().await;
                        return Err("文件超过 1 MB，超出快捷编辑上限".to_string());
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
                let _ = sftp.close().await;
                buf
            }
            FileBrowserTarget::Adb { serial } => {
                let exe = self.require_adb_executable(serial)?;
                let tmp = std::env::temp_dir()
                    .join(format!("nexterm-fb-read-{}.tmp", Uuid::new_v4()));
                let args = vec![
                    "-s".to_string(),
                    serial.clone(),
                    "pull".to_string(),
                    remote.clone(),
                    tmp.to_string_lossy().to_string(),
                ];
                let res =
                    run_adb_command(&exe, &args, &self.adb_service.current_token(), Some(20_000))
                        .await;
                if let Err(e) = res {
                    let _ = tokio::fs::remove_file(&tmp).await;
                    return Err(format!("从 ADB 读取文件失败: {}", e));
                }
                let meta = tokio::fs::metadata(&tmp)
                    .await
                    .map_err(|e| format!("读取临时文件失败: {}", e))?;
                if meta.len() > MAX_QUICK_EDIT_BYTES {
                    let _ = tokio::fs::remove_file(&tmp).await;
                    return Err("文件超过 1 MB，超出快捷编辑上限，请右键下载后查看".to_string());
                }
                let data = tokio::fs::read(&tmp)
                    .await
                    .map_err(|e| format!("读取临时文件失败: {}", e))?;
                let _ = tokio::fs::remove_file(&tmp).await;
                data
            }
        };

        let content = decode_editable_utf8(&bytes)?;
        Ok(FileBrowserTextFile {
            path: remote,
            size: bytes.len() as u64,
            content,
        })
    }

    pub async fn write_text(
        &self,
        target: &FileBrowserTarget,
        path: &str,
        content: &str,
    ) -> Result<(), String> {
        let remote = normalize_remote_path(path);
        let bytes = content.as_bytes();
        if bytes.len() as u64 > MAX_QUICK_EDIT_BYTES {
            return Err("文本内容超过 1 MB 上限".to_string());
        }

        let (target_kind, target_label) = self.target_label(target);
        let file_name = basename_posix(&remote).unwrap_or_else(|_| remote.clone());
        let id = Uuid::new_v4().to_string();
        let cancel = CancellationToken::new();
        self.register_transfer(
            FileBrowserTransferItem {
                id: id.clone(),
                direction: FileBrowserTransferDirection::Upload,
                target_kind,
                target_label,
                name: format!("{} (edit)", file_name),
                local_path: String::new(),
                remote_path: remote.clone(),
                transferred_bytes: 0,
                total_bytes: bytes.len() as u64,
                progress: 10,
                status: FileBrowserTransferStatus::Running,
                error: None,
                created_at: chrono::Utc::now().timestamp_millis(),
            },
            cancel.clone(),
        );

        let write_result = match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let sftp = open_sftp(&handle).await?;
                let res = async {
                    let mut f = sftp
                        .create(&remote)
                        .await
                        .map_err(|e| format!("写入远端文件失败: {}", e))?;
                    f.write_all(bytes)
                        .await
                        .map_err(|e| format!("写入远端文件失败: {}", e))?;
                    let _ = f.flush().await;
                    Ok::<(), String>(())
                }
                .await;
                let _ = sftp.close().await;
                res
            }
            FileBrowserTarget::Adb { serial } => {
                let exe = self.require_adb_executable(serial)?;
                let tmp = std::env::temp_dir()
                    .join(format!("nexterm-fb-write-{}.tmp", Uuid::new_v4()));
                tokio::fs::write(&tmp, bytes)
                    .await
                    .map_err(|e| format!("写入本地临时文件失败: {}", e))?;
                let args = vec![
                    "-s".to_string(),
                    serial.clone(),
                    "push".to_string(),
                    tmp.to_string_lossy().to_string(),
                    remote.clone(),
                ];
                let res =
                    run_adb_command(&exe, &args, &self.adb_service.current_token(), Some(20_000))
                        .await
                        .map(|_| ());
                let _ = tokio::fs::remove_file(&tmp).await;
                res
            }
        };

        match write_result {
            Ok(()) => {
                self.update_transfer(&id, |item| {
                    item.transferred_bytes = bytes.len() as u64;
                    item.progress = 100;
                    item.status = FileBrowserTransferStatus::Done;
                });
                Ok(())
            }
            Err(err) => {
                self.update_transfer(&id, |item| {
                    item.status = FileBrowserTransferStatus::Error;
                    item.error = Some(err.clone());
                });
                Err(err)
            }
        }
    }

    pub async fn upload(
        self: &Arc<Self>,
        target: FileBrowserTarget,
        local_paths: Vec<String>,
        remote_dir: String,
    ) -> Result<Vec<FileBrowserTransferItem>, String> {
        if local_paths.is_empty() {
            return Ok(Vec::new());
        }
        // Validate connectivity upfront
        match &target {
            FileBrowserTarget::Ssh { server_id } => {
                let _ = self.require_ssh_handle(server_id)?;
            }
            FileBrowserTarget::Adb { serial } => {
                let _ = self.require_adb_executable(serial)?;
            }
        }

        let (target_kind, target_label) = self.target_label(&target);
        let dest_dir = normalize_remote_path(&remote_dir);
        let mut created = Vec::new();

        for local_raw in local_paths {
            let local_path = PathBuf::from(&local_raw);
            let name = local_path
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| "item".to_string());
            let remote_dest = join_posix(&dest_dir, &name);
            let total_bytes = std::fs::metadata(&local_path)
                .map(|m| if m.is_file() { m.len() } else { 0 })
                .unwrap_or(0);

            let id = Uuid::new_v4().to_string();
            let cancel = CancellationToken::new();
            let item = self.register_transfer(
                FileBrowserTransferItem {
                    id: id.clone(),
                    direction: FileBrowserTransferDirection::Upload,
                    target_kind: target_kind.clone(),
                    target_label: target_label.clone(),
                    name,
                    local_path: local_raw.clone(),
                    remote_path: remote_dest.clone(),
                    transferred_bytes: 0,
                    total_bytes,
                    progress: 0,
                    status: FileBrowserTransferStatus::Running,
                    error: None,
                    created_at: chrono::Utc::now().timestamp_millis(),
                },
                cancel.clone(),
            );
            created.push(item);

            let svc = Arc::clone(self);
            let target_clone = target.clone();
            tauri::async_runtime::spawn(async move {
                let res = svc
                    .run_upload_task(&id, &target_clone, &local_path, &remote_dest, &cancel)
                    .await;
                svc.finish_transfer(&id, &cancel, res);
            });
        }

        Ok(created)
    }

    pub async fn download(
        self: &Arc<Self>,
        target: FileBrowserTarget,
        remote_paths: Vec<String>,
        local_dir: String,
    ) -> Result<Vec<FileBrowserTransferItem>, String> {
        if remote_paths.is_empty() {
            return Ok(Vec::new());
        }
        match &target {
            FileBrowserTarget::Ssh { server_id } => {
                let _ = self.require_ssh_handle(server_id)?;
            }
            FileBrowserTarget::Adb { serial } => {
                let _ = self.require_adb_executable(serial)?;
            }
        }

        let (target_kind, target_label) = self.target_label(&target);
        let local_root = PathBuf::from(&local_dir);
        let mut created = Vec::new();

        for remote_raw in remote_paths {
            let remote = normalize_remote_path(&remote_raw);
            let name = basename_posix(&remote).unwrap_or_else(|_| "item".to_string());
            let local_dest = local_root.join(&name);

            let id = Uuid::new_v4().to_string();
            let cancel = CancellationToken::new();
            let item = self.register_transfer(
                FileBrowserTransferItem {
                    id: id.clone(),
                    direction: FileBrowserTransferDirection::Download,
                    target_kind: target_kind.clone(),
                    target_label: target_label.clone(),
                    name,
                    local_path: local_dest.to_string_lossy().to_string(),
                    remote_path: remote.clone(),
                    transferred_bytes: 0,
                    total_bytes: 0,
                    progress: 0,
                    status: FileBrowserTransferStatus::Running,
                    error: None,
                    created_at: chrono::Utc::now().timestamp_millis(),
                },
                cancel.clone(),
            );
            created.push(item);

            let svc = Arc::clone(self);
            let target_clone = target.clone();
            tauri::async_runtime::spawn(async move {
                let res = svc
                    .run_download_task(&id, &target_clone, &remote, &local_dest, &cancel)
                    .await;
                svc.finish_transfer(&id, &cancel, res);
            });
        }

        Ok(created)
    }

    fn finish_transfer(&self, id: &str, cancel: &CancellationToken, res: Result<u64, String>) {
        match res {
            Ok(bytes) => {
                self.update_transfer(id, |item| {
                    if item.status != FileBrowserTransferStatus::Cancelled {
                        item.transferred_bytes = bytes.max(item.total_bytes);
                        item.total_bytes = item.total_bytes.max(bytes);
                        item.progress = 100;
                        item.status = FileBrowserTransferStatus::Done;
                    }
                });
            }
            Err(err) => {
                self.update_transfer(id, |item| {
                    if cancel.is_cancelled() || item.status == FileBrowserTransferStatus::Cancelled
                    {
                        item.status = FileBrowserTransferStatus::Cancelled;
                    } else {
                        item.status = FileBrowserTransferStatus::Error;
                        item.error = Some(err);
                    }
                });
            }
        }
    }

    async fn run_upload_task(
        &self,
        id: &str,
        target: &FileBrowserTarget,
        local_path: &Path,
        remote_dest: &str,
        cancel: &CancellationToken,
    ) -> Result<u64, String> {
        match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let sftp = open_sftp(&handle).await?;
                let manifest = build_local_manifest(local_path, cancel)?;
                let total = manifest.total_bytes.max(1);
                self.update_transfer(id, |item| {
                    item.total_bytes = manifest.total_bytes;
                });

                let mut done_bytes = 0u64;
                let mut last_pct = 0u8;

                if manifest.is_single_file {
                    upload_file_stream(&sftp, local_path, remote_dest, cancel, |chunk| {
                        done_bytes += chunk;
                        let pct = ((done_bytes.saturating_mul(100)) / total).min(99) as u8;
                        if pct != last_pct {
                            last_pct = pct;
                            self.update_transfer(id, |item| {
                                item.transferred_bytes = done_bytes;
                                item.progress = pct;
                            });
                        }
                    })
                    .await?;
                } else {
                    ensure_remote_dir(&sftp, remote_dest).await?;
                    for entry in &manifest.entries {
                        if cancel.is_cancelled() {
                            let _ = sftp.close().await;
                            return Err("已取消".to_string());
                        }
                        let dst = join_posix(remote_dest, &entry.rel_path);
                        if entry.is_dir {
                            ensure_remote_dir(&sftp, &dst).await?;
                        } else {
                            let src = local_path.join(entry.rel_path.replace('/', "\\"));
                            upload_file_stream(&sftp, &src, &dst, cancel, |chunk| {
                                done_bytes += chunk;
                                let pct =
                                    ((done_bytes.saturating_mul(100)) / total).min(99) as u8;
                                if pct != last_pct {
                                    last_pct = pct;
                                    self.update_transfer(id, |item| {
                                        item.transferred_bytes = done_bytes;
                                        item.progress = pct;
                                    });
                                }
                            })
                            .await?;
                        }
                    }
                }
                let _ = sftp.close().await;
                Ok(done_bytes)
            }
            FileBrowserTarget::Adb { serial } => {
                let exe = self.require_adb_executable(serial)?;
                self.update_transfer(id, |item| item.progress = 25);
                let args = vec![
                    "-s".to_string(),
                    serial.clone(),
                    "push".to_string(),
                    local_path.to_string_lossy().to_string(),
                    remote_dest.to_string(),
                ];
                run_adb_command(&exe, &args, cancel, None).await?;
                let bytes = std::fs::metadata(local_path).map(|m| m.len()).unwrap_or(0);
                Ok(bytes)
            }
        }
    }

    async fn run_download_task(
        &self,
        id: &str,
        target: &FileBrowserTarget,
        remote_src: &str,
        local_dest: &Path,
        cancel: &CancellationToken,
    ) -> Result<u64, String> {
        match target {
            FileBrowserTarget::Ssh { server_id } => {
                let handle = self.require_ssh_handle(server_id)?;
                let sftp = open_sftp(&handle).await?;
                let manifest = build_remote_manifest(&sftp, remote_src, cancel).await?;
                let total = manifest.total_bytes.max(1);
                self.update_transfer(id, |item| {
                    item.total_bytes = manifest.total_bytes;
                });

                let mut done_bytes = 0u64;
                let mut last_pct = 0u8;

                if manifest.is_single_file {
                    download_file_stream(&sftp, remote_src, local_dest, cancel, |chunk| {
                        done_bytes += chunk;
                        let pct = ((done_bytes.saturating_mul(100)) / total).min(99) as u8;
                        if pct != last_pct {
                            last_pct = pct;
                            self.update_transfer(id, |item| {
                                item.transferred_bytes = done_bytes;
                                item.progress = pct;
                            });
                        }
                    })
                    .await?;
                } else {
                    tokio::fs::create_dir_all(local_dest)
                        .await
                        .map_err(|e| format!("创建本地目录失败: {}", e))?;
                    for entry in &manifest.entries {
                        if cancel.is_cancelled() {
                            let _ = sftp.close().await;
                            return Err("已取消".to_string());
                        }
                        let dst = local_dest.join(entry.rel_path.replace('/', "\\"));
                        if entry.is_dir {
                            tokio::fs::create_dir_all(&dst)
                                .await
                                .map_err(|e| format!("创建本地目录失败: {}", e))?;
                        } else {
                            let src = join_posix(remote_src, &entry.rel_path);
                            download_file_stream(&sftp, &src, &dst, cancel, |chunk| {
                                done_bytes += chunk;
                                let pct =
                                    ((done_bytes.saturating_mul(100)) / total).min(99) as u8;
                                if pct != last_pct {
                                    last_pct = pct;
                                    self.update_transfer(id, |item| {
                                        item.transferred_bytes = done_bytes;
                                        item.progress = pct;
                                    });
                                }
                            })
                            .await?;
                        }
                    }
                }
                let _ = sftp.close().await;
                Ok(done_bytes)
            }
            FileBrowserTarget::Adb { serial } => {
                let exe = self.require_adb_executable(serial)?;
                self.update_transfer(id, |item| item.progress = 25);
                if let Some(parent) = local_dest.parent() {
                    tokio::fs::create_dir_all(parent)
                        .await
                        .map_err(|e| format!("创建本地目录失败: {}", e))?;
                }
                let args = vec![
                    "-s".to_string(),
                    serial.clone(),
                    "pull".to_string(),
                    remote_src.to_string(),
                    local_dest.to_string_lossy().to_string(),
                ];
                run_adb_command(&exe, &args, cancel, None).await?;
                let bytes = std::fs::metadata(local_dest).map(|m| m.len()).unwrap_or(0);
                Ok(bytes)
            }
        }
    }
}

async fn run_ssh_exec(handle: &Handle<SshClientHandler>, command: &str) -> Result<String, String> {
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("无法打开 SSH 执行通道: {}", e))?;
    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("执行远端命令失败: {}", e))?;

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code: Option<u32> = None;

    while let Some(msg) = channel.wait().await {
        match msg {
            ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
            ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
            ChannelMsg::Eof | ChannelMsg::Close => {}
            _ => {}
        }
    }

    if exit_code.unwrap_or(0) != 0 {
        let err = String::from_utf8_lossy(&stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("远端命令执行失败 (exit {})", exit_code.unwrap_or(1))
        } else {
            err
        });
    }
    Ok(String::from_utf8_lossy(&stdout).into_owned())
}

pub fn normalize_remote_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "/".to_string();
    }
    let norm = normalize_path_for_compare(trimmed, false);
    if norm.is_empty() {
        "/".to_string()
    } else {
        norm
    }
}

pub fn parent_posix(path: &str) -> String {
    let norm = normalize_remote_path(path);
    if norm == "/" {
        return "/".to_string();
    }
    match norm.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(idx) => norm[..idx].to_string(),
    }
}

pub fn basename_posix(path: &str) -> Result<String, String> {
    let norm = normalize_remote_path(path);
    if norm == "/" {
        return Err("路径不能为根目录".to_string());
    }
    norm.rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| "无法解析文件名".to_string())
}

pub fn validate_entry_name(name: &str) -> Result<&str, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." || trimmed.contains('/') || trimmed.contains('\\') {
        return Err("请输入合法的文件或文件夹名称（不能包含 / 或 \\）".to_string());
    }
    Ok(trimmed)
}

pub fn validate_safe_delete_path(path: &str) -> Result<(), String> {
    let norm = normalize_remote_path(path);
    let risk = check_high_risk_mirror_target(&norm, false);
    if risk.blocked {
        return Err(risk
            .reason
            .unwrap_or_else(|| format!("禁止删除高危系统路径: {}", norm)));
    }
    if HIGH_RISK_ANDROID_PATHS.contains(&norm.as_str()) {
        return Err(format!("高危路径拦截：禁止删除 Android 系统或存储根目录「{}」", norm));
    }
    Ok(())
}

pub fn resolve_unique_name(base_name: &str, existing: &HashSet<String>) -> String {
    if !existing.contains(base_name) {
        return base_name.to_string();
    }
    let (stem, ext) = match base_name.rfind('.') {
        Some(idx) if idx > 0 => (&base_name[..idx], &base_name[idx..]),
        _ => (base_name, ""),
    };
    let first = format!("{}_copy{}", stem, ext);
    if !existing.contains(&first) {
        return first;
    }
    let mut n = 2usize;
    loop {
        let candidate = format!("{}_copy{}{}", stem, n, ext);
        if !existing.contains(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

pub fn decode_editable_utf8(bytes: &[u8]) -> Result<String, String> {
    if bytes.contains(&0) {
        return Err("检测到二进制文件内容，不支持文本快捷编辑，请下载后查看".to_string());
    }
    String::from_utf8(bytes.to_vec())
        .map_err(|_| "文件不是有效的 UTF-8 文本，不支持快捷编辑，请下载后查看".to_string())
}

pub fn format_unix_mode(permissions: Option<u32>, is_dir: bool, is_symlink: bool) -> String {
    let Some(mode) = permissions else {
        return if is_dir {
            "drwxr-xr-x".to_string()
        } else {
            "-rw-r--r--".to_string()
        };
    };
    let prefix = if is_symlink {
        'l'
    } else if is_dir {
        'd'
    } else {
        '-'
    };
    let bits = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    let mut out = String::with_capacity(10);
    out.push(prefix);
    for (mask, ch) in bits {
        out.push(if (mode & mask) != 0 { ch } else { '-' });
    }
    out
}

/// Parses `ls -la` output from Android toybox/toolbox/busybox.
pub fn parse_android_ls_la(output: &str, dir_path: &str) -> Vec<FileBrowserEntry> {
    let mut entries = Vec::new();
    let mut seen = HashMap::<String, ()>::new();

    for raw_line in output.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() || line.starts_with("total ") {
            continue;
        }
        let first = line.as_bytes()[0] as char;
        if !matches!(first, '-' | 'd' | 'l' | 'b' | 'c' | 'p' | 's') {
            continue;
        }

        // Standard toybox format:
        // drwxrwx--- 2 u0_a123 media_rw 4096 2026-12-07 15:22 My Folder
        // lrwxrwxrwx 1 root root 11 2026-12-07 10:00 link -> /target
        // Also handle Android older format without link count:
        // drwxrwx--x root sdcard_rw 2026-12-07 15:22 Download
        let tokens: Vec<(usize, &str)> = split_tokens_with_offsets(line);
        if tokens.len() < 6 {
            continue;
        }

        let permissions = tokens[0].1.to_string();
        let is_symlink = first == 'l';
        let is_dir = first == 'd';

        // Locate YYYY-MM-DD token to reliably extract size, timestamp, and exact filename (preserving spaces)
        let date_idx = tokens.iter().enumerate().skip(1).find_map(|(idx, (_, tok))| {
            let b = tok.as_bytes();
            if b.len() == 10
                && b[4] == b'-'
                && b[7] == b'-'
                && b[0..4].iter().all(|c| c.is_ascii_digit())
                && b[5..7].iter().all(|c| c.is_ascii_digit())
                && b[8..10].iter().all(|c| c.is_ascii_digit())
            {
                Some(idx)
            } else {
                None
            }
        });

        let (size, mtime, name_raw) = if let Some(d_idx) = date_idx {
            if d_idx + 2 >= tokens.len() {
                continue;
            }
            let size = tokens
                .get(d_idx.saturating_sub(1))
                .and_then(|(_, tok)| tok.parse::<u64>().ok())
                .unwrap_or(0);
            let date_str = tokens[d_idx].1;
            let time_str = tokens[d_idx + 1].1;
            let mtime = parse_iso_date_time_ms(date_str, time_str).unwrap_or(0);
            let name_start = tokens[d_idx + 2].0;
            (size, mtime, &line[name_start..])
        } else if tokens.len() >= 9 {
            // Fallback classic POSIX: perms links owner group size Mon Day Time/Year name
            let size = tokens[4].1.parse::<u64>().unwrap_or(0);
            let name_start = tokens[8].0;
            (size, 0, &line[name_start..])
        } else {
            continue;
        };

        let name = if is_symlink {
            name_raw
                .split(" -> ")
                .next()
                .unwrap_or(name_raw)
                .trim()
                .to_string()
        } else {
            name_raw.trim().to_string()
        };

        if name.is_empty() || name == "." || name == ".." || seen.contains_key(&name) {
            continue;
        }
        seen.insert(name.clone(), ());

        let is_hidden = name.starts_with('.');
        let full_path = join_posix(dir_path, &name);
        entries.push(FileBrowserEntry {
            name,
            path: full_path,
            is_dir,
            size,
            mtime,
            permissions,
            is_hidden,
            is_symlink,
        });
    }

    entries
}

fn split_tokens_with_offsets(line: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        out.push((start, &line[start..i]));
    }
    out
}

fn parse_iso_date_time_ms(date: &str, time: &str) -> Option<i64> {
    let combined = format!("{} {}", date, time);
    chrono::NaiveDateTime::parse_from_str(&combined, "%Y-%m-%d %H:%M")
        .or_else(|_| chrono::NaiveDateTime::parse_from_str(&combined, "%Y-%m-%d %H:%M:%S"))
        .ok()
        .map(|dt| dt.and_utc().timestamp_millis())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_android_toybox_ls_la_with_spaces_and_symlinks() {
        let sample = "\
total 24
drwxrwx--- 2 u0_a123 media_rw 4096 2026-12-07 15:22 .
drwxrwx--- 8 u0_a123 media_rw 4096 2026-12-01 09:00 ..
drwxrwx--- 2 u0_a123 media_rw 4096 2026-12-07 15:22 My Downloads
-rw-rw---- 1 u0_a123 media_rw  288 2026-12-07 16:40 app-config.json
-rw------- 1 u0_a123 media_rw   64 2026-12-07 11:00 .hidden_cfg
lrwxrwxrwx 1 root    root       18 2026-12-05 08:15 current -> /sdcard/Download/v2
";
        let entries = parse_android_ls_la(sample, "/sdcard/Download");
        assert_eq!(entries.len(), 4);

        assert_eq!(entries[0].name, "My Downloads");
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].path, "/sdcard/Download/My Downloads");

        assert_eq!(entries[1].name, "app-config.json");
        assert!(!entries[1].is_dir);
        assert_eq!(entries[1].size, 288);
        assert!(entries[1].mtime > 0);

        assert_eq!(entries[2].name, ".hidden_cfg");
        assert!(entries[2].is_hidden);

        assert_eq!(entries[3].name, "current");
        assert!(entries[3].is_symlink);
    }

    #[test]
    fn blocks_high_risk_linux_and_android_delete_paths() {
        assert!(validate_safe_delete_path("/").is_err());
        assert!(validate_safe_delete_path("/home").is_err());
        assert!(validate_safe_delete_path("/sdcard").is_err());
        assert!(validate_safe_delete_path("/storage/emulated/0").is_err());
        assert!(validate_safe_delete_path("/data").is_err());
        assert!(validate_safe_delete_path("/sdcard/Download/test.txt").is_ok());
        assert!(validate_safe_delete_path("/home/nvidia/workspace/tmp").is_ok());
    }

    #[test]
    fn resolves_unique_copy_names() {
        let mut existing = HashSet::new();
        existing.insert("config.yaml".to_string());
        assert_eq!(resolve_unique_name("config.yaml", &existing), "config_copy.yaml");
        existing.insert("config_copy.yaml".to_string());
        assert_eq!(resolve_unique_name("config.yaml", &existing), "config_copy2.yaml");
        assert_eq!(resolve_unique_name("new.txt", &existing), "new.txt");
    }

    #[test]
    fn rejects_binary_in_quick_text_editor() {
        assert!(decode_editable_utf8(b"hello\nworld").is_ok());
        assert!(decode_editable_utf8(&[0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]).is_err());
    }
}
