use super::*;
use crate::wire::{advertisement, hello_value, Connection, Error, RESULT_BYTES};
use crate::workspace;
use serde_json::json;

const HOST: &str = "h_0123456789abcdef0123456789abcdef";

fn params(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

fn parsed(channel: &str, value: Value) -> Result<Request, OperationError> {
    parse(channel, &params(value)).expect("an agent channel")
}

fn refused(channel: &str, value: Value) -> &'static str {
    match parsed(channel, value) {
        Err(OperationError::InvalidRequest(field)) => field,
        other => panic!("{channel} was not refused: {other:?}"),
    }
}

#[test]
fn each_channel_takes_exactly_its_own_parameters() {
    assert_eq!(parsed("bac:agents", json!({})), Ok(Request::List));
    assert_eq!(
        parsed("bac:agent-sessions", json!({"agentId":"agy","cwd":"/repo"})),
        Ok(Request::Sessions {
            agent_id: "agy".into(),
            cwd: "/repo".into()
        })
    );
    assert_eq!(
        parsed("bac:agent-controls", json!({"sessionId":"t-1"})),
        Ok(Request::Controls {
            session_id: "t-1".into()
        })
    );
    assert_eq!(
        parsed(
            "bac:agent-set-control",
            json!({"sessionId":"t-1","controlId":"config:thinking level","value":"high"})
        ),
        Ok(Request::SetControl {
            session_id: "t-1".into(),
            control_id: "config:thinking level".into(),
            value: "high".into()
        })
    );
    // An agent may offer the empty text as one of its values.
    assert!(parsed(
        "bac:agent-set-control",
        json!({"sessionId":"t-1","controlId":"mode","value":""})
    )
    .is_ok());
    for channel in [
        "bac:workspace-read",
        "bac:agent",
        "bac:agents.list",
        "agents",
    ] {
        assert!(parse(channel, &params(json!({}))).is_none(), "{channel}");
    }
}

#[test]
fn a_parameter_that_is_missing_extra_or_out_of_bounds_is_refused_by_name() {
    assert_eq!(refused("bac:agents", json!({"agentId":"agy"})), "params");
    let sessions = "bac:agent-sessions";
    assert_eq!(refused(sessions, json!({"cwd":"/repo"})), "params.agentId");
    assert_eq!(
        refused(sessions, json!({"agentId":"a/b","cwd":"/repo"})),
        "params.agentId"
    );
    assert_eq!(
        refused(sessions, json!({"agentId":7,"cwd":"/repo"})),
        "params.agentId"
    );
    assert_eq!(refused(sessions, json!({"agentId":"agy"})), "params.cwd");
    assert_eq!(
        refused(sessions, json!({"agentId":"agy","cwd":""})),
        "params.cwd"
    );
    assert_eq!(
        refused(sessions, json!({"agentId":"agy","cwd":"/a\u{0}b"})),
        "params.cwd"
    );
    assert_eq!(
        refused(
            sessions,
            json!({"agentId":"agy","cwd":"x".repeat(CWD_BYTES + 1)})
        ),
        "params.cwd"
    );
    assert!(parsed(
        sessions,
        json!({"agentId":"agy","cwd":"x".repeat(CWD_BYTES)})
    )
    .is_ok());
    assert_eq!(
        refused(sessions, json!({"agentId":"agy","cwd":"/repo","id":"agy"})),
        "params"
    );

    let controls = "bac:agent-controls";
    assert_eq!(refused(controls, json!({})), "params.sessionId");
    assert_eq!(
        refused(controls, json!({"sessionId":"has space"})),
        "params.sessionId"
    );
    assert_eq!(
        refused(controls, json!({"sessionId":"t-1","id":"model"})),
        "params"
    );

    let set = "bac:agent-set-control";
    assert_eq!(
        refused(set, json!({"controlId":"model","value":"m"})),
        "params.sessionId"
    );
    assert_eq!(
        refused(set, json!({"sessionId":"t-1","value":"m"})),
        "params.controlId"
    );
    assert_eq!(
        refused(set, json!({"sessionId":"t-1","controlId":"","value":"m"})),
        "params.controlId"
    );
    assert_eq!(
        refused(
            set,
            json!({"sessionId":"t-1","controlId":"c".repeat(CONTROL_ID_BYTES + 1),"value":"m"})
        ),
        "params.controlId"
    );
    assert_eq!(
        refused(set, json!({"sessionId":"t-1","controlId":"model"})),
        "params.value"
    );
    assert_eq!(
        refused(
            set,
            json!({"sessionId":"t-1","controlId":"model","value":null})
        ),
        "params.value"
    );
    assert_eq!(
        refused(
            set,
            json!({"sessionId":"t-1","controlId":"model","value":"v".repeat(CONTROL_VALUE_BYTES + 1)})
        ),
        "params.value"
    );
    assert_eq!(
        refused(
            set,
            json!({"sessionId":"t-1","controlId":"model","value":"m","id":"model"})
        ),
        "params"
    );
}

