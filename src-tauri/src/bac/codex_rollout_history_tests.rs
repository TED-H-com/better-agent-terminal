// Resumed Codex threads and the history index. Included into the Codex
// app-server tests (bac-hook: codex-rollout-tests) to reuse their session and
// host fixtures; the implementation is in codex_rollout_history.rs.

fn rollout_scratch(name: &str) -> PathBuf {
    let dir = env::temp_dir().join(format!(
        "bat-rollout-{name}-{}-{}",
        std::process::id(),
        now_millis()
    ));
    fs::create_dir_all(&dir).expect("create rollout scratch dir");
    dir
}

fn rollout_line(entry_type: &str, payload: Value) -> String {
    json!({ "timestamp": "2026-12-23T00:00:00Z", "type": entry_type, "payload": payload }).to_string()
}

/// A session_meta line, four unpaired messages, then turns of ten lines and six
/// rows each: paired user and assistant messages, two reasoning rows and two
/// tool calls, one completed by an output line. The base's one tail page (500
/// lines) is the newest fifty turns, exactly `MSG_BUFFER_CAP` rows.
fn write_turn_rollout(path: &Path, turns: usize) -> usize {
    let mut out = std::io::BufWriter::new(fs::File::create(path).expect("create rollout"));
    let mut lines = vec![rollout_line("session_meta", json!({ "id": "thread-1" }))];
    for k in 0..2 {
        lines.push(rollout_line("event_msg", json!({ "type": "user_message", "message": format!("intro {k}") })));
        lines.push(rollout_line("event_msg", json!({ "type": "agent_message", "message": format!("welcome {k}") })));
    }
    for line in lines {
        writeln!(out, "{line}").unwrap();
    }
    for i in 0..turns {
        for line in [
            rollout_line("event_msg", json!({ "type": "task_started", "turn_id": format!("turn-{i}") })),
            rollout_line("event_msg", json!({ "type": "user_message", "message": format!("question {i}") })),
            rollout_line("response_item", json!({ "type": "message", "role": "user",
                "content": [{ "type": "input_text", "text": format!("question {i}") }] })),
            rollout_line("response_item", json!({ "type": "reasoning", "id": format!("rs-{i}"),
                "summary": [{ "type": "summary_text", "text": format!("think {i}") }] })),
            rollout_line("response_item", json!({ "type": "function_call", "name": "exec_command",
                "arguments": json!({ "cmd": format!("echo {i}") }).to_string(), "call_id": format!("call-{i}") })),
            rollout_line("response_item", json!({ "type": "function_call_output",
                "call_id": format!("call-{i}"), "output": format!("out {i}") })),
            rollout_line("response_item", json!({ "type": "reasoning", "id": format!("rs-{i}-b"),
                "summary": [{ "type": "summary_text", "text": format!("check {i}") }] })),
            rollout_line("response_item", json!({ "type": "function_call", "name": "view_image",
                "arguments": json!({ "path": format!("{i}.png") }).to_string(), "call_id": format!("view-{i}") })),
            rollout_line("event_msg", json!({ "type": "agent_message", "message": format!("answer {i}") })),
            rollout_line("response_item", json!({ "type": "message", "role": "assistant",
                "content": [{ "type": "output_text", "text": format!("answer {i}") }] })),
        ] {
            writeln!(out, "{line}").unwrap();
        }
    }
    out.flush().unwrap();
    4 + 6 * turns
}

/// A session as `resume_session_locked` inserts it before reading the rollout,
/// and the history index that identifies it.
fn rollout_resume_target() -> (CodexAppServerState, crate::remote_history::History) {
    let state = CodexAppServerState::default();
    let mut session = test_codex_session();
    session.messages.clear();
    let owner = session.remote_history.clone();
    state.inner.sessions.lock().unwrap().insert("session-1".into(), session);
    (state, owner)
}

