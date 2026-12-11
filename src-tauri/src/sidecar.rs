use std::fmt::Write as _;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use thiserror::Error;

const TOKEN_BYTES: usize = 32;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

pub const ENV_SIDECAR_URL: &str = "NOVEL_SIDECAR_URL";
pub const ENV_SIDECAR_TOKEN: &str = "NOVEL_SIDECAR_TOKEN";
pub const ENV_SIDECAR_ENTRY: &str = "NOVEL_SIDECAR_ENTRY";
pub const ENV_NODE_BIN: &str = "NOVEL_NODE_BIN";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SidecarBootstrap {
    pub port: u16,
    pub token: String,
    pub base_url: String,
}

#[derive(Debug, Deserialize)]
struct HandshakeLine {
    ready: bool,
    port: u16,
}

#[derive(Debug, Error)]
pub enum SidecarError {
    #[error("failed to generate cryptographic sidecar token: {0}")]
    RandomGeneration(String),
    #[error("incomplete dev override: both {ENV_SIDECAR_URL} and {ENV_SIDECAR_TOKEN} must be set")]
    IncompleteDevOverride,
    #[error("invalid {ENV_SIDECAR_URL} value '{0}': expected http(s)://host:port")]
    InvalidOverrideUrl(String),
    #[error("could not locate sidecar entrypoint; checked: {0}")]
    EntrypointNotFound(String),
    #[error("failed to spawn sidecar process: {0}")]
    SpawnFailed(#[source] std::io::Error),
    #[error("sidecar stdout pipe unavailable")]
    MissingStdout,
    #[error("sidecar exited before completing handshake ({0})")]
    ExitedBeforeReady(String),
    #[error("timed out waiting for sidecar handshake after {}s", HANDSHAKE_TIMEOUT.as_secs())]
    HandshakeTimeout,
    #[error("invalid sidecar handshake line '{line}': {reason}")]
    InvalidHandshake { line: String, reason: String },
}

struct ManagedProcess {
    child: Child,
    #[cfg(windows)]
    _job: Option<platform::JobHandle>,
}

/// Manages the lifecycle, authentication token, and bootstrap metadata of the Node sidecar.
pub struct SidecarManager {
    bootstrap: SidecarBootstrap,
    process: Mutex<Option<ManagedProcess>>,
}

impl SidecarManager {
    /// Starts the sidecar using dev environment overrides if provided, or spawns the local Node sidecar.
    pub fn start_default() -> Result<Self, SidecarError> {
        let url_env = non_empty_env(ENV_SIDECAR_URL);
        let token_env = non_empty_env(ENV_SIDECAR_TOKEN);

        match (url_env, token_env) {
            (Some(url), Some(token)) => {
                let bootstrap = parse_dev_override(&url, &token)?;
                Ok(Self {
                    bootstrap,
                    process: Mutex::new(None),
                })
            }
            (Some(_), None) | (None, Some(_)) => Err(SidecarError::IncompleteDevOverride),
            (None, None) => {
                let entry = resolve_sidecar_entry()?;
                let node_bin = non_empty_env(ENV_NODE_BIN).unwrap_or_else(|| "node".to_string());
                let mut cmd = build_node_command(&node_bin, &entry);
                let token = generate_token()?;
                Self::spawn_with_command(&mut cmd, token, HANDSHAKE_TIMEOUT)
            }
        }
    }

