//! The launcher owns installation, authentication, and the service lifetime.
use super::{Central, Notice};
use serde::Deserialize;
use std::{
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum CommandName {
    Describe,
    Status,
    Resume,
    Browser,
    Stop,
}
use CommandName::*;

// Use the selected name and path so an installer-managed link follows updates.
pub(super) fn program_prefix(path: &Path, windows: bool) -> Option<&'static [&'static str]> {
    if !path.is_absolute() || path.to_str().is_none() {
        return None;
    }
    let name = path.file_name()?.to_str()?;
    let folded;
    let name = if windows {
        folded = name.to_ascii_lowercase();
        folded.strip_suffix(".exe")?
    } else {
        name
    };
    match name {
        "batc" => Some(&["managed-runtime"]),
        "batc-managed-runtime" => Some(&[]),
        _ => None,
    }
}

impl CommandName {
    fn name(self) -> &'static str {
        match self {
            Describe => "describe",
            Status => "status",
            Resume => "resume",
            Browser => "browser",
            Stop => "stop",
        }
    }

    pub(super) fn run(self, program: &Path, dir: Option<&Path>) -> Result<Outcome, ()> {
        let seconds = match self {
            Describe | Status => 20,
            Resume | Browser | Stop => 60,
        };
        self.run_for(program, dir, Duration::from_secs(seconds))
    }

    pub(super) fn run_for(
        self,
        program: &Path,
        dir: Option<&Path>,
        timeout: Duration,
    ) -> Result<Outcome, ()> {
        let prefix = program_prefix(program, cfg!(windows)).ok_or(())?;
        if (self == Describe) != dir.is_none() {
            return Err(());
        }
        let mut cmd = Command::new(program);
        cmd.args(prefix)
            .arg(self.name())
            .env_remove("PYTHONHOME")
            .env_remove("PYTHONPATH")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped());
        if let Some(dir) = dir {
            cmd.arg("--data-dir").arg(dir);
        }
        crate::subprocess::hide_console_window(&mut cmd);
        let (code, bytes) = capture(cmd, timeout)?;
        decode(self, code, bytes.as_slice())
    }
}

const MAX: usize = 16 * 1024;

// A fixed allocation avoids leaving copies when growing a Vec. This also wipes
// output on a failed read, parse error or disconnected receiver.
struct Output {
    bytes: Box<[u8]>,
    len: usize,
}

impl Output {
    fn as_slice(&self) -> &[u8] {
        self.bytes.get(..self.len).unwrap_or_default()
    }

    fn read(mut pipe: impl Read) -> Result<Self, ()> {
        let mut output = Self {
            bytes: vec![0; MAX + 1].into_boxed_slice(),
            len: 0,
        };
        while let Some(rest) = output.bytes.get_mut(output.len..) {
            if rest.is_empty() {
                return Err(());
            }
            let n = pipe.read(rest).map_err(|_| ())?;
            if n == 0 {
                break;
            }
            output.len += n;
        }
        Ok(output)
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        for byte in &mut self.bytes {
            // SAFETY: each byte is exclusively borrowed and valid for a write.
            unsafe { std::ptr::write_volatile(byte, 0) };
        }
    }
}

fn capture(mut cmd: Command, timeout: Duration) -> Result<(i32, Output), ()> {
    let until = Instant::now() + timeout;
    let mut child = cmd.spawn().map_err(|_| ())?;
    let result = (|| {
        let pipe = child.stdout.take().ok_or(())?;
        let (tx, rx) = mpsc::sync_channel(1);
        thread::Builder::new()
            .spawn(move || {
                let _ = tx.send(Output::read(pipe));
            })
            .map_err(|_| ())?;
        let output = rx
            .recv_timeout(until.saturating_duration_since(Instant::now()))
            .map_err(|_| ())?;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(());
            }
            if let Some(status) = child.try_wait().map_err(|_| ())? {
                return Ok((status, output));
            }
            thread::sleep(left.min(Duration::from_millis(10)));
        }
    })();
    match result {
        Ok((status, output)) => Ok((status.code().ok_or(())?, output?)),
        Err(()) => {
            // Only our short-lived child. The service is detached by the launcher.
            let _ = child.kill();
            let _ = child.wait();
            Err(())
        }
    }
}

pub(super) enum Outcome {
    Ready {
        version: String,
        dir: PathBuf,
        map: bool,
    },
    Outdated(Option<String>),
    State(Central),
    Started,
    File(PathBuf),
    Refused(Option<Central>, Option<Notice>),
}

#[derive(Deserialize)]
struct Description {
    runtime_version: String,
    features: Vec<String>,
    data_dir: PathBuf,
}

// Serde skips the credential in the original input. Never deserialize the
// document into a generic value, even on the error path.
#[derive(Deserialize)]
struct Started<'a> {
    endpoint: &'a str,
    actor: &'a str,
    server_id: &'a str,
    principal_id: &'a str,
    runtime_version: &'a str,
    bundled_runtime: Build<'a>,
    running_runtime: Build<'a>,
    runtime_difference: &'a str,
}

