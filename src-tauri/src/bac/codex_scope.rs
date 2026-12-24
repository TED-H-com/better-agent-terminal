//! On Linux with a systemd user manager, each interactive Codex conversation
//! owns its app-server and its descendants. turn/interrupt alone acknowledges
//! the model turn even when a shell started by that turn is still writing.
use super::{CodexAppServerState, CodexConnection, HostContext, TurnInterruptResolution};
use std::{
    fs, io,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};

const RUN: &str = "/usr/bin/systemd-run";
const CTL: &str = "/usr/bin/systemctl";

pub(super) struct Scope {
    name: String,
    events: OnceLock<PathBuf>,
}

fn supported() -> bool {
    cfg!(target_os = "linux")
        && Path::new("/run/systemd/system").is_dir()
        && Path::new("/sys/fs/cgroup/cgroup.controllers").is_file()
        && Path::new(RUN).is_file()
        && Path::new(CTL).is_file()
        && std::env::var_os("XDG_RUNTIME_DIR")
            .is_some_and(|dir| Path::new(&dir).join("bus").exists())
}

impl CodexAppServerState {
    // Called under the per-session operation lock. Reuse the same ownership
    // mechanism as native reload. Catalog, login and PM runtimes stay separate.
    pub(super) fn isolate_interactive(&self, session_id: &str) {
        if supported() {
            self.inner
                .session_runtimes
                .lock()
                .expect("codex runtime map lock")
                .entry(session_id.to_owned())
                .or_default();
        }
    }

    pub(super) fn scoped_command(&self, cmd: Command) -> (Command, Option<Scope>) {
        if !supported() || !self.runtime.as_ref().is_some_and(|r| r.pm.is_none()) {
            return (cmd, None);
        }
        let name = format!("bat-codex-{:032x}.scope", rand::random::<u128>());
        let mut wrapper = Command::new(RUN);
        wrapper
            .args([
                "--user",
                "--scope",
                "--collect",
                "--quiet",
                "--unit",
                &name,
                "--",
            ])
            .arg(cmd.get_program())
            .args(cmd.get_args());
        if let Some(dir) = cmd.get_current_dir() {
            wrapper.current_dir(dir);
        }
        for (key, value) in cmd.get_envs() {
            if let Some(value) = value {
                wrapper.env(key, value);
            } else {
                wrapper.env_remove(key);
            }
        }
        (
            wrapper,
            Some(Scope {
                name,
                events: OnceLock::new(),
            }),
        )
    }

    pub(super) fn stop_owned_commands(&self, session_id: &str) -> Result<(), String> {
        let owner = self.for_session(session_id);
        if owner.runtime.is_none() {
            return Ok(());
        }
        let conn = owner
            .connection_slot()
            .lock()
            .expect("codex connection lock")
            .clone();
        if let Some(conn) = conn {
            if let Some(scope) = &conn.scope {
                scope.stop()?;
                owner.clear_connection_if_pid(conn.pid);
                conn.terminate();
            }
        }
        Ok(())
    }

