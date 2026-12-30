//! Local controls. Neither the Dashboard nor a remote host chooses a program or directory.
#[cfg(any(feature = "desktop", test))]
mod bundled;
mod choice;
#[cfg(feature = "desktop")]
pub(crate) mod desktop;
mod download;
mod launcher;
#[cfg(test)]
mod tests;
#[cfg(all(test, target_os = "linux", feature = "desktop"))]
mod webview_tests;
mod window;
mod work_map;

use work_map::Scope;

use crate::bac_local_host::{self as local_host, Sharing};
use crate::remote_server::RemoteConnectionInfo;
use launcher::{CommandName, Outcome};
use reqwest::Url;
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};
pub(crate) use window::reserved;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Op {
    Status,
    Choose,
    Start,
    Open,
    WorkMap(Scope),
    Stop,
    Share,
    Unshare,
}

fn request(body: &serde_json::Value) -> Result<Op, &'static str> {
    let op = body
        .as_object()
        .filter(|fields| fields.len() == 1)
        .and_then(|fields| fields.get("op"))
        .and_then(serde_json::Value::as_str);
    match op {
        Some("status") => Ok(Op::Status),
        Some("choose") => Ok(Op::Choose),
        Some("start") => Ok(Op::Start),
        Some("open") => Ok(Op::Open),
        Some("stop") => Ok(Op::Stop),
        Some("share") => Ok(Op::Share),
        Some("unshare") => Ok(Op::Unshare),
        _ => Err("Invalid Dashboard request"),
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Runtime {
    #[default]
    Unset,
    Invalid,
    Outdated,
    Ready,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Central {
    #[default]
    Unknown,
    Running,
    Stopped,
    Stopping,
    Recovery,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Notice {
    PickInvalid,
    PickOutdated,
    Busy,
    Refused,
    StillStopping,
    NewerData,
    Failed,
    InProgress,
}

#[derive(Debug, Default, Clone, Serialize)]
pub(crate) struct Reply {
    runtime: Runtime,
    version: Option<String>,
    program: Option<PathBuf>,
    central: Central,
    window: bool,
    // The feature of the launcher that opened this window. A later change
    // of launcher has no effect until a new window is created.
    #[serde(skip)]
    window_supports_map: bool,
    notice: Option<Notice>,
    /// Whether this application's server is shared with the Connector on this computer.
    sharing: Sharing,
}

trait Windows {
    fn packaged_program(&self) -> Result<Option<PathBuf>, ()> {
        Ok(None)
    }
    /// The running server's connection, read the way every caller reads it.
    fn connection(&self) -> Option<RemoteConnectionInfo>;
    fn choose(&self) -> Result<Option<PathBuf>, ()>;
    fn open(&self) -> bool;
    fn focus(&self, scope: Option<Scope>) -> Result<(), ()>;
    fn create(&self, label: &str, file: Url, scope: Option<Scope>) -> Result<(), ()>;
    fn destroy_all(&self) -> Result<(), ()>;
}

#[derive(Default)]
struct Controller {
    // Hold the sequence lock throughout the action. Other windows can still
    // read the last completed projection while a native picker is open.
    sequence: Mutex<u64>,
    last: Mutex<Reply>,
}

impl Controller {
    fn act(&self, data: &Path, windows: &impl Windows, op: Op) -> Reply {
        let action = self.sequence.try_lock();
        let mut reply = self.last.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let mut sequence = match action {
            Ok(sequence) => sequence,
            Err(e) => {
                reply.notice = Some(match e {
                    std::sync::TryLockError::WouldBlock => Notice::InProgress,
                    std::sync::TryLockError::Poisoned(_) => Notice::Failed,
                });
                reply.window = windows.open();
                return reply;
            }
        };
        let scope = match op {
            Op::WorkMap(selector) => Some(selector),
            _ => None,
        };
        let mut run =
            |action| Self::perform(&mut sequence, data, windows, action, scope, &mut reply);
        let result = match op {
            Op::Choose => match Self::pick(data, windows) {
                Ok(Some(picked)) => {
                    reply = Reply {
                        window_supports_map: reply.window_supports_map,
                        ..picked
                    };
                    Ok(windows.open())
                }
                Ok(None) => Ok(windows.open()),
                Err(Notice::Failed) => Err(()),
                Err(notice) => {
                    reply.notice = Some(notice);
                    // The window may have closed while the picker was open.
                    reply.window = windows.open();
                    return reply;
                }
            },
            Op::Status => run(CommandName::Status),
            Op::Start => run(CommandName::Resume),
            Op::Open | Op::WorkMap(_) => run(CommandName::Browser),
            Op::Stop => run(CommandName::Stop),
            // The two files only; the central, the server and the settings are left alone.
            Op::Share => {
                reply.sharing = local_host::publish(data, || windows.connection());
                Ok(windows.open())
            }
            Op::Unshare => {
                reply.sharing = local_host::remove(data);
                Ok(windows.open())
            }
        };
        if !matches!(op, Op::Share | Op::Unshare) {
            reply.sharing = local_host::state(data, windows.connection().as_ref());
        }
        reply.window = match result {
            Ok(open) => open,
            Err(()) => {
                reply.notice = Some(Notice::Failed);
                if reply.central == Central::Running {
                    reply.central = Central::Unknown;
                }
                windows.open()
            }
        };
        // Keep only display state. Re-read the choice and describe the program
        // before issuing any launcher command.
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = Reply {
            notice: None,
            ..reply.clone()
        };
        reply
    }

    // A candidate has no effect on the displayed program until it has been saved.
    fn pick(data: &Path, windows: &impl Windows) -> Result<Option<Reply>, Notice> {
        let Some(program) = windows.choose().map_err(|_| Notice::PickInvalid)? else {
            return Ok(None);
        };
        let version = match CommandName::Describe.run(&program, None) {
            Ok(Outcome::Ready { version, .. }) => version,
            Ok(Outcome::Outdated(_)) => return Err(Notice::PickOutdated),
            _ => return Err(Notice::PickInvalid),
        };
        choice::save(data, program.clone()).map_err(|_| Notice::Failed)?;
        Ok(Some(Reply {
            runtime: Runtime::Ready,
            version: Some(version),
            program: Some(program),
            ..Reply::default()
        }))
    }

    fn perform(
        sequence: &mut u64,
        data: &Path,
        windows: &impl Windows,
        action: CommandName,
        scope: Option<Scope>,
        reply: &mut Reply,
    ) -> Result<bool, ()> {
        if action == CommandName::Browser && windows.open() {
            if scope.is_some() && !reply.window_supports_map {
                reply.notice = Some(Notice::Failed);
                return Ok(true);
            }
            windows.focus(scope)?;
            return Ok(true);
        }
        reply.runtime = Runtime::Invalid;
        reply.version = None;
        let previous = reply.program.take();
        reply.program = match choice::load(data).map_err(|_| ())? {
            Some(selected) => Some(selected),
            None => windows.packaged_program()?,
        };
        let Some(program) = reply.program.as_deref() else {
            reply.runtime = Runtime::Unset;
            reply.central = Central::Unknown;
            return Ok(windows.open());
        };
        if reply.program != previous {
            reply.central = Central::Unknown;
        }
        let (dir, map) = match CommandName::Describe.run(program, None)? {
            Outcome::Ready { version, dir, map } => {
                reply.version = Some(version);
                (dir, map)
            }
            Outcome::Outdated(version) => {
                reply.runtime = Runtime::Outdated;
                reply.version = version;
                reply.central = Central::Unknown;
                return Ok(windows.open());
            }
            _ => return Err(()),
        };
        reply.runtime = Runtime::Ready;
        if scope.is_some() && !map {
            reply.notice = Some(Notice::Failed);
            return Ok(false);
        }
        match action.run(program, Some(&dir))? {
            Outcome::State(observed) => {
                // Absence of a stop record alone says nothing about liveness.
                reply.central = match observed {
                    Central::Unknown if reply.central == Central::Running => Central::Running,
                    other => other,
                };
                if action == CommandName::Stop {
                    // Destruction is queued. The framework can still list the
                    // window until its event loop processes the request.
                    windows.destroy_all()?;
                    return Ok(false);
                }
            }
            Outcome::Started => reply.central = Central::Running,
            Outcome::File(path) => {
                let url = window::entry(&dir, &path).ok_or(())?;
                *sequence = sequence.checked_add(1).ok_or(())?;
                // A Suite user can have bound Work before adding a BAT host
                // to Central. Open the requested map even during host setup.
                let initial = scope.or(map.then_some(Scope::Fleet));
                windows.create(&window::label(*sequence), url, initial)?;
                reply.window_supports_map = map;
                reply.central = Central::Running;
            }
            Outcome::Refused(central, notice) => {
                if let Some(state) = central {
                    reply.central = state;
                }
                reply.notice = notice;
            }
            _ => return Err(()),
        }
        Ok(windows.open())
    }
}