#[derive(Deserialize)]
struct Build<'a> {
    source: &'a str,
    observed_at: f64,
}

#[derive(Deserialize)]
struct Handoff {
    handoff_file: PathBuf,
}

#[derive(Deserialize)]
struct Lifecycle {
    state: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    requested_at: Option<f64>,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    stopped_at: Option<f64>,
}

impl Lifecycle {
    fn state(&self) -> Result<Central, ()> {
        match (self.state.as_str(), self.requested_at, self.stopped_at) {
            ("running", None, None) => Ok(Central::Unknown),
            ("stop_pending", Some(t), None) if t > 0. => Ok(Central::Stopping),
            ("stopped", Some(t), Some(s)) if t > 0. && s > 0. => Ok(Central::Stopped),
            _ => Err(()),
        }
    }
}

#[derive(Deserialize)]
struct Header<'a> {
    protocol: u8,
    error: Option<&'a str>,
    lifecycle: Option<Lifecycle>,
    stopped: Option<bool>,
    recorded_data_step: Option<i32>,
    supported_data_step: Option<i32>,
}

fn decode(op: CommandName, code: i32, bytes: &[u8]) -> Result<Outcome, ()> {
    use Central::*;
    use Notice::*;
    if op == Describe && code == 2 && bytes.is_empty() {
        return Ok(Outcome::Outdated(None));
    }
    let line = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    if line.contains(&b'\n') || !line.starts_with(b"{") {
        return Err(());
    }
    let header: Header = serde_json::from_slice(line).map_err(|_| ())?;
    if header.protocol != 1 {
        return Err(());
    }
    let state = header
        .lifecycle
        .as_ref()
        .map(Lifecycle::state)
        .transpose()?;
    if code == 1 && op != Describe && header.stopped.is_none() {
        let (central, notice) = match header.error {
            Some("SERVICE_STOPPED")
                if op == Browser && matches!(state, Some(Stopped | Stopping)) =>
            {
                (state, None)
            }
            Some("SERVICE_STILL_STOPPING")
                if op == Resume && matches!(state, Some(Stopped | Stopping)) =>
            {
                (state, Some(StillStopping))
            }
            Some("SERVICE_BUSY") if op == Stop && state == Some(Unknown) => (None, Some(Busy)),
            Some("SERVICE_STOP_REFUSED") if op == Stop && state == Some(Unknown) => {
                (None, Some(Refused))
            }
            Some("MANAGED_RUNTIME_UNAVAILABLE" | "SERVICE_LIFECYCLE_UNPROVEN") => {
                (Some(Recovery), None)
            }
            Some("JOURNAL_NEWER_DATA_STEP") if matches!((header.recorded_data_step,header.supported_data_step), (Some(a),Some(b)) if a > b && b >= 0) => {
                (Some(Recovery), Some(NewerData))
            }
            _ => return Err(()),
        };
        return Ok(Outcome::Refused(central, notice));
    }
    if code != 0
        || header.error.is_some()
        || (op != Stop && header.stopped.is_some())
        || (!matches!(op, Status | Stop) && state.is_some())
    {
        return Err(());
    }
    match op {
        Describe => {
            let d: Description = serde_json::from_slice(line).map_err(|_| ())?;
            let version = d.runtime_version;
            if !d.data_dir.is_absolute()
                || version.is_empty()
                || version.len() > 128
                || !version
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".+-_".contains(&b))
            {
                return Err(());
            }
            if !d.features.iter().any(|f| f == "embedded_dashboard") {
                return Ok(Outcome::Outdated(Some(version)));
            }
            Ok(Outcome::Ready {
                version,
                dir: d.data_dir,
                map: d.features.iter().any(|f| f == "pm_work_map_v1"),
            })
        }
        Status => Ok(Outcome::State(state.ok_or(())?)),
        Stop => match (header.stopped, state) {
            (Some(true), Some(Stopped)) => Ok(Outcome::State(Stopped)),
            (Some(false), Some(Stopping)) => Ok(Outcome::State(Stopping)),
            _ => Err(()),
        },
        Browser => {
            let reply: Handoff = serde_json::from_slice(line).map_err(|_| ())?;
            Ok(Outcome::File(reply.handoff_file))
        }
        Resume => {
            let launch: Started = serde_json::from_slice(line).map_err(|_| ())?;
            let port = launch
                .endpoint
                .strip_prefix("http://127.0.0.1:")
                .and_then(|s| s.parse::<u16>().ok());
            if !matches!(port, Some(1..))
                || launch.actor.is_empty()
                || launch.server_id.is_empty()
                || launch.principal_id.is_empty()
                || launch.runtime_version.is_empty()
                || launch.bundled_runtime.source != "this_process"
                || launch.running_runtime.source != "capabilities"
                || launch.bundled_runtime.observed_at <= 0.
                || launch.running_runtime.observed_at <= 0.
                || !matches!(launch.runtime_difference, "same" | "differs" | "unknown")
            {
                return Err(());
            }
            Ok(Outcome::Started)
        }
    }
}
