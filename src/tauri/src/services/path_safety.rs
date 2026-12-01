use crate::models::{SyncDirection, SyncEndpoint, SyncEndpoints, SyncItem, SyncMode};

const HIGH_RISK_LINUX_PATHS: &[&str] = &[
    "/", "~", "/home", "/root", "/etc", "/usr", "/var", "/bin", "/sbin", "/lib", "/lib64",
    "/boot", "/dev", "/proc", "/sys", "/opt", "/run", "/srv", "/tmp",
];

const HIGH_RISK_WIN_DIRS: &[&str] = &[
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "users",
    "system volume information",
    "$recycle.bin",
];

pub struct RiskCheckResult {
    pub blocked: bool,
    pub reason: Option<String>,
}

impl RiskCheckResult {
    pub fn allow() -> Self {
        Self {
            blocked: false,
            reason: None,
        }
    }

    pub fn block(reason: impl Into<String>) -> Self {
        Self {
            blocked: true,
            reason: Some(reason.into()),
        }
    }
}

pub fn normalize_path_for_compare(raw_path: &str, is_windows: bool) -> String {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    if is_windows {
        let replaced = trimmed.replace('/', "\\");
        let mut p = if let Some(rest) = replaced.strip_prefix("\\\\") {
            let mut collapsed = String::from("\\\\");
            let mut prev_bs = false;
            for ch in rest.chars() {
                if ch == '\\' {
                    if !prev_bs {
                        collapsed.push(ch);
                    }
                    prev_bs = true;
                } else {
                    collapsed.push(ch);
                    prev_bs = false;
                }
            }
            collapsed
        } else {
            let mut collapsed = String::new();
            let mut prev_bs = false;
            for ch in replaced.chars() {
                if ch == '\\' {
                    if !prev_bs {
                        collapsed.push(ch);
                    }
                    prev_bs = true;
                } else {
                    collapsed.push(ch);
                    prev_bs = false;
                }
            }
            collapsed
        };

        if p.len() > 3 && p.ends_with('\\') {
            p = p.trim_end_matches('\\').to_string();
        } else if p.len() == 2 && p.as_bytes()[0].is_ascii_alphabetic() && p.as_bytes()[1] == b':'
        {
            p.push('\\');
        }
        return p.to_lowercase();
    }

    let replaced = trimmed.replace('\\', "/");
    let mut collapsed = String::new();
    let mut prev_slash = false;
    for ch in replaced.chars() {
        if ch == '/' {
            if !prev_slash {
                collapsed.push(ch);
            }
            prev_slash = true;
        } else {
            collapsed.push(ch);
            prev_slash = false;
        }
    }
    if collapsed.len() > 1 && collapsed.ends_with('/') {
        collapsed = collapsed.trim_end_matches('/').to_string();
    }
    collapsed
}

pub fn check_high_risk_mirror_target(target_path: &str, is_windows: bool) -> RiskCheckResult {
    let raw = target_path.trim();
    if raw.is_empty() {
        return RiskCheckResult::block("目标路径不能为空");
    }
    if matches!(raw, "." | ".." | "./" | "../") {
        return RiskCheckResult::block(format!("高危相对路径「{}」禁止作为完全同步目标", raw));
    }

    if is_windows {
        let norm = normalize_path_for_compare(raw, true);
        if norm.len() == 3
            && norm.as_bytes()[0].is_ascii_lowercase()
            && &norm[1..] == ":\\"
        {
            return RiskCheckResult::block(format!(
                "高危路径拦截：禁止将磁盘根目录「{}」作为完全同步目标",
                raw
            ));
        }
        if norm.len() > 3
            && norm.as_bytes()[0].is_ascii_lowercase()
            && &norm[1..3] == ":\\"
        {
            let rest = &norm[3..];
            let segments: Vec<&str> = rest.split('\\').filter(|s| !s.is_empty()).collect();
            if segments.len() == 1 && HIGH_RISK_WIN_DIRS.contains(&segments[0]) {
                return RiskCheckResult::block(format!(
                    "高危路径拦截：禁止将系统目录「{}」作为完全同步目标",
                    raw
                ));
            }
            if segments.len() == 2 && segments[0] == "users" {
                return RiskCheckResult::block(format!(
                    "高危路径拦截：禁止将用户主目录「{}」作为完全同步目标",
                    raw
                ));
            }
            if segments.first().copied() == Some("windows") {
                return RiskCheckResult::block(format!(
                    "高危路径拦截：禁止将 Windows 系统目录「{}」作为完全同步目标",
                    raw
                ));
            }
        }
        return RiskCheckResult::allow();
    }

    let norm = normalize_path_for_compare(raw, false);
    if HIGH_RISK_LINUX_PATHS.contains(&norm.as_str()) || norm == "~/" || norm == "$HOME" {
        return RiskCheckResult::block(format!(
            "高危路径拦截：禁止将远端高危目录「{}」作为完全同步目标",
            raw
        ));
    }
    RiskCheckResult::allow()
}

