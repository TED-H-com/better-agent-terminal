//! The app's command for the agents that run in their own programs (Antigravity and Grok).
//!
//! One command with a closed set of operations. Each operation is one method of the sidecar on
//! the machine of the window. Starting, sending to and stopping a session are not here: they use
//! the session commands that every agent uses.
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::indexing_slicing
    )
)]

use crate::commands::profile as profile_cmd;
use crate::sidecar::{app_handle_emit_sink, resolve_spawn_config, BridgeError, SidecarState};
use crate::window_registry;
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{AppHandle, State, WebviewWindow};

// Listing the earlier conversations of a folder starts the agent's program and waits for it.
const TIMEOUT: Duration = Duration::from_secs(45);

/// The sidecar method of an operation, or `None` for a name that is not an operation.
///
/// Every method has a ":" in its name: a host turns the channel of a remote client into a
/// method name that never has one, so these are reached only through this command.
fn method(op: &str) -> Option<&'static str> {
    match op {
        "list" => Some("bac:agents.list"),
        "configure" => Some("bac:agents.configure"),
        "sessions" => Some("bac:agents.sessions"),
        "controls" => Some("bac:agents.controls"),
        "setControl" => Some("bac:agents.setControl"),
        _ => None,
    }
}

fn is_remote_profile_window(app: &AppHandle, window: &WebviewWindow) -> bool {
    let Some(profile_id) = window_registry::profile_id_for_window(app, window.label()) else {
        return false;
    };
    profile_cmd::profile_get(app.clone(), profile_id)
        .map(|profile| profile.kind == "remote")
        .unwrap_or(false)
}

/// What a window of a remote profile is answered. The list is `null`, which the app reads as
/// "this host offers none of these agents"; nothing else can then be asked for.
fn remote_answer(op: &str) -> Result<Value, BridgeError> {
    if op == "list" {
        return Ok(Value::Null);
    }
    Err(BridgeError {
        message: "The agents of a remote host cannot be reached from this window.".into(),
    })
}

#[tauri::command]
pub async fn bac_agents(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, SidecarState>,
    op: String,
    params: Option<Value>,
) -> Result<Value, BridgeError> {
    let Some(method) = method(&op) else {
        return Err(BridgeError {
            message: format!("unknown agent operation: {op}"),
        });
    };
    if is_remote_profile_window(&app, &window) {
        return remote_answer(&op);
    }
    let params = match params {
        Some(Value::Object(fields)) => Value::Object(fields),
        None | Some(Value::Null) => json!({}),
        Some(_) => {
            return Err(BridgeError {
                message: "agent operation: params must be an object".into(),
            })
        }
    };
    let sidecar = (*state).clone();
    tauri::async_runtime::spawn_blocking(move || {
        let cfg = resolve_spawn_config(&app)?;
        // The first call that starts the sidecar decides where its events go, so this one
        // names the app as well.
        let sink = app_handle_emit_sink(app.clone());
        sidecar.call_with_emit(&cfg, Some(sink), method, params, TIMEOUT)
    })
    .await
    .map_err(|err| BridgeError {
        message: format!("{method} worker failed: {err}"),
    })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_operation_is_a_sidecar_method_that_no_remote_channel_is_turned_into() {
        let operations = ["list", "configure", "sessions", "controls", "setControl"];
        for op in operations {
            let name = method(op).unwrap_or_else(|| panic!("{op} has no method"));
            assert_eq!(name, format!("bac:agents.{op}"));
        }
        for other in ["", "List", "list ", "bac:agents.list", "start", "configure.x"] {
            assert_eq!(method(other), None, "{other:?}");
        }
    }

    #[test]
    fn a_window_of_a_remote_profile_is_offered_no_agents() {
        assert_eq!(remote_answer("list").ok(), Some(Value::Null));
        for op in ["configure", "sessions", "controls", "setControl"] {
            let refused = remote_answer(op).err().map(|error| error.message);
            assert_eq!(
                refused.as_deref(),
                Some("The agents of a remote host cannot be reached from this window.")
            );
        }
    }
}