/// Every row a remote client reaches: the tail, then `claude:remote-history`
/// pages from the newest row to row 0. Pages must be contiguous.
fn rollout_rows_from_newest_to_first(state: &CodexAppServerState) -> (Value, Vec<Value>) {
    let mut tail = state.remote_tail("session-1").expect("session tail");
    let page = tail[0]["remotePage"].clone();
    tail[0].as_object_mut().unwrap().remove("remotePage");
    let total = page["total"].as_u64().unwrap() as usize;
    let mut end = page["before"].as_u64().unwrap() as usize;
    assert_eq!(end + tail.len(), total);
    let mut pages = vec![tail];
    while end > 0 {
        let earlier = state
            .remote_page("session-1", &json!({ "key": page["key"], "before": end, "limit": 120 }))
            .expect("remote history page");
        assert_eq!(earlier["end"], end);
        let start = earlier["start"].as_u64().unwrap() as usize;
        let rows = earlier["messages"].as_array().unwrap().clone();
        assert!(start < end && end - start == rows.len(), "page {start}..{end} has {} rows", rows.len());
        assert_eq!(earlier["hasMore"], start > 0);
        pages.push(rows);
        end = start;
    }
    (page, pages.into_iter().rev().flatten().collect())
}

fn installed_rollout(state: &CodexAppServerState) -> (usize, Vec<Value>) {
    let sessions = state.inner.sessions.lock().unwrap();
    let session = sessions.get("session-1").unwrap();
    (session.remote_history.len(), session.messages.clone())
}

#[test]
fn resumed_rollout_offers_every_row_through_the_history_index() {
    let dir = rollout_scratch("index");
    let path = dir.join("rollout-thread-1.jsonl");
    let rows = write_turn_rollout(&path, 1666);
    assert_eq!(rows, 10_000);
    let (state, owner) = rollout_resume_target();
    let (installed, stats, error) =
        rollout_history::install_with(&state, Some(fs::File::open(&path)), &[], "session-1", "thread-1", &owner, &mut || {});
    assert!(installed && error.is_none());

    let (page, paged) = rollout_rows_from_newest_to_first(&state);
    assert_eq!(page["total"], rows);
    assert_eq!(stats.rows, rows);
    // The same rows, ids and pairing as converting the whole rollout at once.
    let whole = codex_history_items_from_content_at("session-1", &fs::read_to_string(&path).unwrap(), Some(0));
    assert_eq!(whole.len(), rows);
    assert_eq!(paged.len(), rows);
    for (index, (row, expected)) in paged.iter().zip(&whole).enumerate() {
        assert_eq!(row, expected, "row {index}");
    }

    // The newest window equals the base's one tail page, which the base kept
    // whole in memory; the newest rows are in memory now as well.
    let base = codex_history_page_from_path(&path, "session-1", None).unwrap();
    let base_items = base["items"].as_array().unwrap();
    assert_eq!(base_items.len(), MSG_BUFFER_CAP);
    let (on_disk, messages) = installed_rollout(&state);
    assert_eq!((on_disk, messages.len()), (rows - MSG_BUFFER_CAP, MSG_BUFFER_CAP));
    assert_eq!(&messages, base_items);
    assert!(stats.peak_line < 64 * 1024, "line buffer {}", stats.peak_line);
    fs::remove_dir_all(dir).ok();
}

#[test]
fn oversized_rollout_line_becomes_one_gap_row() {
    let dir = rollout_scratch("gap");
    let path = dir.join("rollout-thread-1.jsonl");
    let mut out = std::io::BufWriter::new(fs::File::create(&path).unwrap());
    let small = |i: usize| rollout_line("event_msg", json!({ "type": "agent_message", "message": format!("row {i}") }));
    for i in 0..3 {
        writeln!(out, "{}", small(i)).unwrap();
    }
    let gap_start = out.get_ref().metadata().unwrap().len() + out.buffer().len() as u64;
    // One byte above the cap, counting the newline.
    let prefix = r#"{"type":"event_msg","payload":{"type":"agent_message","message":""#;
    let suffix = "\"}}\n";
    out.write_all(prefix.as_bytes()).unwrap();
    let padding = rollout_history::LINE_CAP + 1 - prefix.len() - suffix.len();
    let chunk = vec![b'x'; 1024 * 1024];
    let mut written = 0;
    while written < padding {
        let n = chunk.len().min(padding - written);
        out.write_all(&chunk[..n]).unwrap();
        written += n;
    }
    out.write_all(suffix.as_bytes()).unwrap();
    let gap_len = (rollout_history::LINE_CAP + 1) as u64;
    for i in 4..7 {
        writeln!(out, "{}", small(i)).unwrap();
    }
    out.flush().unwrap();
    drop(out);

    let (state, owner) = rollout_resume_target();
    let (installed, stats, error) =
        rollout_history::install_with(&state, Some(fs::File::open(&path)), &[], "session-1", "thread-1", &owner, &mut || {});
    assert!(installed && error.is_none());
    let (page, rows) = rollout_rows_from_newest_to_first(&state);
    assert_eq!(page["total"], 7);
    assert!(stats.peak_line <= rollout_history::LINE_CAP, "line buffer {}", stats.peak_line);
    assert_eq!(stats.gaps, 1);
    let gap_id = format!("hist-gap-{gap_start}-{}", gap_start + gap_len);
    for (index, row) in rows.iter().enumerate() {
        if index == 3 {
            assert_eq!(row["id"], gap_id);
            assert_eq!(row["role"], "system");
            assert_eq!(row["historyGap"]["id"], gap_id);
            assert_eq!(row["historyGap"]["sizeBytes"], gap_len);
        } else {
            assert_eq!(row["content"], format!("row {index}"));
        }
    }
    fs::remove_dir_all(dir).ok();
}