pub fn validate_sync_item_safety(
    direction: SyncDirection,
    mode: SyncMode,
    remote_path: &str,
    local_path: &str,
) -> RiskCheckResult {
    if remote_path.trim().is_empty() || local_path.trim().is_empty() {
        return RiskCheckResult::block("远端路径与本地路径均不能为空");
    }
    if mode != SyncMode::Mirror {
        return RiskCheckResult::allow();
    }
    let is_local_windows = cfg!(target_os = "windows");
    match direction {
        SyncDirection::RemoteToLocal => check_high_risk_mirror_target(local_path, is_local_windows),
        SyncDirection::LocalToRemote => check_high_risk_mirror_target(remote_path, false),
    }
}

pub fn validate_endpoints_safety(endpoints: &SyncEndpoints, mode: SyncMode) -> RiskCheckResult {
    if endpoints.source.path().trim().is_empty() || endpoints.target.path().trim().is_empty() {
        return RiskCheckResult::block("源路径与目标路径均不能为空");
    }
    if mode != SyncMode::Mirror {
        return RiskCheckResult::allow();
    }
    let target_is_win = matches!(endpoints.target, SyncEndpoint::Local { .. }) && cfg!(target_os = "windows");
    check_high_risk_mirror_target(endpoints.target.path(), target_is_win)
}

pub fn paths_conflict(path_a: &str, path_b: &str, is_windows: bool) -> bool {
    let a = normalize_path_for_compare(path_a, is_windows);
    let b = normalize_path_for_compare(path_b, is_windows);
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b {
        return true;
    }
    let sep = if is_windows { '\\' } else { '/' };
    let a_with = if a.ends_with(sep) {
        a.clone()
    } else {
        format!("{}{}", a, sep)
    };
    let b_with = if b.ends_with(sep) {
        b.clone()
    } else {
        format!("{}{}", b, sep)
    };
    b.starts_with(&a_with) || a.starts_with(&b_with)
}

pub fn get_sync_endpoints(item: &SyncItem) -> SyncEndpoints {
    if let Some(ep) = &item.endpoints {
        return ep.clone();
    }
    let local = SyncEndpoint::Local {
        path: item.local_path.clone(),
    };
    let ssh = SyncEndpoint::Ssh {
        device_id: item.server_id.clone(),
        path: item.remote_path.clone(),
    };
    match item.direction {
        SyncDirection::RemoteToLocal => SyncEndpoints {
            source: ssh,
            target: local,
        },
        SyncDirection::LocalToRemote => SyncEndpoints {
            source: local,
            target: ssh,
        },
    }
}

pub fn same_sync_device(a: &SyncEndpoint, b: &SyncEndpoint) -> bool {
    match (a, b) {
        (SyncEndpoint::Local { .. }, SyncEndpoint::Local { .. }) => true,
        (SyncEndpoint::Ssh { device_id: a, .. }, SyncEndpoint::Ssh { device_id: b, .. }) => a == b,
        (SyncEndpoint::Adb { device_id: a, .. }, SyncEndpoint::Adb { device_id: b, .. }) => a == b,
        _ => false,
    }
}

pub fn sync_uses_ssh(item: &SyncItem, server_id: &str) -> bool {
    let ep = get_sync_endpoints(item);
    matches!(&ep.source, SyncEndpoint::Ssh { device_id, .. } if device_id == server_id)
        || matches!(&ep.target, SyncEndpoint::Ssh { device_id, .. } if device_id == server_id)
}

pub fn get_sync_item_display_name(item: &SyncItem) -> String {
    if let Some(name) = &item.name {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let source_path = item
        .endpoints
        .as_ref()
        .map(|e| e.source.path())
        .unwrap_or(item.remote_path.as_str());
    let cleaned = source_path.trim().replace('\\', "/");
    let cleaned = cleaned.trim_end_matches('/');
    cleaned
        .split('/')
        .rfind(|s| !s.is_empty())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if !source_path.is_empty() {
                source_path.to_string()
            } else {
                "未命名同步项".to_string()
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_high_risk_windows_and_linux_targets() {
        assert!(check_high_risk_mirror_target("C:\\", true).blocked);
        assert!(check_high_risk_mirror_target("C:\\Windows\\System32", true).blocked);
        assert!(check_high_risk_mirror_target("C:\\Users\\Alice", true).blocked);
        assert!(!check_high_risk_mirror_target("C:\\Users\\Alice\\Work", true).blocked);
        assert!(check_high_risk_mirror_target("/", false).blocked);
        assert!(check_high_risk_mirror_target("/etc", false).blocked);
        assert!(!check_high_risk_mirror_target("/home/dev/project", false).blocked);
    }

    #[test]
    fn detects_path_conflicts() {
        assert!(paths_conflict("C:\\data\\a", "C:\\data\\a\\sub", true));
        assert!(!paths_conflict("C:\\data\\a", "C:\\data\\ab", true));
        assert!(paths_conflict("/var/log", "/var/log/app", false));
        assert!(!paths_conflict("/var/log", "/var/logs", false));
    }
}
