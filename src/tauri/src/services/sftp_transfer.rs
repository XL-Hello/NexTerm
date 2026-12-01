use crate::services::ssh_session_manager::SshClientHandler;
use russh::client::Handle;
use russh_sftp::client::SftpSession;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

const CHUNK_SIZE: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub struct ManifestEntry {
    pub rel_path: String,
    pub size: u64,
    pub is_dir: bool,
}

#[derive(Debug, Clone)]
pub struct TransferManifest {
    pub is_single_file: bool,
    pub entries: Vec<ManifestEntry>,
    pub total_files: u64,
    pub total_bytes: u64,
}

pub async fn open_sftp(handle: &Handle<SshClientHandler>) -> Result<SftpSession, String> {
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("无法打开 SSH 通道: {}", e))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("无法启动 SFTP 子系统: {}", e))?;
    SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| format!("SFTP 会话初始化失败: {}", e))
}

pub fn join_posix(base: &str, rel: &str) -> String {
    let b = base.trim_end_matches('/');
    let r = rel.trim_start_matches('/');
    if r.is_empty() {
        if b.is_empty() {
            "/".to_string()
        } else {
            b.to_string()
        }
    } else if b.is_empty() {
        format!("/{}", r)
    } else {
        format!("{}/{}", b, r)
    }
}

pub async fn ensure_remote_dir(sftp: &SftpSession, remote_dir: &str) -> Result<(), String> {
    let normalized = remote_dir.replace('\\', "/");
    let parts: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    let is_abs = normalized.starts_with('/');
    let mut current = if is_abs {
        String::new()
    } else {
        String::from(".")
    };

    for part in parts {
        current = if current.is_empty() {
            format!("/{}", part)
        } else {
            format!("{}/{}", current, part)
        };
        if sftp.try_exists(&current).await.unwrap_or(false) {
            continue;
        }
        let _ = sftp.create_dir(&current).await;
    }
    Ok(())
}

pub async fn build_remote_manifest(
    sftp: &SftpSession,
    remote_root: &str,
    cancel: &CancellationToken,
) -> Result<TransferManifest, String> {
    if cancel.is_cancelled() {
        return Err("已取消".to_string());
    }
    let meta = sftp
        .metadata(remote_root)
        .await
        .map_err(|e| format!("远端路径不存在或无法访问 ({}): {}", remote_root, e))?;

    if !meta.is_dir() {
        let size = meta.size.unwrap_or(0);
        let name = remote_root
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or(remote_root)
            .to_string();
        return Ok(TransferManifest {
            is_single_file: true,
            entries: vec![ManifestEntry {
                rel_path: name,
                size,
                is_dir: false,
            }],
            total_files: 1,
            total_bytes: size,
        });
    }

    let mut entries = Vec::new();
    let mut total_files = 0u64;
    let mut total_bytes = 0u64;
    let mut stack = vec![String::new()];

    while let Some(rel_dir) = stack.pop() {
        if cancel.is_cancelled() {
            return Err("已取消".to_string());
        }
        let abs_dir = join_posix(remote_root, &rel_dir);
        let dir_entries = sftp
            .read_dir(&abs_dir)
            .await
            .map_err(|e| format!("读取远端目录失败 ({}): {}", abs_dir, e))?;

        for entry in dir_entries {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let rel_path = if rel_dir.is_empty() {
                name
            } else {
                format!("{}/{}", rel_dir, name)
            };
            let is_dir = entry.file_type().is_dir();
            if is_dir {
                entries.push(ManifestEntry {
                    rel_path: rel_path.clone(),
                    size: 0,
                    is_dir: true,
                });
                stack.push(rel_path);
            } else if entry.file_type().is_file() {
                let size = entry.metadata().size.unwrap_or(0);
                total_files += 1;
                total_bytes += size;
                entries.push(ManifestEntry {
                    rel_path,
                    size,
                    is_dir: false,
                });
            }
        }
    }

    Ok(TransferManifest {
        is_single_file: false,
        entries,
        total_files,
        total_bytes,
    })
}

pub fn build_local_manifest(
    local_root: &Path,
    cancel: &CancellationToken,
) -> Result<TransferManifest, String> {
    if cancel.is_cancelled() {
        return Err("已取消".to_string());
    }
    let meta = std::fs::metadata(local_root)
        .map_err(|e| format!("本地路径不存在或无法访问 ({}): {}", local_root.display(), e))?;

    if meta.is_file() {
        let name = local_root
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "file".to_string());
        return Ok(TransferManifest {
            is_single_file: true,
            entries: vec![ManifestEntry {
                rel_path: name,
                size: meta.len(),
                is_dir: false,
            }],
            total_files: 1,
            total_bytes: meta.len(),
        });
    }

    let mut entries = Vec::new();
    let mut total_files = 0u64;
    let mut total_bytes = 0u64;
    let mut stack: Vec<(PathBuf, String)> = vec![(local_root.to_path_buf(), String::new())];

    while let Some((dir_path, rel_dir)) = stack.pop() {
        if cancel.is_cancelled() {
            return Err("已取消".to_string());
        }
        let rd = std::fs::read_dir(&dir_path)
            .map_err(|e| format!("读取本地目录失败 ({}): {}", dir_path.display(), e))?;
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let rel_path = if rel_dir.is_empty() {
                name
            } else {
                format!("{}/{}", rel_dir, name)
            };
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_dir() {
                entries.push(ManifestEntry {
                    rel_path: rel_path.clone(),
                    size: 0,
                    is_dir: true,
                });
                stack.push((entry.path(), rel_path));
            } else if ft.is_file() {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                total_files += 1;
                total_bytes += size;
                entries.push(ManifestEntry {
                    rel_path,
                    size,
                    is_dir: false,
                });
            }
        }
    }

    Ok(TransferManifest {
        is_single_file: false,
        entries,
        total_files,
        total_bytes,
    })
}