#[test]
fn small_rollout_resumes_as_on_the_base() {
    let dir = rollout_scratch("small");
    let path = dir.join("rollout-thread-1.jsonl");
    fs::write(&path, r#"{"timestamp":"2026-05-11T00:00:00Z","type":"session_meta","payload":{"id":"thread-1"}}
{"timestamp":"2026-05-11T00:00:01Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}
{"timestamp":"2026-05-11T00:00:02Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"again"}]}}
{"timestamp":"2026-05-11T00:00:03Z","type":"event_msg","payload":{"type":"user_message","message":"again"}}
{"timestamp":"2026-05-11T00:00:04Z","type":"response_item","payload":{"type":"reasoning","id":"reasoning-1","summary":[{"type":"summary_text","text":"inspect first"}]}}
{"timestamp":"2026-05-11T00:00:05Z","type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"git status\"}","call_id":"call-1"}}
{"timestamp":"2026-05-11T00:00:06Z","type":"event_msg","payload":{"type":"exec_command_end","call_id":"call-1","command":["git","status"],"exit_code":0,"aggregated_output":"clean"}}
{"timestamp":"2026-05-11T00:00:07Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call-1","output":"clean"}}
{"timestamp":"2026-05-11T00:00:08Z","type":"event_msg","payload":{"type":"agent_message","message":"Checking"}}
{"timestamp":"2026-05-11T00:00:09Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Checking"}]}}
{"timestamp":"2026-05-11T00:00:10Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Checking"}]}}
{"timestamp":"2026-05-11T00:00:11Z","type":"event_msg","payload":{"type":"agent_message","message":"Checking"}}
{"timestamp":"2026-05-11T00:00:12Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1"}}
{"timestamp":"2026-05-11T00:00:13Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-2"}}
{"timestamp":"2026-05-11T00:00:14Z","type":"event_msg","payload":{"type":"user_message","message":"again"}}
{"timestamp":"2026-05-11T00:00:15Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Repeated reply"}]}}
{"timestamp":"2026-05-11T00:00:16Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Repeated reply"}]}}
"#).unwrap();
    let base = codex_history_page_from_path(&path, "session-1", None).unwrap();
    assert_eq!(base["hasMore"], false);
    let base_items = base["items"].as_array().unwrap().clone();
    assert_eq!(base_items.len(), 8);
    let (state, owner) = rollout_resume_target();
    let (installed, _, error) =
        rollout_history::install_with(&state, Some(fs::File::open(&path)), &[], "session-1", "thread-1", &owner, &mut || {});
    assert!(installed && error.is_none());
    let (on_disk, messages) = installed_rollout(&state);
    assert_eq!(on_disk, 0);
    assert_eq!(messages, base_items);
    let (page, rows) = rollout_rows_from_newest_to_first(&state);
    assert_eq!(page["total"], base_items.len());
    assert_eq!(rows, base_items);
    fs::remove_dir_all(dir).ok();
}

