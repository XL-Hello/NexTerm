pub mod adb_service;
pub mod builtin_env_service;
pub mod config_store;
pub mod file_browser_service;
pub mod local_ssh_session_service;
pub mod mac_lookup_service;
pub mod path_safety;
pub mod quick_commands;
pub mod sftp_transfer;
pub mod ssh_config_service;
pub mod ssh_session_manager;
pub mod sync_engine;
pub mod terminal_cwd;
pub mod terminal_manager;

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

fn default_ssh_config_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".ssh").join("config"))
}

fn expand_home_path(path: &str) -> PathBuf {
    let relative = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\"));
    match (relative, dirs::home_dir()) {
        (Some(relative), Some(home)) => home.join(relative.trim_start_matches(['/', '\\'])),
        _ => PathBuf::from(path),
    }
}

fn write_atomic(path: &Path, contents: &[u8]) -> io::Result<()> {
    write_atomic_checked(path, contents, || Ok(()))
}

fn write_atomic_checked(
    path: &Path,
    contents: &[u8],
    before_replace: impl FnOnce() -> io::Result<()>,
) -> io::Result<()> {
    // Replace the file a symlink points to while keeping the link intact.
    let resolved;
    let (path, permissions) = match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_symlink() => {
            resolved = fs::canonicalize(path)?;
            (
                resolved.as_path(),
                Some(fs::metadata(&resolved)?.permissions()),
            )
        }
        Ok(metadata) => (path, Some(metadata.permissions())),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (path, None),
        Err(error) => return Err(error),
    };
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    #[cfg(windows)]
    let (parent, target) = {
        let parent = fs::canonicalize(parent)?;
        let target = parent.join(path.file_name().ok_or(io::ErrorKind::InvalidInput)?);
        (parent, target)
    };
    #[cfg(windows)]
    let path = target.as_path();
    let temporary = parent.join(format!(".nexterm-{}.tmp", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let target_exists = permissions.is_some();
    let written = (|| {
        file.write_all(contents)?;
        #[cfg(not(windows))]
        if let Some(permissions) = permissions {
            file.set_permissions(permissions)?;
        }
        file.sync_all()
    })();
    drop(file);

    let result = written
        .and_then(|()| before_replace())
        .and_then(|()| replace_file(&temporary, path, target_exists));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(not(windows))]
fn replace_file(temporary: &Path, path: &Path, _target_exists: bool) -> io::Result<()> {
    fs::rename(temporary, path)
}

#[cfg(windows)]
fn replace_file(temporary: &Path, path: &Path, target_exists: bool) -> io::Result<()> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};

    #[link(name = "kernel32")]
    extern "system" {
        fn ReplaceFileW(
            replaced: *const u16,
            replacement: *const u16,
            backup: *const u16,
            flags: u32,
            exclude: *mut c_void,
            reserved: *mut c_void,
        ) -> i32;
        fn MoveFileW(existing: *const u16, new: *const u16) -> i32;
    }

    let wide = |path: &Path| -> Vec<u16> { path.as_os_str().encode_wide().chain([0]).collect() };
    let source = wide(temporary);
    let target = wide(path);
    // Flags of zero require the DACL and other file metadata to be merged successfully.
    let result = unsafe {
        if target_exists {
            ReplaceFileW(
                target.as_ptr(),
                source.as_ptr(),
                null(),
                0,
                null_mut(),
                null_mut(),
            )
        } else {
            MoveFileW(source.as_ptr(), target.as_ptr())
        }
    };
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn atomic_replacement_preserves_the_existing_dacl() {
        fn acl(path: &Path, args: &[&str]) -> Vec<u8> {
            let output = Command::new("icacls.exe")
                .arg(path)
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{:?}", output);
            output.stdout
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ssh config");
        let original = b"# workspace config\r\nHost prod\r\n  User old\r\n";
        fs::write(&path, original).unwrap();
        acl(&path, &["/inheritance:d", "/grant:r", "*S-1-5-32-545:(R)"]);
        let before = acl(&path, &[]);
        let updated = b"# workspace config\r\nHost prod\r\n  User new\r\n";
        write_atomic(&path, updated).unwrap();
        assert_eq!(fs::read(&path).unwrap(), updated);
        assert_eq!(acl(&path, &[]), before);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