    /// Spawns a custom command, injects `NOVEL_SIDECAR_TOKEN`, waits for the JSON handshake line,
    /// and registers OS cleanup guarantees.
    pub fn spawn_with_command(
        cmd: &mut Command,
        token: String,
        timeout: Duration,
    ) -> Result<Self, SidecarError> {
        cmd.env(ENV_SIDECAR_TOKEN, &token)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(SidecarError::SpawnFailed)?;

        #[cfg(windows)]
        let job = platform::assign_kill_on_close(&child);

        let stdout = match child.stdout.take() {
            Some(s) => s,
            None => {
                terminate_child(&mut child);
                return Err(SidecarError::MissingStdout);
            }
        };

        if let Some(stderr) = child.stderr.take() {
            std::thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    eprintln!("[sidecar] {line}");
                }
            });
        }

        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut first_line = String::new();
            let read_res = reader.read_line(&mut first_line);
            let _ = tx.send(read_res.map(|n| (n, first_line)));

            // Keep draining stdout so the child never stalls on a full pipe buffer.
            let mut sink = String::new();
            loop {
                sink.clear();
                match reader.read_line(&mut sink) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        });

        let handshake_result = match rx.recv_timeout(timeout) {
            Ok(Ok((0, _))) => {
                let status_desc = wait_exit_description(&mut child);
                Err(SidecarError::ExitedBeforeReady(status_desc))
            }
            Ok(Ok((_, line))) => parse_handshake_line(&line),
            Ok(Err(io_err)) => Err(SidecarError::ExitedBeforeReady(io_err.to_string())),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(SidecarError::HandshakeTimeout),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let status_desc = wait_exit_description(&mut child);
                Err(SidecarError::ExitedBeforeReady(status_desc))
            }
        };

        let port = match handshake_result {
            Ok(port) => port,
            Err(err) => {
                terminate_child(&mut child);
                return Err(err);
            }
        };

        let bootstrap = SidecarBootstrap {
            port,
            token,
            base_url: format!("http://127.0.0.1:{port}"),
        };

        Ok(Self {
            bootstrap,
            process: Mutex::new(Some(ManagedProcess {
                child,
                #[cfg(windows)]
                _job: job,
            })),
        })
    }

    pub fn bootstrap(&self) -> SidecarBootstrap {
        self.bootstrap.clone()
    }

    /// Terminates the managed sidecar process if still running. Safe to call multiple times.
    pub fn shutdown(&self) {
        let mut guard = match self.process.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(mut managed) = guard.take() {
            terminate_child(&mut managed.child);
        }
    }
}

impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Generates a 32-byte cryptographically secure random token encoded as 64 lowercase hex characters.
pub fn generate_token() -> Result<String, SidecarError> {
    let mut bytes = [0u8; TOKEN_BYTES];
    getrandom::fill(&mut bytes).map_err(|e| SidecarError::RandomGeneration(e.to_string()))?;
    let mut hex = String::with_capacity(TOKEN_BYTES * 2);
    for byte in bytes {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn parse_dev_override(raw_url: &str, token: &str) -> Result<SidecarBootstrap, SidecarError> {
    let trimmed = raw_url.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .ok_or_else(|| SidecarError::InvalidOverrideUrl(raw_url.to_string()))?;

    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return Err(SidecarError::InvalidOverrideUrl(raw_url.to_string()));
    }

    let port_str = if let Some(after_bracket) = authority.strip_prefix('[') {
        let (_, port_part) = after_bracket
            .split_once("]:")
            .ok_or_else(|| SidecarError::InvalidOverrideUrl(raw_url.to_string()))?;
        port_part
    } else {
        let (host, port_part) = authority
            .rsplit_once(':')
            .ok_or_else(|| SidecarError::InvalidOverrideUrl(raw_url.to_string()))?;
        if host.is_empty() {
            return Err(SidecarError::InvalidOverrideUrl(raw_url.to_string()));
        }
        port_part
    };

    let port: u16 = port_str
        .parse()
        .map_err(|_| SidecarError::InvalidOverrideUrl(raw_url.to_string()))?;
    if port == 0 {
        return Err(SidecarError::InvalidOverrideUrl(raw_url.to_string()));
    }

    Ok(SidecarBootstrap {
        port,
        token: token.to_string(),
        base_url: trimmed.to_string(),
    })
}

fn parse_handshake_line(raw_line: &str) -> Result<u16, SidecarError> {
    let line = raw_line.trim();
    let parsed: HandshakeLine =
        serde_json::from_str(line).map_err(|e| SidecarError::InvalidHandshake {
            line: line.to_string(),
            reason: e.to_string(),
        })?;
    if !parsed.ready {
        return Err(SidecarError::InvalidHandshake {
            line: line.to_string(),
            reason: "ready flag is false".to_string(),
        });
    }
    if parsed.port == 0 {
        return Err(SidecarError::InvalidHandshake {
            line: line.to_string(),
            reason: "port must be non-zero".to_string(),
        });
    }
    Ok(parsed.port)
}

fn build_node_command(node_bin: &str, entry: &Path) -> Command {
    let mut cmd = Command::new(node_bin);
    if entry.extension().is_some_and(|ext| ext == "ts") {
        cmd.arg("--experimental-strip-types");
    }
    cmd.arg(entry);
    cmd
}

fn resolve_sidecar_entry() -> Result<PathBuf, SidecarError> {
    let mut searched = Vec::new();

    if let Some(explicit) = non_empty_env(ENV_SIDECAR_ENTRY) {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Ok(p);
        }
        searched.push(p);
    }

    let mut roots = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            roots.extend(dir.ancestors().take(4).map(Path::to_path_buf));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        roots.extend(cwd.ancestors().take(4).map(Path::to_path_buf));
    }
    roots.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    if let Some(parent) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
        roots.push(parent.to_path_buf());
    }

    let relative_candidates = [
        "sidecar/index.js",
        "resources/sidecar/index.js",
        "apps/sidecar/dist/index.js",
        "apps/sidecar/dist/server.js",
        "apps/sidecar/src/index.ts",
    ];

    for root in roots {
        for rel in relative_candidates {
            let candidate = root.join(rel);
            if candidate.is_file() {
                return Ok(candidate);
            }
            searched.push(candidate);
        }
    }

    let summary = searched
        .into_iter()
        .take(8)
        .map(|p| p.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    Err(SidecarError::EntrypointNotFound(summary))
}

fn wait_exit_description(child: &mut Child) -> String {
    match child.try_wait() {
        Ok(Some(status)) => format!("exit status: {status}"),
        Ok(None) => "stdout closed".to_string(),
        Err(err) => format!("status check error: {err}"),
    }
}

fn terminate_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::ptr;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub(super) struct JobHandle(HANDLE);

    // SAFETY: Windows Job Object handles are kernel handles safe to close from any thread.
    unsafe impl Send for JobHandle {}
    unsafe impl Sync for JobHandle {}

    impl Drop for JobHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was returned by `CreateJobObjectW` and is closed once.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    pub(super) fn assign_kill_on_close(child: &Child) -> Option<JobHandle> {
        // SAFETY: Null pointers create an unnamed default-security Job Object.
        let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if job.is_null() {
            return None;
        }

        // SAFETY: Zeroed struct is valid for `JOBOBJECT_EXTENDED_LIMIT_INFORMATION`.
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

        // SAFETY: `job` is a valid Job handle and `info` matches `JobObjectExtendedLimitInformation`.
        let configured = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast::<c_void>(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if configured == 0 {
            unsafe { CloseHandle(job) };
            return None;
        }

        let process_handle = child.as_raw_handle() as HANDLE;
        // SAFETY: `job` and `process_handle` are valid handles for the live child process.
        let assigned = unsafe { AssignProcessToJobObject(job, process_handle) };
        if assigned == 0 {
            unsafe { CloseHandle(job) };
            return None;
        }

        Some(JobHandle(job))
    }
}

#[cfg(test)]
mod tests {
    use std::process::Command;
    use std::time::Duration;

    use super::{
        generate_token, parse_dev_override, parse_handshake_line, SidecarError, SidecarManager,
        ENV_SIDECAR_TOKEN,
    };