#[test]
fn the_list_says_what_is_offered_and_not_how_it_is_started() {
    let answer = json!([
        {"id":"agy","name":"Antigravity","presets":["agy-agent","agy-agent-worktree"],
         "command":"/home/someone/bin/agy","args":["acp","--secret"],"defaultCommand":"agy",
         "defaultArgs":["acp"],"env":{"API_KEY":"k"},"path":"/home/someone/bin/agy",
         "available":true,"custom":true,"signIn":"agy login"},
        {"id":"grok","name":"Grok","presets":["grok-agent","grok-agent-worktree"],
         "command":"grok","args":["agent","stdio"],"defaultCommand":"grok",
         "defaultArgs":["agent","stdio"],"env":{},"path":null,
         "available":false,"custom":false,"signIn":"grok login"}
    ]);
    assert_eq!(
        reply(HOST, &Request::List, answer),
        Ok(json!({"hostId":HOST,"agents":[
            {"id":"agy","name":"Antigravity","presets":["agy-agent","agy-agent-worktree"],
             "available":true,"signIn":"agy login"},
            {"id":"grok","name":"Grok","presets":["grok-agent","grok-agent-worktree"],
             "available":false,"signIn":"grok login"}
        ]}))
    );
    assert_eq!(
        reply(HOST, &Request::List, json!([])),
        Ok(json!({"hostId":HOST,"agents":[]}))
    );
}

