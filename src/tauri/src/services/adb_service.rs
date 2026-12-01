use crate::models::{AdbDevice, AdbSettings, AdbStatus};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tokio::process::Command;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

const MAX_ADB_OUTPUT_BYTES: usize = 8 * 1024 * 1024;

pub fn parse_adb_devices(output: &str) -> Result<Vec<AdbDevice>, String> {
    let lines: Vec<&str> = output.lines().collect();
    let header = lines
        .iter()
        .position(|line| line.trim() == "List of devices attached")
        .ok_or_else(|| "Unexpected output from adb devices".to_string())?;

    let mut devices = Vec::new();
    for line in &lines[header + 1..] {
        let parts: Vec<&str> = line.trim().split_whitespace().collect();
        if parts.len() < 2 || parts[0].starts_with('*') {
            continue;
        }
        let state = if parts[1] == "no" {
            "no permissions".to_string()
        } else {
            parts[1].to_string()
        };
        devices.push(AdbDevice {
            serial: parts[0].to_string(),
            state,
        });
    }
    Ok(devices)
}

pub fn quote_android_path(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn adb_candidates() -> Vec<PathBuf> {
    let bin_name = if cfg!(target_os = "windows") {
        "adb.exe"
    } else {
        "adb"
    };
    let mut list = Vec::new();
    let mut seen = HashSet::new();

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.is_absolute() && seen.insert(candidate.clone()) {
                list.push(candidate);
            }
        }
    }

    for env_key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Ok(sdk) = std::env::var(env_key) {
            if !sdk.trim().is_empty() {
                let candidate = PathBuf::from(sdk.trim()).join("platform-tools").join(bin_name);
                if seen.insert(candidate.clone()) {
                    list.push(candidate);
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let candidate = PathBuf::from(local_app_data)
            .join("Android")
            .join("Sdk")
            .join("platform-tools")
            .join(bin_name);
        if seen.insert(candidate.clone()) {
            list.push(candidate);
        }
    }

    #[cfg(target_os = "macos")]
    if let Some(home) = dirs::home_dir() {
        for candidate in [
            home.join("Library/Android/sdk/platform-tools/adb"),
            PathBuf::from("/opt/homebrew/bin/adb"),
            PathBuf::from("/usr/local/bin/adb"),
        ] {
            if seen.insert(candidate.clone()) {
                list.push(candidate);
            }
        }
    }

    #[cfg(target_os = "linux")]
    if let Some(home) = dirs::home_dir() {
        for candidate in [
            home.join("Android/Sdk/platform-tools/adb"),
            PathBuf::from("/usr/bin/adb"),
            PathBuf::from("/usr/local/bin/adb"),
        ] {
            if seen.insert(candidate.clone()) {
                list.push(candidate);
            }
        }
    }

    list
}

pub async fn run_adb_command(
    executable: &str,
    args: &[String],
    cancel: &CancellationToken,
    timeout_ms: Option<u64>,
) -> Result<String, String> {
    if cancel.is_cancelled() {
        return Err("ADB command cancelled".to_string());
    }

    let mut cmd = Command::new(executable);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x08000000);
    }

    let child = cmd.spawn().map_err(|e| format!("Failed to spawn ADB: {}", e))?;

    let wait_fut = async {
        let output = child
            .wait_with_output()
            .await
            .map_err(|e| format!("ADB wait failed: {}", e))?;
        if output.stdout.len() + output.stderr.len() > MAX_ADB_OUTPUT_BYTES {
            return Err("ADB output exceeded the buffer limit".to_string());
        }
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                format!("ADB exited with code {:?}", output.status.code())
            } else {
                stderr
            });
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    };

    tokio::select! {
        _ = cancel.cancelled() => Err("ADB command cancelled".to_string()),
        res = async {
            if let Some(ms) = timeout_ms {
                tokio::time::timeout(std::time::Duration::from_millis(ms), wait_fut)
                    .await
                    .unwrap_or_else(|_| Err("ADB command timed out".to_string()))
            } else {
                wait_fut.await
            }
        } => res
    }
}

#[derive(Debug, Clone)]
pub enum AdbEvent {
    Status(AdbStatus),
    Devices(Vec<AdbDevice>),
    Reset,
}

pub struct AdbService {
    status: RwLock<AdbStatus>,
    lifetime: RwLock<CancellationToken>,
    events_tx: broadcast::Sender<AdbEvent>,
}