#[test]
fn large_rollout_rows_stay_within_the_pending_budget() {
    let dir = rollout_scratch("large");
    let path = dir.join("rollout-thread-1.jsonl");
    let rows = crate::transcript_file::tests::large_fixture(&path, 48, true);
    let (state, owner) = rollout_resume_target();
    let (installed, stats, error) =
        rollout_history::install_with(&state, Some(fs::File::open(&path)), &[], "session-1", "thread-1", &owner, &mut || {});
    assert!(installed && error.is_none());
    let line = fs::metadata(&path).unwrap().len() as usize / rows;
    assert!(
        stats.peak_pending <= rollout_history::PENDING_BYTES + line,
        "pending {} line {line}",
        stats.peak_pending
    );
    assert!(stats.peak_line <= 2 * line, "line buffer {}", stats.peak_line);
    let (on_disk, messages) = installed_rollout(&state);
    assert_eq!(on_disk + messages.len(), rows);
    // What stays in memory is what a resume that read one page kept.
    let base = codex_history_page_from_path(&path, "session-1", None).unwrap();
    assert_eq!(Value::Array(messages), base["items"]);
    let (page, paged) = rollout_rows_from_newest_to_first(&state);
    assert_eq!(page["total"], rows);
    for (index, row) in paged.iter().enumerate() {
        assert_eq!(row["id"], format!("hist-user-{}", index * line), "row {index}");
    }
    fs::remove_dir_all(dir).ok();
}

#[test]
fn ingestion_never_installs_into_a_stopped_reset_or_rebound_session() {
    let dir = rollout_scratch("stale");
    let path = dir.join("rollout-thread-1.jsonl");
    write_turn_rollout(&path, 1666);
    let cases: [(&str, fn(&CodexAppServerState)); 4] = [
        ("stopped", |state| {
            state.stop_session("session-1".into());
        }),
        ("stopped and started again", |state| {
            state.stop_session("session-1".into());
            let mut fresh = test_codex_session();
            fresh.messages = vec![json!({ "id": "fresh" })];
            state.inner.sessions.lock().unwrap().insert("session-1".into(), fresh);
        }),
        ("reset to a new thread", |state| {
            let mut sessions = state.inner.sessions.lock().unwrap();
            let session = sessions.get_mut("session-1").unwrap();
            session.thread_id = Some("thread-2".into());
            session.messages = vec![json!({ "id": "fresh" })];
            session.remote_history = Default::default();
        }),
        ("account changed", |state| {
            let mut sessions = state.inner.sessions.lock().unwrap();
            let session = sessions.get_mut("session-1").unwrap();
            session.thread_id = None;
            session.messages = vec![json!({ "id": "fresh" })];
        }),
    ];
    for (name, interrupt) in cases {
        let (state, owner) = rollout_resume_target();
        let mut batches = 0;
        let (installed, _, _) = rollout_history::install_with(
            &state,
            Some(fs::File::open(&path)),
            &[],
            "session-1",
            "thread-1",
            &owner,
            &mut || {
                batches += 1;
                if batches == 1 {
                    interrupt(&state);
                }
            },
        );
        assert!(batches >= 1, "{name}");
        assert!(!installed, "{name}");
        let sessions = state.inner.sessions.lock().unwrap();
        match sessions.get("session-1") {
            None => assert_eq!(name, "stopped"),
            Some(session) => {
                assert_eq!(session.messages, vec![json!({ "id": "fresh" })], "{name}");
                assert_eq!(session.remote_history.len(), 0, "{name}");
            }
        }
    }
    // Without interruption the same read installs.
    let (state, owner) = rollout_resume_target();
    let (installed, _, _) =
        rollout_history::install_with(&state, Some(fs::File::open(&path)), &[], "session-1", "thread-1", &owner, &mut || {});
    assert!(installed);
    fs::remove_dir_all(dir).ok();
}

