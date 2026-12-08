use crate::models::{
    LocalSshDataEvent, LocalSshExitedEvent, LocalSshSessionInfo, LocalSshSessionMode,
    LocalSshSessionStartInput,
};
use portable_pty::{native_pty_system, Child, CommandBuilder, ExitStatus, PtySize};
use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub enum LocalSshEvent {
    Data(LocalSshDataEvent),
    Exited(LocalSshExitedEvent),
}

const PTY_IO_CAPACITY: usize = 32;
const OUTPUT_CAPACITY: usize = 128;
const PROCESS_POLL_INTERVAL: Duration = Duration::from_millis(50);
const TERMINATION_TIMEOUT: Duration = Duration::from_secs(5);
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(10);

type PtyResult = Result<(), String>;
type Reply = oneshot::Sender<PtyResult>;

enum PtyOperation {
    Write(String),
    Resize(PtySize),
}

struct Session {
    io: Mutex<Option<mpsc::Sender<(PtyOperation, Reply)>>>,
    close: mpsc::Sender<Reply>,
    cleaned_up: watch::Receiver<bool>,
    discard_output: CancellationToken,
}

#[derive(Default)]
struct Sessions {
    closed: bool,
    active: HashMap<String, Arc<Session>>,
}

pub struct LocalSshSessionService {
    sessions: Arc<Mutex<Sessions>>,
    events: mpsc::Sender<LocalSshEvent>,
}

impl LocalSshSessionService {
    pub fn new() -> (Self, mpsc::Receiver<LocalSshEvent>) {
        let (events, receiver) = mpsc::channel(OUTPUT_CAPACITY);
        (
            Self {
                sessions: Arc::default(),
                events,
            },
            receiver,
        )
    }