    pub(super) fn interrupt_owned(
        &self,
        app: &HostContext,
        connection: &Arc<CodexConnection>,
        session_id: &str,
        thread_id: &str,
        turn_id: &str,
    ) -> Result<TurnInterruptResolution, String> {
        let Some(scope) = &connection.scope else {
            return self
                .interrupt_turn_for_replacement(app, connection, session_id, thread_id, turn_id);
        };
        // The server may notify turn/completed before replying to interrupt.
        // Defer that notification until the cgroup is empty. Never hold the
        // sessions mutex during RPC, process waits, or notification delivery.
        {
            let mut sessions = self.inner.sessions.lock().expect("codex sessions lock");
            let Some(session) = sessions.get_mut(session_id).filter(|s| {
                s.is_running
                    && s.thread_id.as_deref() == Some(thread_id)
                    && s.active_turn_id.as_deref() == Some(turn_id)
            }) else {
                return Ok(TurnInterruptResolution {
                    ignored_turn_ids: vec![],
                    interrupted_turn_id: None,
                });
            };
            session.abort_requested = true;
        }
        // Let Codex persist its interruption. A missing RPC acknowledgement
        // does not prevent stopping the exact process tree we started.
        let _ = connection.request_logged(
            app,
            session_id,
            "turn/interrupt",
            serde_json::json!({"threadId":thread_id,"turnId":turn_id}),
            Duration::from_secs(2),
        );
        if let Err(err) = scope.stop() {
            if let Some(session) = self
                .inner
                .sessions
                .lock()
                .expect("codex sessions lock")
                .get_mut(session_id)
            {
                session.abort_requested = false;
            }
            return Err(err);
        }
        self.for_session(session_id)
            .clear_connection_if_pid(connection.pid);
        connection.terminate();
        Ok(TurnInterruptResolution {
            ignored_turn_ids: vec![turn_id.to_owned()],
            interrupted_turn_id: Some(turn_id.to_owned()),
        })
    }
}

fn events_path(name: &str, membership: &str) -> Option<PathBuf> {
    let path = membership.lines().find_map(|s| s.strip_prefix("0::/"))?;
    let relative = Path::new(path);
    if relative.file_name()?.to_str()? != name
        || relative
            .components()
            .any(|p| !matches!(p, std::path::Component::Normal(_)))
    {
        return None;
    }
    Some(
        Path::new("/sys/fs/cgroup")
            .join(relative)
            .join("cgroup.events"),
    )
}

fn empty(events: &Path) -> io::Result<bool> {
    match fs::read_to_string(events) {
        Ok(text) => Ok(text.lines().any(|line| line == "populated 0")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(true),
        Err(e) => Err(e),
    }
}

impl Scope {
    // Only bind after the child has answered initialize. Never accept a unit
    // name from an agent, a renderer, a session id, or a recorded PID.
    pub(super) fn bind(&self, pid: u32) -> Result<(), String> {
        let membership =
            fs::read_to_string(format!("/proc/{pid}/cgroup")).map_err(|e| e.to_string())?;
        let path = events_path(&self.name, &membership).ok_or("Codex scope identity mismatch")?;
        if empty(&path).map_err(|e| e.to_string())? {
            return Err("Codex scope exited during initialization".into());
        }
        self.events
            .set(path)
            .map_err(|_| "Codex scope already bound".to_string())
    }

    pub(super) fn stop(&self) -> Result<(), String> {
        let Some(path) = self.events.get() else {
            return Err("Codex scope not verified".into());
        };
        if empty(path).map_err(|e| e.to_string())? {
            return Ok(());
        }
        let mut child = Command::new(CTL)
            .args(["--user", "kill", "--signal=KILL", &self.name])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("Could not stop Codex commands: {e}"))?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if empty(path).unwrap_or(false) {
                break;
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        let _ = child.kill();
        let _ = child.wait();
        if empty(path).map_err(|e| e.to_string())? {
            Ok(())
        } else {
            Err("Codex command termination could not be verified".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn require_the_exact_unified_scope() {
        let name = "bat-owned.scope";
        assert_eq!(
            events_path(name, "0::/user.slice/bat-owned.scope\n").unwrap(),
            Path::new("/sys/fs/cgroup/user.slice/bat-owned.scope/cgroup.events")
        );
        for other in [
            "0::/other.scope",
            "0::/x/../bat-owned.scope",
            "0::/bat-owned.scope/child",
            "0::/not-bat-owned.scope",
            "1:name=systemd:/bat-owned.scope",
        ] {
            assert!(events_path(name, other).is_none());
        }
    }
    #[test]
    fn an_unverified_scope_never_signals_any_process() {
        let scope = Scope {
            name: String::new(),
            events: OnceLock::new(),
        };
        assert!(scope.stop().is_err());
    }
}