impl AdbService {
    pub fn new(settings: AdbSettings) -> Arc<Self> {
        let (events_tx, _) = broadcast::channel(64);
        Arc::new(Self {
            status: RwLock::new(AdbStatus {
                enabled: settings.enabled,
                manual_path: settings.manual_path,
                executable: None,
                version: None,
                detection_error: None,
                devices: Vec::new(),
                query_error: None,
                refreshing: false,
            }),
            lifetime: RwLock::new(CancellationToken::new()),
            events_tx,
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<AdbEvent> {
        self.events_tx.subscribe()
    }

    pub fn get_status(&self) -> AdbStatus {
        self.status.read().unwrap().clone()
    }

    fn emit_status(&self) {
        let st = self.get_status();
        let _ = self.events_tx.send(AdbEvent::Status(st));
    }

    pub fn current_token(&self) -> CancellationToken {
        self.lifetime.read().unwrap().clone()
    }

    pub async fn set_settings(self: &Arc<Self>, settings: AdbSettings) -> AdbStatus {
        let changed = {
            let st = self.status.read().unwrap();
            st.enabled != settings.enabled || st.manual_path != settings.manual_path
        };
        if !changed {
            return self.detect().await;
        }

        self.reset();
        {
            let mut st = self.status.write().unwrap();
            st.enabled = settings.enabled;
            st.manual_path = settings.manual_path;
            st.executable = None;
            st.version = None;
            st.detection_error = None;
            st.query_error = None;
            st.devices.clear();
            st.refreshing = false;
        }
        self.emit_status();
        self.detect().await
    }

    fn reset(&self) {
        let mut token = self.lifetime.write().unwrap();
        token.cancel();
        *token = CancellationToken::new();
        let _ = self.events_tx.send(AdbEvent::Reset);
    }

    pub async fn detect(self: &Arc<Self>) -> AdbStatus {
        let (enabled, manual_path) = {
            let st = self.status.read().unwrap();
            (st.enabled, st.manual_path.clone())
        };
        if !enabled {
            return self.get_status();
        }

        let token = self.current_token();
        let mut found_exec: Option<String> = None;
        let mut det_err: Option<String> = None;

        if !manual_path.trim().is_empty() {
            let p = Path::new(manual_path.trim());
            if p.is_file() {
                found_exec = Some(manual_path.trim().to_string());
            } else {
                det_err = Some(format!("指定的 ADB 可执行文件不存在: {}", manual_path.trim()));
            }
        } else {
            for candidate in adb_candidates() {
                if candidate.is_file() {
                    found_exec = Some(candidate.to_string_lossy().to_string());
                    break;
                }
            }
            if found_exec.is_none() {
                det_err = Some("未在 PATH 或 Android SDK 目录中检测到 adb".to_string());
            }
        }

        if let Some(exec) = found_exec {
            match run_adb_command(&exec, &["version".to_string()], &token, Some(5000)).await {
                Ok(out) => {
                    let version = out.lines().next().map(|l| l.trim().to_string());
                    {
                        let mut st = self.status.write().unwrap();
                        st.executable = Some(exec);
                        st.version = version;
                        st.detection_error = None;
                    }
                    self.emit_status();
                    self.start_polling_loop();
                    return self.refresh_devices().await;
                }
                Err(e) => {
                    let mut st = self.status.write().unwrap();
                    st.executable = None;
                    st.version = None;
                    st.detection_error = Some(e);
                    st.devices.clear();
                }
            }
        } else {
            let mut st = self.status.write().unwrap();
            st.executable = None;
            st.version = None;
            st.detection_error = det_err;
            st.devices.clear();
        }

        self.emit_status();
        self.get_status()
    }

    fn start_polling_loop(self: &Arc<Self>) {
        let svc = Arc::clone(self);
        let token = self.current_token();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(5));
            interval.tick().await;
            loop {
                tokio::select! {
                    _ = token.cancelled() => break,
                    _ = interval.tick() => {
                        let _ = svc.refresh_devices().await;
                    }
                }
            }
        });
    }

    pub async fn refresh_devices(&self) -> AdbStatus {
        let (enabled, exec) = {
            let st = self.status.read().unwrap();
            (st.enabled, st.executable.clone())
        };
        if !enabled {
            return self.get_status();
        }
        let Some(executable) = exec else {
            return self.get_status();
        };

        {
            let mut st = self.status.write().unwrap();
            if st.refreshing {
                return st.clone();
            }
            st.refreshing = true;
        }
        self.emit_status();

        let token = self.current_token();
        let res = run_adb_command(&executable, &["devices".to_string()], &token, Some(5000)).await;
        let devices_for_event = {
            let mut st = self.status.write().unwrap();
            st.refreshing = false;
            match res.and_then(|out| parse_adb_devices(&out)) {
                Ok(devices) => {
                    st.devices = devices.clone();
                    st.query_error = None;
                    Some(devices)
                }
                Err(e) => {
                    st.query_error = Some(e);
                    None
                }
            }
        };
        self.emit_status();
        if let Some(devices) = devices_for_event {
            let _ = self.events_tx.send(AdbEvent::Devices(devices));
        }
        self.get_status()
    }

    pub async fn exec_for_device(
        &self,
        serial: &str,
        args: &[String],
        cancel: &CancellationToken,
        timeout_ms: Option<u64>,
    ) -> Result<String, String> {
        let exec = {
            let st = self.status.read().unwrap();
            if !st.enabled {
                return Err("ADB 未启用".to_string());
            }
            st.executable
                .clone()
                .ok_or_else(|| "未检测到可用的 ADB 可执行文件".to_string())?
        };
        let mut full_args = vec!["-s".to_string(), serial.to_string()];
        full_args.extend_from_slice(args);
        run_adb_command(&exec, &full_args, cancel, timeout_ms).await
    }

    pub fn dispose(&self) {
        self.lifetime.write().unwrap().cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_adb_devices_output() {
        let raw = "List of devices attached\nemulator-5554\tdevice\nABCD1234\tno permissions\n* daemon started\n";
        let devices = parse_adb_devices(raw).unwrap();
        assert_eq!(devices.len(), 2);
        assert_eq!(devices[0].serial, "emulator-5554");
        assert_eq!(devices[0].state, "device");
        assert_eq!(devices[1].serial, "ABCD1234");
        assert_eq!(devices[1].state, "no permissions");
    }
}