    #[test]
    fn generates_unique_64_char_hex_tokens() {
        let a = generate_token().expect("token a");
        let b = generate_token().expect("token b");
        assert_eq!(a.len(), 64);
        assert_eq!(b.len(), 64);
        assert!(a.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        assert_ne!(a, b);
    }

    #[test]
    fn parses_valid_and_rejects_invalid_dev_override_urls() {
        let ok = parse_dev_override("http://127.0.0.1:3847/", "dev-tok").expect("valid override");
        assert_eq!(ok.port, 3847);
        assert_eq!(ok.token, "dev-tok");
        assert_eq!(ok.base_url, "http://127.0.0.1:3847");

        let ipv6 = parse_dev_override("http://[::1]:5123", "tok").expect("ipv6 override");
        assert_eq!(ipv6.port, 5123);

        assert!(parse_dev_override("127.0.0.1:3847", "tok").is_err());
        assert!(parse_dev_override("http://127.0.0.1:0", "tok").is_err());
        assert!(parse_dev_override("http://127.0.0.1", "tok").is_err());
    }

    #[test]
    fn validates_handshake_json_payloads() {
        assert_eq!(
            parse_handshake_line(r#"{"ready":true,"port":49152}"#).expect("valid"),
            49152
        );
        assert!(matches!(
            parse_handshake_line(r#"{"ready":false,"port":49152}"#),
            Err(SidecarError::InvalidHandshake { .. })
        ));
        assert!(matches!(
            parse_handshake_line(r#"{"ready":true,"port":0}"#),
            Err(SidecarError::InvalidHandshake { .. })
        ));
        assert!(matches!(
            parse_handshake_line("not-json"),
            Err(SidecarError::InvalidHandshake { .. })
        ));
    }

    #[cfg(windows)]
    #[test]
    fn spawns_handshakes_passes_token_and_terminates_cleanly() {
        use std::os::windows::process::CommandExt;

        let token = generate_token().expect("token");
        let mut cmd = Command::new("cmd");
        cmd.raw_arg(format!(
            "/C if defined {ENV_SIDECAR_TOKEN} (echo {{\"ready\":true,\"port\":43210}}& ping -n 30 127.0.0.1 >nul) else (exit /b 2)"
        ));

        let manager = SidecarManager::spawn_with_command(
            &mut cmd,
            token.clone(),
            Duration::from_secs(5),
        )
        .expect("spawn and handshake");

        let bootstrap = manager.bootstrap();
        assert_eq!(bootstrap.port, 43210);
        assert_eq!(bootstrap.token, token);
        assert_eq!(bootstrap.base_url, "http://127.0.0.1:43210");

        let pid = {
            let guard = manager.process.lock().unwrap();
            guard.as_ref().expect("managed child").child.id()
        };

        manager.shutdown();
        manager.shutdown(); // idempotent

        // Verify the process is no longer alive
        let check = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output()
            .expect("tasklist");
        let out = String::from_utf8_lossy(&check.stdout);
        assert!(
            !out.contains(&pid.to_string()),
            "sidecar child process {pid} still alive: {out}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn fails_and_kills_child_on_handshake_timeout() {
        let token = generate_token().expect("token");
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "ping -n 10 127.0.0.1 >nul"]);

        let err = SidecarManager::spawn_with_command(
            &mut cmd,
            token,
            Duration::from_millis(150),
        )
        .err()
        .expect("must fail on handshake timeout");
        assert!(matches!(err, SidecarError::HandshakeTimeout));
    }

    #[cfg(windows)]
    #[test]
    fn fails_cleanly_when_child_exits_without_handshake() {
        let token = generate_token().expect("token");
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "exit /b 1"]);

        let err = SidecarManager::spawn_with_command(&mut cmd, token, Duration::from_secs(3))
            .err()
            .expect("must fail when child exits early");
        assert!(matches!(err, SidecarError::ExitedBeforeReady(_)));
    }
}