#[test]
#[cfg(not(feature = "desktop"))]
fn claude_history_event_of_a_resumed_session_stays_bounded() {
    let dir = rollout_scratch("event");
    let home = dir.join("codex-home");
    let day = home.join("sessions/2026/12/23");
    fs::create_dir_all(&day).unwrap();
    fs::create_dir_all(dir.join("data")).unwrap();
    fs::write(
        dir.join("data/settings.json"),
        json!({ "codexSharedHome": home.to_string_lossy() }).to_string(),
    )
    .unwrap();
    let rows = write_turn_rollout(&day.join("rollout-2026-12-23T00-00-00-thread-1.jsonl"), 1666);
    let (state, owner) = rollout_resume_target();
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    let mut host = crate::host_context::HeadlessHost::new(
        Some(dir.join("data")),
        Arc::new(move |topic, payload| {
            captured.lock().unwrap().push((topic.to_string(), payload.clone()));
        }),
    );
    host.manage(crate::event_hub::RuntimeEventHubState::default());
    host.manage(crate::commands::notification::AgentNotificationState::default());
    host.manage(state.clone());
    let app = HostContext::from_headless(Arc::new(host));

    // What resume_session_locked does after thread/resume.
    let page = rollout_history::resume(&state, &app, "session-1", "thread-1", &owner);
    emit(&app, "claude:history", "session-1", "items", page["items"].clone());

    // The reply's cursor and the desktop event are the base's newest page.
    assert_eq!(page["items"].as_array().unwrap().len(), MSG_BUFFER_CAP);
    assert_eq!(page["hasMore"], true);
    assert!(page["before"].as_u64().is_some());
    let captured = events.lock().unwrap();
    let (_, event) = captured.iter().rev().find(|(topic, _)| topic == "claude:history").unwrap();
    let items = event["items"].as_array().unwrap();
    assert!(!items.is_empty() && items.len() <= 120);
    assert!(crate::remote_core::serialized_response_size(event) <= 1024 * 1024);
    assert_eq!(items[0]["remotePage"]["total"], rows);
    assert_eq!(items.last().unwrap()["content"], "answer 1665");
    drop(captured);
    fs::remove_dir_all(dir).ok();
}

/// A rollout whose reading fails after `left` bytes, as a disk error in the
/// middle of the file would.
struct FailingRollout {
    file: fs::File,
    left: usize,
}

impl std::io::Read for FailingRollout {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.left == 0 {
            return Err(std::io::Error::other("injected read error"));
        }
        let n = buf.len().min(self.left);
        let n = std::io::Read::read(&mut self.file, &mut buf[..n])?;
        self.left -= n;
        Ok(n)
    }
}

#[test]
fn read_error_in_the_middle_of_a_rollout_installs_the_newest_page() {
    let dir = rollout_scratch("read-error");
    let path = dir.join("rollout-thread-1.jsonl");
    let mut out = std::io::BufWriter::new(fs::File::create(&path).unwrap());
    for i in 0..2000 {
        let line = rollout_line("event_msg", json!({ "type": "agent_message", "message": format!("row {i}") }));
        writeln!(out, "{line}").unwrap();
    }
    out.flush().unwrap();
    drop(out);
    // The page that the claude:history event shows, with more rows than stay
    // in memory.
    let page = codex_history_page_from_path(&path, "session-1", None).unwrap();
    let newest = page["items"].as_array().unwrap().clone();
    assert!(newest.len() > MSG_BUFFER_CAP);
    assert_eq!(newest.last().unwrap()["content"], "row 1999");

    let (state, owner) = rollout_resume_target();
    let half = fs::metadata(&path).unwrap().len() as usize / 2;
    let rollout = FailingRollout { file: fs::File::open(&path).unwrap(), left: half };
    let (installed, stats, error) =
        rollout_history::install_with(&state, Some(Ok(rollout)), &newest, "session-1", "thread-1", &owner, &mut || {});
    assert!(installed);
    assert_eq!(error.expect("read error").to_string(), "injected read error");
    assert!(stats.lines > 0 && stats.bytes as usize <= half);
    // What a resume installed before it read the whole rollout: the page, its
    // newest rows in memory and the older ones in the history index.
    let (on_disk, messages) = installed_rollout(&state);
    assert_eq!((on_disk, messages.len()), (newest.len() - MSG_BUFFER_CAP, MSG_BUFFER_CAP));
    assert_eq!(messages.last().unwrap()["content"], "row 1999");
    let (remote, rows) = rollout_rows_from_newest_to_first(&state);
    assert_eq!(remote["total"], newest.len());
    assert_eq!(rows, newest);
    fs::remove_dir_all(dir).ok();
}

