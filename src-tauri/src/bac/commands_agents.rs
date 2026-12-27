//! The app's command for the agents that run in their own programs (Antigravity and Grok).
//!
//! The desktop answers updatePolicy locally. Each agent operation on this machine is
//! one method of the sidecar. In a window of a remote host it is one channel of the host
//! contract (`bac/1`), which says what the host offers and never how an agent is started there.
//! Starting, sending to and stopping a session are not here: they use the session commands that
//! every agent uses.
//!
//! The command is part of the desktop app. What it asks of a remote host is also built for the
//! tests of the host, which ask one over a real connection.
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::indexing_slicing
    )
)]

use crate::remote_client::RustRemoteClientState;
use crate::sidecar::BridgeError;
use serde_json::{json, Map, Value};
use std::time::Duration;
#[cfg(feature = "desktop")]
use {
    crate::commands::profile as profile_cmd,
    crate::sidecar::{app_handle_emit_sink, resolve_spawn_config, SidecarState},
    crate::window_registry,
    tauri::{AppHandle, Manager, State, WebviewWindow},
};

// Listing the earlier conversations of a folder starts the agent's program and waits for it.
#[cfg(feature = "desktop")]
const TIMEOUT: Duration = Duration::from_secs(45);
// A remote host waits as long for its own sidecar, so its answer comes before this ends.
const REMOTE_TIMEOUT: Duration = Duration::from_secs(50);

/// The update policy belongs to this desktop build, even in a remote window.
fn local(op: &str) -> Option<Value> {
    (op == "updatePolicy").then(|| json!(crate::bac_updates::WITHHELD_REASON))
}

/// The sidecar method of an operation, or `None` for a name with no sidecar method.
///
/// Every method has a ":" in its name: a host turns the channel of a remote client into a
/// method name that never has one, so these are reached only through this command.
fn method(op: &str) -> Option<&'static str> {
    match op {
        "login" => Some("bac:agents.login"),
        "list" => Some("bac:agents.list"),
        "configure" => Some("bac:agents.configure"),
        "sessions" => Some("bac:agents.sessions"),
        "controls" => Some("bac:agents.controls"),
        "setControl" => Some("bac:agents.setControl"),
        _ => None,
    }
}

#[cfg(feature = "desktop")]
fn is_remote_profile_window(app: &AppHandle, window: &WebviewWindow) -> bool {
    let Some(profile_id) = window_registry::profile_id_for_window(app, window.label()) else {
        return false;
    };
    profile_cmd::profile_get(app.clone(), profile_id)
        .map(|profile| profile.kind == "remote")
        .unwrap_or(false)
}

/// The channel of the host contract for an operation, with the contract's names for what the
/// app sends, or `None` for `configure`: how an agent is started is set on its own host.
/// What is missing is sent as `null`, so it is the host that says what is wrong with a request.
fn remote_request(op: &str, params: &Map<String, Value>) -> Option<(&'static str, Value)> {
    let given = |name: &str| params.get(name).cloned().unwrap_or(Value::Null);
    match op {
        "login" => Some(("bac:agent-login", Value::Object(params.clone()))),
        "list" => Some(("bac:agents", json!({}))),
        "sessions" => Some((
            "bac:agent-sessions",
            json!({ "agentId": given("id"), "cwd": given("cwd") }),
        )),
        "controls" => Some((
            "bac:agent-controls",
            json!({ "sessionId": given("sessionId") }),
        )),
        "setControl" => Some((
            "bac:agent-set-control",
            json!({ "sessionId": given("sessionId"), "controlId": given("id"), "value": given("value") }),
        )),
        _ => None,
    }
}

