//! Agents that run in their own programs on the host: which ones the host offers, the
//! conversations one of them kept for a folder, and what a session lets its user choose.
//! The host asks its own runtime and gives the answer to `reply`, which keeps the fields
//! named here and nothing else. How an agent is started stays on the host.
//!
//! `bac:claude-turn` asks the same runtime for the turn of a prompt that was handed to
//! Claude, by the session and the client message identifier the prompt was sent with.

use crate::workspace::{valid_id, OperationError};
use serde::{de::DeserializeOwned, Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

pub const AGENTS_ENABLED: bool = true;
pub const AGENT_TURN_IDS_ENABLED: bool = true;
/// Channel, feature and whether it is enabled, as in `wire::STAGE_A_CHANNELS`. The five
/// channels are one feature.
pub const AGENT_CHANNELS: [(&str, &str, bool); 5] = [
    ("bac:agent-login", "agents", AGENTS_ENABLED),
    ("bac:agents", "agents", AGENTS_ENABLED),
    ("bac:agent-sessions", "agents", AGENTS_ENABLED),
    ("bac:agent-controls", "agents", AGENTS_ENABLED),
    ("bac:agent-set-control", "agents", AGENTS_ENABLED),
];
pub const CLAUDE_TURN_IDS_ENABLED: bool = true;
/// The turn of a prompt handed to Claude is a feature of its own channel.
pub const CLAUDE_TURN_CHANNELS: [(&str, &str, bool); 1] =
    [("bac:claude-turn", "claudeTurnIds", CLAUDE_TURN_IDS_ENABLED)];
pub const CWD_BYTES: usize = 4_096;
pub const CONTROL_ID_BYTES: usize = 256;
pub const CONTROL_VALUE_BYTES: usize = 1_024;
pub const SESSIONS_LIMIT: usize = 50;
pub const PREVIEW_BYTES: usize = 1_024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Request {
    List,
    Login(Login),
    Sessions {
        agent_id: String,
        cwd: String,
    },
    Controls {
        session_id: String,
    },
    SetControl {
        session_id: String,
        control_id: String,
        value: String,
    },
    ClaudeTurn {
        session_id: String,
        client_message_id: String,
    },
}

// A login runs only the selected host's CLI. Keep paste-back codes and opaque login
// handles out of debug output, including when this request is nested in another type.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Login {
    agent_id: String,
    action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    login_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
}

impl std::fmt::Debug for Login {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Login")
            .field("agent_id", &self.agent_id)
            .field("action", &self.action)
            .finish_non_exhaustive()
    }
}

fn login(params: &Map<String, Value>) -> Result<Request, OperationError> {
    let agent_id = id(params, "agentId", "params.agentId")?;
    if !matches!(agent_id.as_str(), "agy" | "grok") {
        return Err(OperationError::InvalidRequest("params.agentId"));
    }
    let action = id(params, "action", "params.action")?;
    let login_id = || id(params, "loginId", "params.loginId");
    let (login_id, code) = match action.as_str() {
        "status" | "start" => {
            only(params, &["agentId", "action"])?;
            (None, None)
        }
        "poll" | "cancel" => {
            only(params, &["agentId", "action", "loginId"])?;
            (Some(login_id()?), None)
        }
        "submit" if agent_id == "agy" => {
            only(params, &["agentId", "action", "loginId", "code"])?;
            let code = text(params, "code", "params.code", 1..=4096)?;
            if !code.bytes().all(|b| b.is_ascii_graphic()) {
                return Err(OperationError::InvalidRequest("params.code"));
            }
            (Some(login_id()?), Some(code))
        }
        _ => return Err(OperationError::InvalidRequest("params.action")),
    };
    Ok(Request::Login(Login {
        agent_id,
        action,
        login_id,
        code,
    }))
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
enum LoginReply {
    SignedIn,
    SignedOut,
    Unknown,
    Missing,
    Unsupported,
    Busy,
    Failed,
    Expired,
    Cancelled,
    Pending {
        #[serde(rename = "loginId", skip_serializing_if = "Option::is_none")]
        login_id: Option<String>,
    },
    Authorization {
        url: String,
    },
    Device {
        url: String,
        code: String,
    },
}

fn only(params: &Map<String, Value>, keys: &[&str]) -> Result<(), OperationError> {
    if params.keys().any(|name| !keys.contains(&name.as_str())) {
        return Err(OperationError::InvalidRequest("params"));
    }
    Ok(())
}

fn id(
    params: &Map<String, Value>,
    key: &str,
    field: &'static str,
) -> Result<String, OperationError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|id| valid_id(id))
        .map(str::to_owned)
        .ok_or(OperationError::InvalidRequest(field))
}

fn text(
    params: &Map<String, Value>,
    key: &str,
    field: &'static str,
    bytes: std::ops::RangeInclusive<usize>,
) -> Result<String, OperationError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| bytes.contains(&text.len()) && !text.contains('\0'))
        .map(str::to_owned)
        .ok_or(OperationError::InvalidRequest(field))
}