fn rollout_history_file_bytes() -> u64 {
    // History keeps its rows in an unlinked temporary file.
    let tmp = env::temp_dir();
    let mut bytes = 0;
    for entry in fs::read_dir("/proc/self/fd").into_iter().flatten().flatten() {
        let Ok(target) = fs::read_link(entry.path()) else { continue };
        let target = target.to_string_lossy().into_owned();
        if target.starts_with(&*tmp.to_string_lossy()) && target.ends_with(" (deleted)") {
            bytes += fs::metadata(entry.path()).map(|m| m.len()).unwrap_or(0);
        }
    }
    bytes
}

fn rollout_rss_kib(field: &str) -> u64 {
    fs::read_to_string("/proc/self/status")
        .unwrap_or_default()
        .lines()
        .find_map(|line| line.strip_prefix(field)?.trim().strip_suffix(" kB")?.trim().parse().ok())
        .unwrap_or(0)
}

fn measure_rollout_resume(label: &str, path: &Path) -> u64 {
    // Linux resets the peak resident size on "5".
    let reset_peak = || {
        fs::write("/proc/self/clear_refs", "5").ok();
    };
    let file_bytes = fs::metadata(path).unwrap().len();

    // Before: the base built the index from one tail page.
    reset_peak();
    let rss = rollout_rss_kib("VmRSS:");
    let started = Instant::now();
    let (_, _, window) = crate::transcript_file::tail(path, None).unwrap();
    let base = codex_history_page_from_path(path, "session-1", None).unwrap();
    let items = base["items"].as_array().cloned().unwrap_or_default();
    let split = items.len().saturating_sub(MSG_BUFFER_CAP);
    let history = crate::remote_history::History::default();
    history.append(&items[..split]);
    let secs = started.elapsed().as_secs_f64();
    println!(
        "MEASURE {label} before rolloutBytes={file_bytes} secs={secs:.3} readerWindowBytes={window} pageItemBytes={} historyFileBytes={} total={} rssKiB={rss} peakRssKiB={}",
        serde_json::to_vec(&items).unwrap().len(),
        rollout_history_file_bytes(),
        history.len() + items.len() - split,
        rollout_rss_kib("VmHWM:"),
    );
    drop((history, items, base));

    // After: the whole rollout, forward, one line at a time.
    let (state, owner) = rollout_resume_target();
    reset_peak();
    let rss = rollout_rss_kib("VmRSS:");
    let started = Instant::now();
    let (installed, stats, error) =
        rollout_history::install_with(&state, Some(fs::File::open(path)), &[], "session-1", "thread-1", &owner, &mut || {});
    let secs = started.elapsed().as_secs_f64();
    assert!(installed && error.is_none());
    let peak_rss = rollout_rss_kib("VmHWM:");
    let total = state.remote_tail("session-1").unwrap()[0]["remotePage"]["total"].as_u64().unwrap();
    let (on_disk, messages) = installed_rollout(&state);
    println!(
        "MEASURE {label} after rolloutBytes={file_bytes} secs={secs:.3} readerPeakBytes={} (lineBuffer={} pendingRows={}) historyFileBytes={} total={total} historyRows={on_disk} messages={} messageBytes={} lines={} gaps={} rssKiB={rss} peakRssKiB={peak_rss}",
        stats.peak_line + stats.peak_pending,
        stats.peak_line,
        stats.peak_pending,
        rollout_history_file_bytes(),
        messages.len(),
        serde_json::to_vec(&messages).unwrap().len(),
        stats.lines,
        stats.gaps,
    );
    total
}

#[test]
#[ignore = "generates a 500MB temporary rollout and history file; run locally with --nocapture"]
fn resumed_rollout_measurements_500mb() {
    let dir = rollout_scratch("measure");
    let small = dir.join("rollout-10k.jsonl");
    let rows = write_turn_rollout(&small, 1666);
    assert_eq!(measure_rollout_resume("10k", &small), rows as u64);
    fs::remove_file(&small).ok();
    let large = dir.join("rollout-500mb.jsonl");
    let rows = crate::transcript_file::tests::large_fixture(&large, 500, true);
    assert_eq!(measure_rollout_resume("500MB", &large), rows as u64);
    fs::remove_dir_all(dir).ok();
}