/// What the sidecar of this machine would have answered, taken out of a host's reply. Each
/// agent of the list is marked as the host's: the app does not show or change how it is started.
fn remote_value(op: &str, mut value: Value) -> Value {
    let mut part = |name: &str| value.get_mut(name).map(Value::take).unwrap_or(Value::Null);
    match op {
        "list" => {
            let mut agents = part("agents");
            for agent in agents.as_array_mut().into_iter().flatten() {
                if let Some(agent) = agent.as_object_mut() {
                    agent.insert("remote".into(), Value::Bool(true));
                }
            }
            agents
        }
        "login" => value,
        "sessions" => part("sessions"),
        _ => part("controls"),
    }
}

fn refusal(reply: &Value) -> Option<&str> {
    reply.pointer("/error/code").and_then(Value::as_str)
}

/// Asks a host. `capabilities` is what the host said when the window connected to it. `send`
/// sends one request of the contract and gives the host's reply: `{ok: true, value}` or
/// `{ok: false, error}`.
///
/// A host that does not offer these agents is not an error for the list, which is then `null`
/// ("none are offered"); nothing else can be asked of such a host.
fn ask_remote(
    capabilities: &Value,
    op: &str,
    params: &Map<String, Value>,
    send: &mut dyn FnMut(&str, Value) -> Result<Value, String>,
) -> Result<Value, BridgeError> {
    let failed = |message: String| BridgeError { message };
    let not_offered = || {
        if op == "list" {
            Ok(Value::Null)
        } else if op == "login" {
            Ok(json!({"state":"unsupported"}))
        } else {
            Err(failed(
                "The host of this window does not offer these agents.".into(),
            ))
        }
    };
    let Some((channel, request)) = remote_request(op, params) else {
        return Err(failed(
            "An agent of a remote host is set up on that host.".into(),
        ));
    };
    // A host without the contract would turn the name of a channel into a method of its
    // sidecar, so it is sent none of them.
    if capabilities
        .pointer("/bac/protocol")
        .and_then(Value::as_str)
        != Some("bac/1")
    {
        return not_offered();
    }
    let mut reply = send(channel, request.clone()).map_err(failed)?;
    if refusal(&reply) == Some("NOT_OPTED_IN") {
        // The first request of a connection, or of a new one after the old one was lost.
        let hello =
            send("bac:hello", json!({ "protocol": "bac/1", "minor": 0 })).map_err(failed)?;
        if hello.pointer("/value/features/agents") != Some(&Value::Bool(true)) {
            return not_offered();
        }
        reply = send(channel, request).map_err(failed)?;
    }
    if reply.get("ok") == Some(&Value::Bool(true)) {
        let value = reply
            .get_mut("value")
            .map(Value::take)
            .unwrap_or(Value::Null);
        return Ok(remote_value(op, value));
    }
    match refusal(&reply) {
        // An older host, a disabled feature, or a window that reaches its host through another.
        Some(
            "UNKNOWN_CHANNEL" | "UNSUPPORTED_FEATURE" | "CONTEXT_NOT_SUPPORTED" | "NOT_OPTED_IN",
        ) => not_offered(),
        _ => Err(failed(
            reply
                .pointer("/error/message")
                .and_then(Value::as_str)
                .unwrap_or("The host did not answer the request.")
                .to_owned(),
        )),
    }
}