    pub fn start_session(
        &self,
        config_path: Option<&Path>,
        input: LocalSshSessionStartInput,
    ) -> Result<LocalSshSessionInfo, String> {
        let args = ssh_args(config_path, &input)?;
        let ssh = find_ssh()?;
        let command_display = std::iter::once(ssh.as_os_str())
            .chain(args.iter().map(OsString::as_os_str))
            .map(|arg| {
                let arg = arg.to_string_lossy();
                if arg.chars().any(char::is_whitespace) || arg.contains('"') {
                    format!("\"{}\"", arg.replace('"', "\\\""))
                } else {
                    arg.into_owned()
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        let mut command = CommandBuilder::new(&ssh);
        command.args(args);
        command.env("TERM", "xterm-256color");
        // Use the same working directory as SSH config file operations for relative paths.
        command.cwd(std::env::current_dir().map_err(|error| error.to_string())?);

        let pty = native_pty_system()
            .openpty(pty_size(input.cols.unwrap_or(80), input.rows.unwrap_or(24)))
            .map_err(|error| format!("Could not allocate an SSH terminal: {error}"))?;
        let reader = pty
            .master
            .try_clone_reader()
            .map_err(|error| error.to_string())?;
        let mut writer = pty
            .master
            .take_writer()
            .map_err(|error| error.to_string())?;
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.closed {
            return Err("Local SSH sessions have been closed".into());
        }
        let mut child = pty
            .slave
            .spawn_command(command)
            .map_err(|error| format!("Could not start {}: {error}", ssh.display()))?;
        drop(pty.slave);

        let session_id = Uuid::new_v4().to_string();
        let (io, mut io_rx) = mpsc::channel(PTY_IO_CAPACITY);
        let (close, mut close_rx) = mpsc::channel(1);
        let (cleanup_tx, cleaned_up) = watch::channel(false);
        let session = Arc::new(Session {
            io: Mutex::new(Some(io)),
            close,
            cleaned_up,
            discard_output: CancellationToken::new(),
        });
        sessions
            .active
            .insert(session_id.clone(), Arc::clone(&session));
        drop(sessions);

        let master = Arc::new(Mutex::new(Some(pty.master)));
        let io_master = Arc::clone(&master);
        let stop_io = CancellationToken::new();
        let io_stopped = stop_io.clone();
        let io_thread = thread::spawn(move || {
            while let Some((operation, reply)) = io_rx.blocking_recv() {
                if io_stopped.is_cancelled() {
                    break;
                }
                let result = match operation {
                    PtyOperation::Write(data) => writer
                        .write_all(data.as_bytes())
                        .and_then(|()| writer.flush())
                        .map_err(|error| error.to_string()),
                    PtyOperation::Resize(size) => {
                        let master = io_master.lock().unwrap();
                        master.as_ref().map_or(Ok(()), |master| {
                            master.resize(size).map_err(|error| error.to_string())
                        })
                    }
                };
                let _ = reply.send(result);
            }
        });

        let events = self.events.clone();
        let discard_output = session.discard_output.clone();
        let read_id = session_id.clone();
        let read_thread = thread::spawn(move || {
            read_output(reader, |data| {
                let mut event = LocalSshEvent::Data(LocalSshDataEvent {
                    session_id: read_id.clone(),
                    data,
                });
                while !discard_output.is_cancelled() {
                    match events.try_send(event) {
                        Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => break,
                        Err(mpsc::error::TrySendError::Full(pending)) => {
                            event = pending;
                            thread::sleep(Duration::from_millis(5));
                        }
                    }
                }
            })
        });

        let sessions = Arc::clone(&self.sessions);
        let events = self.events.clone();
        let wait_id = session_id.clone();
        thread::spawn(move || {
            let status = supervise_child(&mut *child, &mut close_rx, &session.discard_output);
            drop(close_rx);
            stop_io.cancel();
            session.io.lock().unwrap().take();
            // The reader stays alive while ClosePseudoConsole drains its pipe.
            drop(master.lock().unwrap().take());
            let _ = io_thread.join();
            let read_result = read_thread.join().unwrap_or_else(|_| {
                Err(io::Error::other("SSH output thread stopped unexpectedly"))
            });
            drop(child);
            sessions.lock().unwrap().active.remove(&wait_id);
            cleanup_tx.send_replace(true);
            let _ = events.blocking_send(LocalSshEvent::Exited(LocalSshExitedEvent {
                session_id: wait_id,
                exit_code: Some(status.exit_code()),
                error: read_result.err().map(|error| error.to_string()),
            }));
        });

        Ok(LocalSshSessionInfo {
            session_id,
            command_display,
        })
    }

    fn session(&self, session_id: &str) -> Option<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap()
            .active
            .get(session_id)
            .cloned()
    }

    pub async fn write(&self, session_id: &str, data: String) -> PtyResult {
        self.session(session_id)
            .ok_or_else(|| "Local SSH session has ended".to_string())?
            .run_io(PtyOperation::Write(data))
            .await
    }

    pub async fn resize(&self, session_id: &str, cols: u16, rows: u16) -> PtyResult {
        match self.session(session_id) {
            Some(session) => {
                session
                    .run_io(PtyOperation::Resize(pty_size(cols, rows)))
                    .await
            }
            None => Ok(()),
        }
    }

    pub async fn close_session(&self, session_id: &str) -> PtyResult {
        let Some(session) = self.session(session_id) else {
            return Ok(());
        };
        let (reply, result) = oneshot::channel();
        if session.close.send(reply).await.is_ok() {
            if let Ok(result) = result.await {
                result?;
            }
        }
        // The process has exited. Unblock a reader waiting on a full event queue.
        session.discard_output.cancel();
        let mut cleaned_up = session.cleaned_up.clone();
        tokio::time::timeout(CLEANUP_TIMEOUT, cleaned_up.wait_for(|done| *done))
            .await
            .map_err(|_| "Timed out waiting for SSH terminal cleanup".to_string())?
            .map_err(|_| "SSH terminal cleanup worker stopped unexpectedly".to_string())?;
        Ok(())
    }

    pub async fn close_all(&self) {
        let active = {
            let mut sessions = self.sessions.lock().unwrap();
            sessions.closed = true;
            sessions.active.keys().cloned().collect::<Vec<_>>()
        };
        for id in active {
            if let Err(error) = self.close_session(&id).await {
                tracing::warn!(session_id = %id, %error, "Could not close local SSH session");
            }
        }
    }
}

impl Session {
    async fn run_io(&self, operation: PtyOperation) -> PtyResult {
        let (reply, result) = oneshot::channel();
        {
            let io = self.io.lock().unwrap();
            let Some(io) = io.as_ref() else {
                return if matches!(operation, PtyOperation::Resize(_)) {
                    Ok(())
                } else {
                    Err("Local SSH session has ended".into())
                };
            };
            io.try_send((operation, reply))
                .map_err(|error| match error {
                    mpsc::error::TrySendError::Full(_) => "Local SSH terminal input queue is full",
                    mpsc::error::TrySendError::Closed(_) => "Local SSH session has ended",
                })?;
        }
        result
            .await
            .map_err(|_| "Local SSH session has ended".to_string())?
    }
}

fn supervise_child(
    child: &mut dyn Child,
    close_rx: &mut mpsc::Receiver<Reply>,
    discard_output: &CancellationToken,
) -> ExitStatus {
    let mut poll_failed = false;
    loop {
        if let Ok(reply) = close_rx.try_recv() {
            match terminate_child(child) {
                Ok(status) => {
                    discard_output.cancel();
                    let _ = reply.send(Ok(()));
                    return status;
                }
                Err(error) => {
                    let _ = reply.send(Err(format!("Could not terminate OpenSSH: {error}")));
                }
            }
        }
        match poll_child(child) {
            Ok(Some(status)) => return status,
            Ok(None) => poll_failed = false,
            Err(error) if !poll_failed => {
                tracing::warn!(%error, "Could not check OpenSSH process status");
                poll_failed = true;
            }
            Err(_) => {}
        }
        thread::sleep(PROCESS_POLL_INTERVAL);
    }
}

#[cfg(windows)]
mod win_process {
    use super::*;
    use std::os::windows::io::RawHandle;

    #[link(name = "kernel32")]
    extern "system" {
        fn TerminateProcess(process: RawHandle, exit_code: u32) -> i32;
        fn WaitForSingleObject(handle: RawHandle, milliseconds: u32) -> u32;
    }

    fn wait_for_exit(handle: RawHandle, milliseconds: u32) -> io::Result<bool> {
        match unsafe { WaitForSingleObject(handle, milliseconds) } {
            0 => Ok(true),
            0x102 => Ok(false),
            _ => Err(io::Error::last_os_error()),
        }
    }

    fn process_handle(child: &dyn Child) -> io::Result<RawHandle> {
        child
            .as_raw_handle()
            .ok_or_else(|| io::Error::other("Missing OpenSSH process handle"))
    }

    pub(super) fn poll_child(child: &mut dyn Child) -> io::Result<Option<ExitStatus>> {
        if wait_for_exit(process_handle(child)?, 0)? {
            child.wait().map(Some)
        } else {
            Ok(None)
        }
    }

    pub(super) fn terminate_child(child: &mut dyn Child) -> io::Result<ExitStatus> {
        let handle = process_handle(child)?;
        if wait_for_exit(handle, 0)? {
            return child.wait();
        }
        // Use the handle owned by the PTY child to avoid PID reuse and the inverted
        // return value in portable-pty 0.8.1's Windows killer.
        if unsafe { TerminateProcess(handle, 1) } == 0 {
            let error = io::Error::last_os_error();
            return if wait_for_exit(handle, 0)? {
                child.wait()
            } else {
                Err(error)
            };
        }
        if wait_for_exit(handle, TERMINATION_TIMEOUT.as_millis() as u32)? {
            child.wait()
        } else {
            Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "OpenSSH is still running",
            ))
        }
    }
}

