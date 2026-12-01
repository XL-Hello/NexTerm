use crate::models::{BuiltinEnvInfo, BuiltinEnvKind};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use tokio::process::Command;

#[derive(Debug, Clone)]
struct DiscoveredEnv {
    id: String,
    name: String,
    kind: BuiltinEnvKind,
    executable: String,
}

/// Parses raw stdout bytes from `wsl.exe -l -q` (UTF-16LE with/without BOM or UTF-8).
pub fn parse_wsl_distro_output(bytes: &[u8]) -> Vec<String> {
    if bytes.is_empty() {
        return Vec::new();
    }
    let has_utf16_bom = bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xfe;
    let has_nul = bytes.contains(&0);

    let text = if has_utf16_bom || has_nul {
        let slice = if has_utf16_bom { &bytes[2..] } else { bytes };
        let u16s: Vec<u16> = slice
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };

    let mut seen = HashSet::new();
    let mut distros = Vec::new();
    for raw_line in text.replace('\u{FEFF}', "").replace('\0', "").lines() {
        let name = raw_line.trim();
        if !name.is_empty() && seen.insert(name.to_string()) {
            distros.push(name.to_string());
        }
    }
    distros
}

pub struct BuiltinEnvService;

impl BuiltinEnvService {
    pub fn new() -> Self {
        Self
    }

    fn discover_local_shells(&self) -> Vec<DiscoveredEnv> {
        let mut shells = Vec::new();

        #[cfg(target_os = "windows")]
        {
            shells.push(DiscoveredEnv {
                id: "builtin:powershell".to_string(),
                name: "PowerShell".to_string(),
                kind: BuiltinEnvKind::Local,
                executable: "powershell.exe".to_string(),
            });

            for candidate in [
                r"C:\Program Files\PowerShell\7\pwsh.exe",
                r"C:\Program Files (x86)\PowerShell\7\pwsh.exe",
            ] {
                if Path::new(candidate).is_file() {
                    shells.push(DiscoveredEnv {
                        id: "builtin:pwsh".to_string(),
                        name: "PowerShell 7".to_string(),
                        kind: BuiltinEnvKind::Local,
                        executable: candidate.to_string(),
                    });
                    break;
                }
            }

            shells.push(DiscoveredEnv {
                id: "builtin:cmd".to_string(),
                name: "Command Prompt (CMD)".to_string(),
                kind: BuiltinEnvKind::Local,
                executable: "cmd.exe".to_string(),
            });

            let mut git_bash_candidates = vec![
                r"C:\Program Files\Git\bin\bash.exe".to_string(),
                r"C:\Program Files (x86)\Git\bin\bash.exe".to_string(),
            ];
            if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
                if !local_app_data.trim().is_empty() {
                    git_bash_candidates.push(format!(
                        r"{}\Programs\Git\bin\bash.exe",
                        local_app_data.trim()
                    ));
                }
            }
            if let Some(found) = git_bash_candidates
                .into_iter()
                .find(|c| Path::new(c).is_file())
            {
                shells.push(DiscoveredEnv {
                    id: "builtin:git-bash".to_string(),
                    name: "Git Bash".to_string(),
                    kind: BuiltinEnvKind::Local,
                    executable: found,
                });
            }
        }

        #[cfg(not(target_os = "windows"))]
        {
            let candidates = [
                ("builtin:zsh", "Zsh", &["/bin/zsh", "/usr/bin/zsh", "/opt/homebrew/bin/zsh"][..]),
                ("builtin:bash", "Bash", &["/bin/bash", "/usr/bin/bash", "/opt/homebrew/bin/bash"][..]),
                ("builtin:fish", "Fish", &["/opt/homebrew/bin/fish", "/usr/local/bin/fish", "/usr/bin/fish"][..]),
                ("builtin:sh", "Shell (sh)", &["/bin/sh"][..]),
            ];
            for (id, name, paths) in candidates {
                if let Some(found) = paths.iter().find(|p| Path::new(p).is_file()) {
                    shells.push(DiscoveredEnv {
                        id: id.to_string(),
                        name: name.to_string(),
                        kind: BuiltinEnvKind::Local,
                        executable: (*found).to_string(),
                    });
                }
            }
        }

        shells
    }

    async fn discover_wsl_distros(&self) -> Vec<DiscoveredEnv> {
        #[cfg(target_os = "windows")]
        {
            let mut cmd = Command::new("wsl.exe");
            cmd.args(["-l", "-q"]);
            #[cfg(target_os = "windows")]
            {
                cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
            }
            let output = tokio::time::timeout(
                std::time::Duration::from_millis(1500),
                cmd.output(),
            )
            .await;

            if let Ok(Ok(out)) = output {
                if out.status.success() {
                    return parse_wsl_distro_output(&out.stdout)
                        .into_iter()
                        .map(|distro| DiscoveredEnv {
                            id: format!("builtin:wsl:{}", distro),
                            name: format!("WSL: {}", distro),
                            kind: BuiltinEnvKind::Wsl,
                            executable: "wsl.exe".to_string(),
                        })
                        .collect();
                }
            }
            Vec::new()
        }
        #[cfg(not(target_os = "windows"))]
        {
            Vec::new()
        }
    }

    pub async fn discover(
        &self,
        visibility: Option<&HashMap<String, bool>>,
    ) -> Vec<BuiltinEnvInfo> {
        let mut envs = self.discover_local_shells();
        envs.extend(self.discover_wsl_distros().await);

        envs.into_iter()
            .map(|env| {
                let visible = visibility
                    .and_then(|map| map.get(&env.id).copied())
                    .unwrap_or(true);
                BuiltinEnvInfo {
                    id: env.id,
                    name: env.name,
                    kind: env.kind,
                    executable: env.executable,
                    visible_in_terminal: visible,
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_utf16le_wsl_output() {
        let mut bytes = vec![0xff, 0xfe];
        for ch in "Ubuntu\r\nDebian\r\nUbuntu\r\n".encode_utf16() {
            bytes.extend_from_slice(&ch.to_le_bytes());
        }
        assert_eq!(parse_wsl_distro_output(&bytes), vec!["Ubuntu", "Debian"]);
    }

    #[test]
    fn parses_utf8_wsl_output() {
        assert_eq!(
            parse_wsl_distro_output(b"Ubuntu-22.04\nAlpine\n"),
            vec!["Ubuntu-22.04", "Alpine"]
        );
    }
}