pub fn clear_local_dir_extras(local_root: &Path, keep_rel_paths: &HashSet<String>) -> Result<(), String> {
    if !local_root.is_dir() {
        return Ok(());
    }
    fn walk_prune(base: &Path, dir: &Path, keep: &HashSet<String>) -> Result<(), String> {
        let rd = std::fs::read_dir(dir).map_err(|e| e.to_string())?;
        for entry in rd.flatten() {
            let p = entry.path();
            let rel = p
                .strip_prefix(base)
                .unwrap_or(&p)
                .to_string_lossy()
                .replace('\\', "/");
            if p.is_dir() {
                if !keep.contains(&rel) {
                    let _ = std::fs::remove_dir_all(&p);
                } else {
                    walk_prune(base, &p, keep)?;
                }
            } else if !keep.contains(&rel) {
                let _ = std::fs::remove_file(&p);
            }
        }
        Ok(())
    }
    walk_prune(local_root, local_root, keep_rel_paths)
}

pub async fn clear_remote_dir_extras(
    sftp: &SftpSession,
    remote_root: &str,
    keep_rel_paths: &HashSet<String>,
    cancel: &CancellationToken,
) -> Result<(), String> {
    let mut dirs_to_check = vec![String::new()];
    let mut dirs_to_remove = Vec::new();

    while let Some(rel_dir) = dirs_to_check.pop() {
        if cancel.is_cancelled() {
            return Err("已取消".to_string());
        }
        let abs_dir = join_posix(remote_root, &rel_dir);
        let Ok(entries) = sftp.read_dir(&abs_dir).await else {
            continue;
        };
        for entry in entries {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let rel = if rel_dir.is_empty() {
                name
            } else {
                format!("{}/{}", rel_dir, name)
            };
            let abs = join_posix(remote_root, &rel);
            if entry.file_type().is_dir() {
                dirs_to_check.push(rel.clone());
                if !keep_rel_paths.contains(&rel) {
                    dirs_to_remove.push(abs);
                }
            } else if !keep_rel_paths.contains(&rel) {
                let _ = sftp.remove_file(&abs).await;
            }
        }
    }

    dirs_to_remove.sort_by(|a, b| b.len().cmp(&a.len()));
    for dir in dirs_to_remove {
        let _ = sftp.remove_dir(&dir).await;
    }
    Ok(())
}

pub async fn download_file_stream<F>(
    sftp: &SftpSession,
    remote_file: &str,
    local_file: &Path,
    cancel: &CancellationToken,
    mut on_chunk: F,
) -> Result<u64, String>
where
    F: FnMut(u64),
{
    if let Some(parent) = local_file.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("创建本地目录失败: {}", e))?;
    }
    let mut rfile = sftp
        .open(remote_file)
        .await
        .map_err(|e| format!("打开远端文件失败 ({}): {}", remote_file, e))?;
    let mut lfile = tokio::fs::File::create(local_file)
        .await
        .map_err(|e| format!("创建本地文件失败 ({}): {}", local_file.display(), e))?;

    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut written = 0u64;
    loop {
        if cancel.is_cancelled() {
            drop(lfile);
            let _ = tokio::fs::remove_file(local_file).await;
            return Err("已取消".to_string());
        }
        let n = rfile
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取远端文件失败: {}", e))?;
        if n == 0 {
            break;
        }
        lfile
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入本地文件失败: {}", e))?;
        written += n as u64;
        on_chunk(n as u64);
    }
    let _ = lfile.flush().await;
    Ok(written)
}

pub async fn upload_file_stream<F>(
    sftp: &SftpSession,
    local_file: &Path,
    remote_file: &str,
    cancel: &CancellationToken,
    mut on_chunk: F,
) -> Result<u64, String>
where
    F: FnMut(u64),
{
    if let Some(idx) = remote_file.rfind('/') {
        let parent = &remote_file[..idx];
        if !parent.is_empty() {
            ensure_remote_dir(sftp, parent).await?;
        }
    }
    let mut lfile = tokio::fs::File::open(local_file)
        .await
        .map_err(|e| format!("打开本地文件失败 ({}): {}", local_file.display(), e))?;
    let mut rfile = sftp
        .create(remote_file)
        .await
        .map_err(|e| format!("创建远端文件失败 ({}): {}", remote_file, e))?;

    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut written = 0u64;
    loop {
        if cancel.is_cancelled() {
            return Err("已取消".to_string());
        }
        let n = lfile
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取本地文件失败: {}", e))?;
        if n == 0 {
            break;
        }
        rfile
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入远端文件失败: {}", e))?;
        written += n as u64;
        on_chunk(n as u64);
    }
    let _ = rfile.flush().await;
    Ok(written)
}