#[cfg(windows)]
use win_process::{poll_child, terminate_child};

#[cfg(not(windows))]
fn poll_child(child: &mut dyn Child) -> io::Result<Option<ExitStatus>> {
    child.try_wait()
}

#[cfg(not(windows))]
fn terminate_child(child: &mut dyn Child) -> io::Result<ExitStatus> {
    if let Some(status) = child.try_wait()? {
        return Ok(status);
    }
    let termination = child.kill();
    let deadline = std::time::Instant::now() + TERMINATION_TIMEOUT;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if termination.is_err() || std::time::Instant::now() >= deadline {
            return termination.and(Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "OpenSSH is still running",
            )));
        }
        thread::sleep(PROCESS_POLL_INTERVAL);
    }
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(1, i16::MAX as u16),
        rows: rows.clamp(1, i16::MAX as u16),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn find_ssh() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        let system_root = std::env::var_os("SystemRoot");
        let system_ssh =
            system_root.map(|root| PathBuf::from(root).join(r"System32\OpenSSH\ssh.exe"));
        let default_ssh = PathBuf::from(r"C:\Windows\System32\OpenSSH\ssh.exe");
        if let Some(path) = system_ssh
            .into_iter()
            .chain([default_ssh])
            .find(|path| path.is_file())
        {
            return Ok(path);
        }
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    let names = if cfg!(windows) {
        ["ssh.exe", "ssh"]
    } else {
        ["ssh", "ssh.exe"]
    };
    std::env::split_paths(&path)
        .filter(|dir| !dir.as_os_str().is_empty())
        .flat_map(|dir| names.map(|name| dir.join(name)))
        .find(|candidate| candidate.is_file())
        .ok_or_else(|| "OpenSSH client was not found in the system directory or PATH".to_string())
}