/// Asks the host that the window `label` shows, over the connection the window has to it.
pub(crate) fn ask_host(
    client: &RustRemoteClientState,
    label: &str,
    op: &str,
    params: &Map<String, Value>,
) -> Result<Value, BridgeError> {
    let capabilities = client
        .status(label)
        .get("capabilities")
        .cloned()
        .unwrap_or(Value::Null);
    ask_remote(&capabilities, op, params, &mut |channel, request| {
        client.invoke_params(label, channel, Vec::new(), Some(request), REMOTE_TIMEOUT)
    })
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn bac_agents(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, SidecarState>,
    op: String,
    params: Option<Value>,
) -> Result<Value, BridgeError> {
    if let Some(reply) = local(&op) {
        return Ok(reply);
    }
    let Some(method) = method(&op) else {
        return Err(BridgeError {
            message: format!("unknown agent operation: {op}"),
        });
    };
    let params = match params {
        Some(Value::Object(fields)) => fields,
        None | Some(Value::Null) => Map::new(),
        Some(_) => {
            return Err(BridgeError {
                message: "agent operation: params must be an object".into(),
            })
        }
    };
    if is_remote_profile_window(&app, &window) {
        let client = app.state::<RustRemoteClientState>().inner().clone();
        let label = window.label().to_string();
        return tauri::async_runtime::spawn_blocking(move || {
            ask_host(&client, &label, &op, &params)
        })
        .await
        .map_err(|err| BridgeError {
            message: format!("{method} worker failed: {err}"),
        })?;
    }
    let params = Value::Object(params);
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
    fn update_policy_is_answered_only_by_the_local_desktop() {
        assert_eq!(
            local("updatePolicy"),
            Some(json!(crate::bac_updates::WITHHELD_REASON))
        );
        assert_eq!(method("updatePolicy"), None);
        assert_eq!(remote_request("updatePolicy", &Map::new()), None);
        assert_eq!(local("list"), None);
    }

    #[test]
    fn every_operation_is_a_sidecar_method_that_no_remote_channel_is_turned_into() {
        let operations = [
            "login",
            "list",
            "configure",
            "sessions",
            "controls",
            "setControl",
        ];
        for op in operations {
            let name = method(op).unwrap_or_else(|| panic!("{op} has no method"));
            assert_eq!(name, format!("bac:agents.{op}"));
        }
        for other in [
            "",
            "List",
            "list ",
            "bac:agents.list",
            "start",
            "configure.x",
        ] {
            assert_eq!(method(other), None, "{other:?}");
        }
    }

    use bac_host_contracts::{agents, wire, workspace};

    const HOST_ID: &str = "h_0123456789abcdef0123456789abcdef";
    const NOT_OFFERED: &str = "The host of this window does not offer these agents.";

    fn contract() -> Value {
        json!({ "bac": wire::advertisement() })
    }

    fn fields(value: Value) -> Map<String, Value> {
        value.as_object().cloned().unwrap_or_default()
    }

    fn message(result: Result<Value, BridgeError>) -> String {
        result.expect_err("an error").message
    }

    /// A host of the contract. Its sidecar answers `answer`, or fails when there is none.
    struct Host {
        connection: wire::Connection,
        sent: Vec<String>,
        asked: Vec<agents::Request>,
        answer: Option<Value>,
    }

    impl Host {
        fn answering(answer: Option<Value>) -> Self {
            Self {
                connection: wire::Connection::default(),
                sent: Vec::new(),
                asked: Vec::new(),
                answer,
            }
        }

        fn send(&mut self, channel: &str, request: Value) -> Result<Value, String> {
            self.sent.push(channel.to_owned());
            // What the app's client builds for an invoke, as it leaves the client.
            let built =
                json!({"type":"invoke","id":"1","channel":channel,"args":[],"params":request});
            let frame = wire::client_frame(channel, built);
            let (asked, answer) = (&mut self.asked, &self.answer);
            Ok(self.connection.invoke(
                true,
                channel,
                &frame,
                || Ok(HOST_ID.into()),
                |host_id, request| {
                    let workspace::Request::Agents(request) = request else {
                        return Err(workspace::OperationError::Internal);
                    };
                    asked.push(request.clone());
                    let answer = answer
                        .clone()
                        .ok_or(workspace::OperationError::AgentRequestFailed)?;
                    agents::reply(host_id, &request, answer)
                },
            ))
        }

        fn ask(&mut self, op: &str, params: Value) -> Result<Value, BridgeError> {
            ask_remote(&contract(), op, &fields(params), &mut |channel, request| {
                self.send(channel, request)
            })
        }
    }

    #[test]
    fn a_remote_window_gets_the_hosts_agents_without_how_they_are_started() {
        let mut host = Host::answering(Some(json!([
            {"id":"agy","name":"Antigravity","presets":["agy-agent","agy-agent-worktree"],
             "command":"/home/someone/bin/agy","args":["acp"],"defaultCommand":"agy",
             "defaultArgs":["acp"],"env":{"API_KEY":"k"},"path":"/home/someone/bin/agy",
             "available":true,"custom":true,"signIn":"agy login"}
        ])));
        let offered = json!([
            {"id":"agy","name":"Antigravity","presets":["agy-agent","agy-agent-worktree"],
             "available":true,"signIn":"agy login","remote":true}
        ]);
        assert_eq!(host.ask("list", json!({})).ok(), Some(offered.clone()));
        // The first request of a connection says hello once and is then sent again.
        assert_eq!(host.sent, ["bac:agents", "bac:hello", "bac:agents"]);
        assert_eq!(host.ask("list", json!({})).ok(), Some(offered));
        assert_eq!(host.sent.len(), 4);
        assert_eq!(host.asked, [agents::Request::List, agents::Request::List]);
    }

    #[test]
    fn a_login_is_answered_by_the_connected_host_only() {
        let mut host = Host::answering(Some(
            json!({"state":"pending","loginId":"first","private":"no"}),
        ));
        let request = json!({"agentId":"grok","action":"start"});
        assert_eq!(
            host.ask("login", request.clone()).unwrap(),
            json!({"state":"pending","loginId":"first"})
        );
        assert_eq!(
            host.sent,
            ["bac:agent-login", "bac:hello", "bac:agent-login"]
        );
        let unavailable = ask_remote(&Value::Null, "login", &fields(request), &mut |_, _| {
            panic!("upstream host")
        });
        assert_eq!(unavailable.unwrap(), json!({"state":"unsupported"}));
    }

    #[test]
    fn each_operation_is_one_channel_with_the_contracts_names() {
        let mut host = Host::answering(Some(json!([
            {"sdkSessionId":"s-1","timestamp":17,"preview":"first","messageCount":0}
        ])));
        assert_eq!(
            host.ask("sessions", json!({"id":"agy","cwd":"/repo"})).ok(),
            Some(json!([{"sdkSessionId":"s-1","timestamp":17,"preview":"first"}]))
        );
        host.answer = Some(Value::Null);
        assert_eq!(
            host.ask("controls", json!({"sessionId":"t-1"})).ok(),
            Some(Value::Null)
        );
        let controls = json!({"agent":{"id":"agy","name":"Antigravity","version":null},
            "revision":3,"controls":[],"commands":[],"images":true});
        host.answer = Some(controls.clone());
        assert_eq!(
            host.ask(
                "setControl",
                json!({"sessionId":"t-1","id":"model","value":"m-2"})
            )
            .ok(),
            Some(controls)
        );
        assert_eq!(
            host.asked,
            [
                agents::Request::Sessions {
                    agent_id: "agy".into(),
                    cwd: "/repo".into()
                },
                agents::Request::Controls {
                    session_id: "t-1".into()
                },
                agents::Request::SetControl {
                    session_id: "t-1".into(),
                    control_id: "model".into(),
                    value: "m-2".into()
                },
            ]
        );
        // What the host could not do, and what it does not take, are its own words.
        host.answer = None;
        assert_eq!(
            message(host.ask(
                "setControl",
                json!({"sessionId":"t-1","id":"model","value":"m-9"})
            )),
            "The host could not do this for the agent"
        );
        assert_eq!(
            message(host.ask("list", json!({}))),
            "The host could not do this for the agent"
        );
        assert_eq!(
            message(host.ask("sessions", json!({"id":"agy"}))),
            "Invalid BAC request"
        );
    }

    #[test]
    fn how_an_agent_is_started_is_not_asked_of_a_remote_host() {
        let mut host = Host::answering(Some(json!([])));
        assert_eq!(
            message(host.ask("configure", json!({"id":"agy","settings":{"command":"x"}}))),
            "An agent of a remote host is set up on that host."
        );
        assert!(host.sent.is_empty());
    }

    /// The replies of a host in the order it is asked, and the channels it was sent.
    fn scripted(
        capabilities: Value,
        op: &str,
        replies: Vec<Result<Value, String>>,
    ) -> (Result<Value, BridgeError>, Vec<String>) {
        let mut replies = replies.into_iter();
        let mut sent = Vec::new();
        let result = ask_remote(&capabilities, op, &Map::new(), &mut |channel, _| {
            sent.push(channel.to_owned());
            replies
                .next()
                .unwrap_or_else(|| panic!("{channel} was not expected"))
        });
        (result, sent)
    }

    fn refused(code: &str) -> Result<Value, String> {
        Ok(
            json!({"ok":false,"error":{"code":code,"message":"refused","retryable":false,"details":{}}}),
        )
    }

    #[test]
    fn a_host_without_the_agents_offers_none_and_is_asked_nothing_more() {
        let hello = |features: Value| Ok(json!({"ok":true,"value":{"features":features}}));
        // An upstream host, an older protocol, or a window that is not connected.
        for capabilities in [
            json!({}),
            Value::Null,
            json!({"bac":{"protocol":"bac/2","minor":0}}),
        ] {
            let (list, sent) = scripted(capabilities.clone(), "list", vec![]);
            assert_eq!(list.ok(), Some(Value::Null));
            assert!(sent.is_empty());
            let (controls, sent) = scripted(capabilities, "controls", vec![]);
            assert_eq!(message(controls), NOT_OFFERED);
            assert!(sent.is_empty());
        }
        let cases = [
            // A host of the contract from before it had the agents.
            vec![
                refused("NOT_OPTED_IN"),
                hello(json!({"workspaceRead":true})),
            ],
            vec![refused("NOT_OPTED_IN"), hello(json!({"agents":false}))],
            vec![refused("NOT_OPTED_IN"), hello(json!({"agents":"yes"}))],
            // A window that reaches its host through another host cannot say hello.
            vec![refused("NOT_OPTED_IN"), refused("CONTEXT_NOT_SUPPORTED")],
            vec![refused("NOT_OPTED_IN"), refused("STORAGE_UNAVAILABLE")],
            vec![refused("UNKNOWN_CHANNEL")],
            vec![refused("UNSUPPORTED_FEATURE")],
            vec![refused("CONTEXT_NOT_SUPPORTED")],
            // A hello that did not hold is not said again.
            vec![
                refused("NOT_OPTED_IN"),
                hello(json!({"agents":true})),
                refused("NOT_OPTED_IN"),
            ],
        ];
        for replies in cases {
            let count = replies.len();
            let (list, sent) = scripted(contract(), "list", replies.clone());
            assert_eq!(list.ok(), Some(Value::Null), "{replies:?}");
            assert_eq!(sent.len(), count, "{replies:?}");
            let (sessions, sent) = scripted(contract(), "sessions", replies.clone());
            assert_eq!(message(sessions), NOT_OFFERED, "{replies:?}");
            assert_eq!(sent.len(), count, "{replies:?}");
        }
    }

    #[test]
    fn a_host_that_cannot_be_reached_is_an_error_and_not_an_empty_list() {
        let (list, sent) = scripted(
            contract(),
            "list",
            vec![Err("Remote invoke timeout: bac:agents".into())],
        );
        assert_eq!(message(list), "Remote invoke timeout: bac:agents");
        assert_eq!(sent, ["bac:agents"]);
        let (list, sent) = scripted(
            contract(),
            "list",
            vec![
                refused("NOT_OPTED_IN"),
                Err("remote.invoke: connection closed".into()),
            ],
        );
        assert_eq!(message(list), "remote.invoke: connection closed");
        assert_eq!(sent, ["bac:agents", "bac:hello"]);
        let (list, _) = scripted(contract(), "list", vec![refused("INTERNAL_ERROR")]);
        assert_eq!(message(list), "refused");
        let (list, _) = scripted(contract(), "list", vec![Ok(json!("not a reply"))]);
        assert_eq!(message(list), "The host did not answer the request.");
    }
}