/// The request of an agent channel, or `None` for a channel that is not one of them.
pub fn parse(
    channel: &str,
    params: &Map<String, Value>,
) -> Option<Result<Request, OperationError>> {
    let session_id = || id(params, "sessionId", "params.sessionId");
    Some(match channel {
        "bac:agent-login" => login(params),
        "bac:agents" => only(params, &[]).map(|()| Request::List),
        "bac:agent-sessions" => only(params, &["agentId", "cwd"]).and_then(|()| {
            Ok(Request::Sessions {
                agent_id: id(params, "agentId", "params.agentId")?,
                cwd: text(params, "cwd", "params.cwd", 1..=CWD_BYTES)?,
            })
        }),
        "bac:agent-controls" => only(params, &["sessionId"]).and_then(|()| {
            Ok(Request::Controls {
                session_id: session_id()?,
            })
        }),
        "bac:agent-set-control" => {
            only(params, &["sessionId", "controlId", "value"]).and_then(|()| {
                Ok(Request::SetControl {
                    session_id: session_id()?,
                    control_id: text(
                        params,
                        "controlId",
                        "params.controlId",
                        1..=CONTROL_ID_BYTES,
                    )?,
                    value: text(params, "value", "params.value", 0..=CONTROL_VALUE_BYTES)?,
                })
            })
        }
        "bac:claude-turn" => only(params, &["sessionId", "clientMessageId"]).and_then(|()| {
            Ok(Request::ClaudeTurn {
                session_id: session_id()?,
                client_message_id: id(params, "clientMessageId", "params.clientMessageId")?,
            })
        }),
        _ => return None,
    })
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Agent {
    id: String,
    name: String,
    presets: Vec<String>,
    available: bool,
    sign_in: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    sdk_session_id: String,
    #[serde(deserialize_with = "milliseconds")]
    timestamp: u64,
    preview: String,
}

#[derive(Deserialize, Serialize)]
struct AgentInfo {
    id: String,
    name: String,
    version: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Choice {
    value: String,
    name: String,
    description: String,
}

#[derive(Deserialize, Serialize)]
struct Control {
    id: String,
    kind: String,
    name: String,
    description: String,
    #[serde(deserialize_with = "text_or_none")]
    value: Option<String>,
    options: Vec<Choice>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Command {
    name: String,
    description: String,
    argument_hint: String,
}

#[derive(Deserialize, Serialize)]
struct Controls {
    agent: AgentInfo,
    revision: u64,
    controls: Vec<Control>,
    commands: Vec<Command>,
    images: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentsReply<'a> {
    host_id: &'a str,
    agents: Vec<Agent>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionsReply<'a> {
    host_id: &'a str,
    agent_id: &'a str,
    sessions: Vec<Conversation>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ControlsReply<'a> {
    host_id: &'a str,
    session_id: &'a str,
    controls: Option<Controls>,
}

// The turn of a prompt handed to Claude: not known to the host, still open, or ended with
// what the first terminal of the turn said.
#[derive(Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
enum ClaudeTurn {
    Unknown,
    #[serde(rename_all = "camelCase")]
    Open {
        #[serde(deserialize_with = "turn_id")]
        turn_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Ended {
        #[serde(deserialize_with = "turn_id")]
        turn_id: String,
        reason: String,
        sdk_session_id: Option<String>,
    },
}

// `batp-` and 32 lowercase hexadecimal digits.
fn turn_id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let id = String::deserialize(deserializer)?;
    let digits = id.strip_prefix("batp-").unwrap_or_default();
    if digits.len() == 32
        && digits
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        Ok(id)
    } else {
        Err(serde::de::Error::custom("not a turn identifier"))
    }
}

// A time that is not a whole number of milliseconds since 1970 is "not known".
fn milliseconds<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    Ok(Value::deserialize(deserializer)?.as_u64().unwrap_or(0))
}

// What a control is set to is a text, or it is not known.
fn text_or_none<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    Ok(match Value::deserialize(deserializer)? {
        Value::String(text) => Some(text),
        _ => None,
    })
}

fn cut(text: &mut String, bytes: usize) {
    if text.len() > bytes {
        let mut end = bytes;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
}

fn read<T: DeserializeOwned>(answer: Value) -> Result<T, OperationError> {
    serde_json::from_value(answer).map_err(|_| OperationError::Internal)
}

/// The reply to `request` for what the host's runtime answered. An answer of another shape
/// is a failure of the host, so nothing of it is passed on.
pub fn reply(host_id: &str, request: &Request, answer: Value) -> Result<Value, OperationError> {
    match request {
        Request::List => serde_json::to_value(AgentsReply {
            host_id,
            agents: read(answer)?,
        }),
        Request::Sessions { agent_id, .. } => {
            let mut sessions: Vec<Conversation> = read(answer)?;
            sessions.truncate(SESSIONS_LIMIT);
            for session in &mut sessions {
                cut(&mut session.preview, PREVIEW_BYTES);
            }
            serde_json::to_value(SessionsReply {
                host_id,
                agent_id,
                sessions,
            })
        }
        // A session that is not running has nothing to choose: the answer is null.
        Request::Controls { session_id } | Request::SetControl { session_id, .. } => {
            serde_json::to_value(ControlsReply {
                host_id,
                session_id,
                controls: read(answer)?,
            })
        }
        Request::Login(login) => {
            let value = read::<LoginReply>(answer)?;
            match &value {
                LoginReply::Authorization { .. }
                    if login.agent_id != "agy" || login.action != "poll" =>
                {
                    return Err(OperationError::Internal)
                }
                LoginReply::Device { .. } if login.agent_id != "grok" || login.action != "poll" => {
                    return Err(OperationError::Internal)
                }
                LoginReply::Pending { login_id: Some(_) } if login.action != "start" => {
                    return Err(OperationError::Internal)
                }
                _ => {}
            }
            serde_json::to_value(value)
        }
        Request::ClaudeTurn { .. } => serde_json::to_value(read::<ClaudeTurn>(answer)?),
    }
    .map_err(|_| OperationError::Internal)
}

#[cfg(test)]
#[path = "agents_tests.rs"]
mod tests;