fn ssh_args(
    config_path: Option<&Path>,
    input: &LocalSshSessionStartInput,
) -> Result<Vec<OsString>, String> {
    match input.mode {
        LocalSshSessionMode::SavedHost => {
            let host = destination(input.host.as_deref(), "Host")?;
            let config_path =
                config_path.ok_or_else(|| "SSH config path is missing".to_string())?;
            Ok(vec![
                "-F".into(),
                config_path.as_os_str().into(),
                host.into(),
            ])
        }
        LocalSshSessionMode::AdhocForm => {
            let host_name = destination(input.host_name.as_deref(), "HostName")?;
            let mut args = vec![
                "-F".into(),
                "none".into(),
                "-o".into(),
                "StrictHostKeyChecking=ask".into(),
            ];
            if let Some(path) = nonempty(input.identity_file.as_deref()) {
                if path.contains('\0') {
                    return Err("IdentityFile cannot contain NUL".into());
                }
                args.push("-i".into());
                args.push(super::expand_home_path(path).into_os_string());
            }
            let target = if let Some(user) = nonempty(input.user.as_deref()) {
                let user = destination(Some(user), "User")?;
                format!("{user}@{host_name}")
            } else {
                host_name.to_owned()
            };
            args.push(target.into());
            Ok(args)
        }
    }
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn destination<'a>(value: Option<&'a str>, field: &str) -> Result<&'a str, String> {
    nonempty(value)
        .filter(|value| {
            !value.starts_with('-')
                && !value.contains('@')
                && !value.chars().any(|c| c.is_whitespace() || c.is_control())
        })
        .ok_or_else(|| format!("{field} is missing or invalid"))
}