#[test]
fn conversations_are_few_and_their_previews_short() {
    let request = Request::Sessions {
        agent_id: "agy".into(),
        cwd: "/repo".into(),
    };
    let answer = json!([
        {"sdkSessionId":"s-1","timestamp":1_700_000_000_000_u64,"preview":"first","messageCount":3},
        {"sdkSessionId":"s-2","timestamp":-5,"preview":"before 1970"},
        {"sdkSessionId":"s-3","timestamp":1.5,"preview":"not a whole number"},
        {"sdkSessionId":"s-4","timestamp":"yesterday","preview":"é".repeat(PREVIEW_BYTES)}
    ]);
    let value = reply(HOST, &request, answer).unwrap();
    assert_eq!(value["hostId"], HOST);
    assert_eq!(value["agentId"], "agy");
    assert_eq!(
        value["sessions"][0],
        json!({"sdkSessionId":"s-1","timestamp":1_700_000_000_000_u64,"preview":"first"})
    );
    for index in 1..4 {
        assert_eq!(value["sessions"][index]["timestamp"], 0, "{index}");
    }
    // Cut between two characters: "é" is two bytes.
    assert_eq!(
        value["sessions"][3]["preview"],
        "é".repeat(PREVIEW_BYTES / 2)
    );
    let odd = json!([{"sdkSessionId":"s","timestamp":0,"preview":format!("a{}", "é".repeat(PREVIEW_BYTES))}]);
    let preview = reply(HOST, &request, odd).unwrap()["sessions"][0]["preview"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(preview.len(), PREVIEW_BYTES - 1);
    assert!(preview.ends_with('é'));

    let many: Vec<Value> = (0..SESSIONS_LIMIT + 7)
        .map(|index| json!({"sdkSessionId":format!("s-{index}"),"timestamp":index,"preview":"p".repeat(4 * PREVIEW_BYTES)}))
        .collect();
    let value = reply(HOST, &request, Value::Array(many)).unwrap();
    let sessions = value["sessions"].as_array().unwrap();
    assert_eq!(sessions.len(), SESSIONS_LIMIT);
    assert_eq!(sessions[SESSIONS_LIMIT - 1]["sdkSessionId"], "s-49");
    assert!(
        serde_json::to_vec(&value).unwrap().len() < SESSIONS_LIMIT * (PREVIEW_BYTES + 256) + 256
    );
    assert!(SESSIONS_LIMIT * (PREVIEW_BYTES + 256) + 256 < RESULT_BYTES);
}

fn controls_answer() -> Value {
    json!({
        "agent":{"id":"agy","name":"Antigravity","version":"1.5.9","path":"/home/someone/bin/agy"},
        "revision":4,
        "controls":[
            {"id":"model","kind":"model","name":"Model","description":"","value":"m-2","via":"model",
             "options":[{"value":"m-1","name":"One","description":"small","source":"agent"},
                        {"value":"m-2","name":"Two","description":""}]},
            {"id":"config:effort","kind":"thought_level","name":"Effort","description":"how hard",
             "value":7,"options":[{"value":"low","name":"Low","description":""}]}
        ],
        "commands":[{"name":"compact","description":"make it shorter","argumentHint":"[what to keep]","input":{}}],
        "images":true,
        "cwd":"/home/someone/repo"
    })
}

#[test]
fn what_a_session_lets_choose_keeps_its_named_fields_only() {
    let expected = json!({
        "agent":{"id":"agy","name":"Antigravity","version":"1.5.9"},
        "revision":4,
        "controls":[
            {"id":"model","kind":"model","name":"Model","description":"","value":"m-2",
             "options":[{"value":"m-1","name":"One","description":"small"},
                        {"value":"m-2","name":"Two","description":""}]},
            // What it is set to is a text or is not known.
            {"id":"config:effort","kind":"thought_level","name":"Effort","description":"how hard",
             "value":null,"options":[{"value":"low","name":"Low","description":""}]}
        ],
        "commands":[{"name":"compact","description":"make it shorter","argumentHint":"[what to keep]"}],
        "images":true
    });
    let read = Request::Controls {
        session_id: "t-1".into(),
    };
    assert_eq!(
        reply(HOST, &read, controls_answer()),
        Ok(json!({"hostId":HOST,"sessionId":"t-1","controls":expected}))
    );
    let set = Request::SetControl {
        session_id: "t-2".into(),
        control_id: "model".into(),
        value: "m-2".into(),
    };
    assert_eq!(
        reply(HOST, &set, controls_answer()),
        Ok(json!({"hostId":HOST,"sessionId":"t-2","controls":expected}))
    );
    // A session that is not running.
    assert_eq!(
        reply(HOST, &read, Value::Null),
        Ok(json!({"hostId":HOST,"sessionId":"t-1","controls":null}))
    );
    // An agent that did not say its version.
    let mut unversioned = controls_answer();
    unversioned["agent"]["version"] = Value::Null;
    assert_eq!(
        reply(HOST, &read, unversioned).unwrap()["controls"]["agent"],
        json!({"id":"agy","name":"Antigravity","version":null})
    );
}

#[test]
fn an_answer_of_another_shape_is_the_hosts_failure() {
    let sessions = Request::Sessions {
        agent_id: "agy".into(),
        cwd: "/repo".into(),
    };
    let controls = Request::Controls {
        session_id: "t-1".into(),
    };
    let mut no_revision = controls_answer();
    no_revision.as_object_mut().unwrap().remove("revision");
    let mut option_without_value = controls_answer();
    option_without_value["controls"][0]["options"][0] = json!({"name":"One","description":""});
    for (request, answer) in [
        (&Request::List, json!({"agents":[]})),
        (&Request::List, Value::Null),
        (&Request::List, json!([{"id":"agy","name":"Antigravity"}])),
        (
            &Request::List,
            json!([{"id":"agy","name":"A","presets":"agy-agent","available":true,"signIn":""}]),
        ),
        (&sessions, json!({"sessions":[]})),
        (&sessions, json!([{"timestamp":1,"preview":"no id"}])),
        (&controls, json!([])),
        (&controls, json!("text")),
        (&controls, no_revision),
        (&controls, option_without_value),
    ] {
        assert_eq!(
            reply(HOST, request, answer.clone()),
            Err(OperationError::Internal),
            "{answer}"
        );
    }
}

fn frame(channel: &str, params: Value) -> Value {
    json!({"type":"invoke","id":"i","channel":channel,"params":params})
}

fn negotiated() -> Connection {
    let connection = Connection::default();
    let mut hello = frame("bac:hello", advertisement());
    hello["id"] = json!("hello");
    let reply = connection.invoke(
        true,
        "bac:hello",
        &hello,
        || Ok(HOST.into()),
        |_, _| panic!("hello is not a feature"),
    );
    assert_eq!(reply["ok"], true);
    connection
}

#[test]
fn the_channels_are_one_feature_that_hello_names() {
    assert_eq!(hello_value(HOST)["features"]["agents"], AGENTS_ENABLED);
    let fresh = Connection::default();
    let connection = negotiated();
    for (channel, feature, enabled) in AGENT_CHANNELS {
        assert_eq!(feature, "agents");
        assert!(enabled);
        assert!(channel.starts_with("bac:agent"));
        assert!(parse(channel, &Map::new()).is_some());
        let before = fresh.invoke(
            true,
            channel,
            &frame(channel, json!({})),
            || panic!("identity is read by hello only"),
            |_, _| panic!("ran before hello"),
        );
        assert_eq!(before, Error::NotOptedIn.reply());
    }
    // After hello the request is parsed here and given to the host.
    let reply = connection.invoke(
        true,
        "bac:agents",
        &frame("bac:agents", json!({})),
        || panic!("identity is read by hello only"),
        |host, request| {
            assert_eq!(host, HOST);
            assert_eq!(request, workspace::Request::Agents(Request::List));
            Ok(json!({"given":true}))
        },
    );
    assert_eq!(reply, json!({"ok":true,"value":{"given":true}}));
    // What does not parse is refused without asking the host.
    let refused = connection.invoke(
        true,
        "bac:agent-controls",
        &frame(
            "bac:agent-controls",
            json!({"sessionId":"t-1","cwd":"/repo"}),
        ),
        || panic!("identity is read by hello only"),
        |_, _| panic!("ran a request that does not parse"),
    );
    assert_eq!(refused, OperationError::InvalidRequest("params").reply());
    assert_eq!(
        workspace::parse_request("bac:agent-controls", &json!({"sessionId":"t-1"})),
        Ok(workspace::Request::Agents(Request::Controls {
            session_id: "t-1".into()
        }))
    );
}

#[test]
fn a_request_the_host_could_not_do_has_one_fixed_reply() {
    let connection = negotiated();
    let reply = connection.invoke(
        true,
        "bac:agent-set-control",
        &frame(
            "bac:agent-set-control",
            json!({"sessionId":"t-1","controlId":"model","value":"/home/someone/secret"}),
        ),
        || panic!("identity is read by hello only"),
        |_, _| Err(OperationError::AgentRequestFailed),
    );
    assert_eq!(
        reply,
        json!({"ok":false,"error":{"code":"AGENT_REQUEST_FAILED",
            "message":"The host could not do this for the agent","retryable":false,"details":{}}})
    );
}

#[test]
fn a_reply_over_the_frame_limit_is_not_sent() {
    let connection = negotiated();
    let reply = connection.invoke(
        true,
        "bac:agent-controls",
        &frame("bac:agent-controls", json!({"sessionId":"t-1"})),
        || panic!("identity is read by hello only"),
        |host, request| {
            let workspace::Request::Agents(request) = request else {
                panic!("not an agent request");
            };
            let mut answer = controls_answer();
            answer["controls"][0]["description"] = json!("d".repeat(RESULT_BYTES));
            super::reply(host, &request, answer)
        },
    );
    assert_eq!(reply, Error::ResponseTooLarge.reply());
}

#[test]
fn a_clients_frame_for_these_channels_has_no_args() {
    use crate::wire::client_frame;
    let upstream =
        json!({"type":"invoke","id":"1","channel":"claude:get-session-state","args":["t-1"]});
    assert_eq!(
        client_frame("claude:get-session-state", upstream.clone()),
        upstream
    );
    let own = json!({"type":"invoke","id":"2","channel":"bac:agents","args":[],"params":{},"contextId":"pc-1"});
    assert_eq!(
        client_frame("bac:agents", own),
        json!({"type":"invoke","id":"2","channel":"bac:agents","params":{},"contextId":"pc-1"})
    );
    // The frame the upstream client builds is one that a negotiated connection takes.
    let connection = negotiated();
    let built = json!({"type":"invoke","id":"3","channel":"bac:agents","args":[],"params":{}});
    let run = |_: &str, _: workspace::Request| Ok(json!({}));
    assert_eq!(
        connection.invoke(true, "bac:agents", &built, || Ok(HOST.into()), run),
        Error::InvalidRequest("frame").reply()
    );
    assert_eq!(
        connection.invoke(
            true,
            "bac:agents",
            &client_frame("bac:agents", built),
            || Ok(HOST.into()),
            run
        ),
        json!({"ok":true,"value":{}})
    );
}

const TURN_ID: &str = "batp-0123456789abcdef0123456789abcdef";

fn claude_turn() -> Request {
    Request::ClaudeTurn {
        session_id: "t-1".into(),
        client_message_id: "batc-op_1".into(),
    }
}

#[test]
fn a_claude_turn_is_asked_by_session_and_client_message() {
    let channel = "bac:claude-turn";
    assert_eq!(
        parsed(
            channel,
            json!({"sessionId":"t-1","clientMessageId":"batc-op_1"})
        ),
        Ok(claude_turn())
    );
    let longest = "c".repeat(128);
    assert_eq!(
        parsed(
            channel,
            json!({"sessionId":"t-1","clientMessageId":longest})
        ),
        Ok(Request::ClaudeTurn {
            session_id: "t-1".into(),
            client_message_id: longest.clone()
        })
    );
    assert_eq!(refused(channel, json!({})), "params.sessionId");
    assert_eq!(
        refused(channel, json!({"clientMessageId":"m"})),
        "params.sessionId"
    );
    assert_eq!(
        refused(channel, json!({"sessionId":"t-1"})),
        "params.clientMessageId"
    );
    for bad in [
        json!(""),
        json!("a b"),
        json!("a/b"),
        json!("c".repeat(129)),
        json!(7),
        Value::Null,
    ] {
        assert_eq!(
            refused(channel, json!({"sessionId":"t-1","clientMessageId":bad})),
            "params.clientMessageId",
            "{bad}"
        );
        assert_eq!(
            refused(channel, json!({"sessionId":bad,"clientMessageId":"m"})),
            "params.sessionId",
            "{bad}"
        );
    }
    assert_eq!(
        refused(
            channel,
            json!({"sessionId":"t-1","clientMessageId":"m","turnId":TURN_ID})
        ),
        "params"
    );
}

#[test]
fn a_claude_turn_is_unknown_open_or_ended_and_nothing_else() {
    let request = claude_turn();
    for (answer, expected) in [
        (json!({"state":"unknown"}), json!({"state":"unknown"})),
        (
            json!({"state":"open","turnId":TURN_ID}),
            json!({"state":"open","turnId":TURN_ID}),
        ),
        (
            json!({"state":"ended","turnId":TURN_ID,"reason":"completed","sdkSessionId":"s-1"}),
            json!({"state":"ended","turnId":TURN_ID,"reason":"completed","sdkSessionId":"s-1"}),
        ),
        (
            json!({"state":"ended","turnId":TURN_ID,"reason":"aborted","sdkSessionId":null}),
            json!({"state":"ended","turnId":TURN_ID,"reason":"aborted","sdkSessionId":null}),
        ),
        // Only the named fields leave the host.
        (
            json!({"state":"open","turnId":TURN_ID,"owner":3,"clientMessageId":"m"}),
            json!({"state":"open","turnId":TURN_ID}),
        ),
        (
            json!({"state":"unknown","turnId":TURN_ID}),
            json!({"state":"unknown"}),
        ),
    ] {
        assert_eq!(
            reply(HOST, &request, answer.clone()),
            Ok(expected),
            "{answer}"
        );
    }
    for answer in [
        Value::Null,
        json!({}),
        json!({"state":"running","turnId":TURN_ID}),
        json!({"state":"open"}),
        json!({"state":"open","turnId":"batp-0123456789ABCDEF0123456789abcdef"}),
        json!({"state":"open","turnId":"batp-0123456789abcdef0123456789abcde"}),
        json!({"state":"open","turnId":"batc-0123456789abcdef0123456789abcdef"}),
        json!({"state":"ended","turnId":TURN_ID,"sdkSessionId":null}),
        json!({"state":"ended","turnId":TURN_ID,"reason":7,"sdkSessionId":null}),
        json!({"state":"ended","turnId":TURN_ID,"reason":"completed","sdkSessionId":7}),
    ] {
        assert_eq!(
            reply(HOST, &request, answer.clone()),
            Err(OperationError::Internal),
            "{answer}"
        );
    }
}

#[test]
fn hello_names_claude_turns_with_their_own_channel() {
    assert_eq!(
        CLAUDE_TURN_CHANNELS,
        [("bac:claude-turn", "claudeTurnIds", CLAUDE_TURN_IDS_ENABLED)]
    );
    assert!(CLAUDE_TURN_IDS_ENABLED);
    assert_eq!(hello_value(HOST)["features"]["claudeTurnIds"], true);
    let channel = "bac:claude-turn";
    let params = json!({"sessionId":"t-1","clientMessageId":"batc-op_1"});
    let before = Connection::default().invoke(
        true,
        channel,
        &frame(channel, params.clone()),
        || panic!("identity is read by hello only"),
        |_, _| panic!("ran before hello"),
    );
    assert_eq!(before, Error::NotOptedIn.reply());
    let connection = negotiated();
    let reply = connection.invoke(
        true,
        channel,
        &frame(channel, params),
        || panic!("identity is read by hello only"),
        |host, request| {
            assert_eq!(host, HOST);
            assert_eq!(request, workspace::Request::Agents(claude_turn()));
            Ok(json!({"state":"unknown"}))
        },
    );
    assert_eq!(reply, json!({"ok":true,"value":{"state":"unknown"}}));
    let refused = connection.invoke(
        true,
        channel,
        &frame(channel, json!({"sessionId":"t-1","clientMessageId":""})),
        || panic!("identity is read by hello only"),
        |_, _| panic!("ran a request that does not parse"),
    );
    assert_eq!(
        refused,
        json!({"ok":false,"error":{"code":"INVALID_REQUEST","message":"Invalid BAC request",
            "retryable":false,"details":{"field":"params.clientMessageId"}}})
    );
}

#[test]
fn login_accepts_only_agent_auth_actions_and_scopes_challenges_to_the_initiator() {
    let channel = "bac:agent-login";
    for request in [
        json!({"agentId":"gemini","action":"start"}),
        json!({"agentId":"agy","action":"start","command":"/tmp/login"}),
        json!({"agentId":"grok","action":"submit","loginId":"a","code":"b"}),
        json!({"agentId":"agy","action":"submit","loginId":"a","code":"a\nb"}),
        json!({"agentId":"agy","action":"cancel"}),
        json!({"agentId":"agy","action":"logout"}),
    ] {
        assert!(parsed(channel, request).is_err());
    }
    let submit = parsed(
        channel,
        json!({"agentId":"agy","action":"submit","loginId":"handle","code":"paste-back"}),
    )
    .unwrap();
    let debug = format!("{submit:?}");
    assert!(!debug.contains("handle") && !debug.contains("paste-back"));
    let status = parsed(channel, json!({"agentId":"grok","action":"status"})).unwrap();
    assert_eq!(
        reply(HOST, &status, json!({"state":"signedIn","private":"no"})).unwrap(),
        json!({"state":"signedIn"})
    );
    let prompt = json!({"state":"device","url":"https://accounts.x.ai/device","code":"AAAA-BBBB"});
    assert!(reply(HOST, &status, prompt.clone()).is_err());
    let poll = parsed(
        channel,
        json!({"agentId":"grok","action":"poll","loginId":"abc"}),
    )
    .unwrap();
    assert_eq!(reply(HOST, &poll, prompt.clone()).unwrap(), prompt);
}