fn read_output(mut reader: impl Read, mut on_data: impl FnMut(String)) -> io::Result<()> {
    let mut chunk = [0; 4096];
    let mut pending = Vec::with_capacity(chunk.len() + 3);
    let result = loop {
        match reader.read(&mut chunk) {
            Ok(0) => break Ok(()),
            Ok(count) => {
                pending.extend_from_slice(&chunk[..count]);
                let used = complete_utf8_prefix(&pending);
                if used != 0 {
                    on_data(String::from_utf8_lossy(&pending[..used]).into_owned());
                    pending.drain(..used);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if error.kind() == io::ErrorKind::BrokenPipe => break Ok(()),
            Err(error) => break Err(error),
        }
    };
    if !pending.is_empty() {
        on_data(String::from_utf8_lossy(&pending).into_owned());
    }
    result
}

fn complete_utf8_prefix(bytes: &[u8]) -> usize {
    let mut start = 0;
    while let Err(error) = std::str::from_utf8(&bytes[start..]) {
        start += error.valid_up_to();
        match error.error_len() {
            Some(invalid) => start += invalid,
            None => return start,
        }
    }
    bytes.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(mode: LocalSshSessionMode) -> LocalSshSessionStartInput {
        LocalSshSessionStartInput {
            mode,
            host: None,
            host_name: None,
            user: None,
            identity_file: None,
            cols: None,
            rows: None,
        }
    }

    #[test]
    fn builds_saved_host_arguments_with_one_config_path_argument() {
        let mut input = input(LocalSshSessionMode::SavedHost);
        input.host = Some("dev-box".into());
        input.host_name = Some("ignored.example.test".into());
        let config = Path::new("folder with spaces/config");
        assert_eq!(
            ssh_args(Some(config), &input).unwrap(),
            ["-F", "folder with spaces/config", "dev-box"]
        );
        assert!(ssh_args(None, &input).is_err());
    }

    #[test]
    fn builds_adhoc_arguments_with_host_key_confirmation_and_tilde_expansion() {
        let mut input = input(LocalSshSessionMode::AdhocForm);
        input.host_name = Some("example.test".into());
        assert_eq!(
            ssh_args(None, &input).unwrap(),
            [
                "-F",
                "none",
                "-o",
                "StrictHostKeyChecking=ask",
                "example.test"
            ]
        );
        input.user = Some(" dev ".into());
        let key = dirs::home_dir().unwrap().join("my key").into_os_string();
        for path in ["~/my key", r"~\my key"] {
            input.identity_file = Some(path.into());
            assert_eq!(
                ssh_args(None, &input).unwrap(),
                [
                    "-F".into(),
                    "none".into(),
                    "-o".into(),
                    "StrictHostKeyChecking=ask".into(),
                    "-i".into(),
                    key.clone(),
                    "dev@example.test".into()
                ]
            );
        }
        assert_eq!(
            super::super::expand_home_path("relative key"),
            Path::new("relative key")
        );
    }

    #[test]
    fn rejects_missing_and_option_like_destinations() {
        let mut saved = input(LocalSshSessionMode::SavedHost);
        for alias in [None, Some("-V".into()), Some("foo bar".into())] {
            saved.host = alias;
            assert!(ssh_args(Some(Path::new("config")), &saved).is_err());
        }
        let mut adhoc = input(LocalSshSessionMode::AdhocForm);
        adhoc.host_name = Some("-oProxyCommand=bad".into());
        assert!(ssh_args(None, &adhoc).is_err());
        adhoc.host_name = Some("example.test".into());
        adhoc.user = Some("user@other".into());
        assert!(ssh_args(None, &adhoc).is_err());
    }

    #[test]
    fn decodes_multibyte_output_across_the_read_boundary_and_flushes_invalid_bytes() {
        let mut data = vec![b'x'; 4095];
        data.extend_from_slice("终端🙂".as_bytes());
        data.extend_from_slice(&[0xff, b'!', 0xe4, 0xb8]);
        let mut received = Vec::new();
        read_output(&data[..], |chunk| received.push(chunk)).unwrap();
        assert_eq!(received.len(), 3);
        assert_eq!(received[0], "x".repeat(4095));
        assert_eq!(received[1], "终端🙂�!");
        assert_eq!(received[2], "�");
    }

    #[tokio::test]
    #[ignore = "requires the system OpenSSH client and a working PTY"]
    async fn open_ssh_reports_output_before_the_process_exit() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config with spaces");
        std::fs::write(&config, "NexTermTestUnsupportedOption yes\n").unwrap();
        let mut input = input(LocalSshSessionMode::SavedHost);
        input.host = Some("unused.test".into());
        let (service, mut events) = LocalSshSessionService::new();
        let session = service.start_session(Some(&config), input).unwrap();
        let completed = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            let mut output = String::new();
            loop {
                match events.recv().await.unwrap() {
                    LocalSshEvent::Data(event) => {
                        assert_eq!(event.session_id, session.session_id);
                        output.push_str(&event.data);
                    }
                    LocalSshEvent::Exited(event) => break (output, event),
                }
            }
        })
        .await;
        assert_eq!(service.close_session(&session.session_id).await, Ok(()));
        service.close_all().await;
        let (output, event) = completed.unwrap();
        assert_eq!(event.session_id, session.session_id);
        assert_eq!(event.exit_code, Some(255));
        assert!(event.error.is_none(), "{:?}", event.error);
        assert!(
            output
                .to_ascii_lowercase()
                .contains("nextermtestunsupportedoption"),
            "{output}"
        );
    }

    #[tokio::test]
    async fn closing_failure_leaves_the_session_available_for_retry() {
        let (service, _) = LocalSshSessionService::new();
        let (close, mut requests) = mpsc::channel::<Reply>(1);
        let (cleanup_tx, cleaned_up) = watch::channel(false);
        let session = Arc::new(Session {
            io: Mutex::new(None),
            close,
            cleaned_up,
            discard_output: CancellationToken::new(),
        });
        let sessions = Arc::clone(&service.sessions);
        sessions
            .lock()
            .unwrap()
            .active
            .insert("ssh".into(), session);
        let worker = tokio::spawn(async move {
            requests
                .recv()
                .await
                .unwrap()
                .send(Err("Access denied".into()))
                .unwrap();
            requests.recv().await.unwrap().send(Ok(())).unwrap();
            sessions.lock().unwrap().active.remove("ssh");
            cleanup_tx.send_replace(true);
        });
        assert_eq!(
            service.close_session("ssh").await,
            Err("Access denied".into())
        );
        assert!(service.session("ssh").is_some());
        assert_eq!(service.close_session("ssh").await, Ok(()));
        assert!(service.session("ssh").is_none());
        worker.await.unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires Windows OpenSSH, ConPTY and a loopback socket"]
    async fn closes_live_windows_ssh_in_one_call_with_a_full_event_queue() {
        // A TCP peer that never sends an SSH banner keeps the actual ssh.exe alive.
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config");
        std::fs::write(
            &config,
            format!(
                "Host live-test\n  HostName 127.0.0.1\n  Port {}\n  ConnectTimeout 30\n",
                listener.local_addr().unwrap().port(),
            ),
        )
        .unwrap();
        let (service, mut events) = LocalSshSessionService::new();
        let mut input = input(LocalSshSessionMode::SavedHost);
        input.host = Some("live-test".into());
        let session = service.start_session(Some(&config), input).unwrap();
        let accepted = tokio::time::timeout(Duration::from_secs(10), listener.accept()).await;
        if accepted.is_err() {
            service.close_all().await;
        }
        let (_peer, _) = accepted.expect("ssh.exe did not connect").unwrap();
        while service
            .events
            .try_send(LocalSshEvent::Data(LocalSshDataEvent {
                session_id: session.session_id.clone(),
                data: String::new(),
            }))
            .is_ok()
        {}

        assert_eq!(service.close_session(&session.session_id).await, Ok(()));
        assert!(service.session(&session.session_id).is_none());
        let exit = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let LocalSshEvent::Exited(exit) = events.recv().await.unwrap() {
                    break exit;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(exit.exit_code, Some(1));
        assert!(exit.error.is_none(), "{:?}", exit.error);
        assert_eq!(service.close_session(&session.session_id).await, Ok(()));
    }
}
