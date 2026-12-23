//! A resumed Codex thread offers its whole rollout through the session's
//! history index (`remote_history::History`), the index that clients page with
//! `claude:remote-history`.
//!
//! The rollout is read forward one line at a time and converted by the same
//! converter as history pages (`codex_history_items_continue`), which carries
//! its pairing and tool state from line to line. Rows leave memory for the
//! index's file in batches; the newest rows stay in memory as `messages`. A
//! line longer than `LINE_CAP` is skipped by streaming and becomes one gap row.
use super::{
    codex_history_items_continue, codex_history_page_from_path, codex_sessions_root,
    find_codex_session_log, log_codex, CodexAppServerState, MSG_BUFFER_CAP,
};
use crate::host_context::HostContext;
use crate::remote_history::History;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};

/// A rollout line longer than this, newline included, is never held whole: it
/// becomes one gap row.
pub(super) const LINE_CAP: usize = 16 * 1024 * 1024;
/// Bytes of rollout lines that the rows still in memory may come from. Rows
/// carry text copied from their lines, so this also bounds what they hold.
pub(super) const PENDING_BYTES: usize = 32 * 1024 * 1024;
/// Rollout bytes that the rows left in `messages` may come from: the window of
/// one history page (`transcript_file::tail`), as on a resume that read one page.
/// The newest row always stays.
const KEEP_BYTES: usize = 2 * 1024 * 1024;
/// Rows beyond the newest `MSG_BUFFER_CAP` that wait for one history write.
const BATCH_ROWS: usize = 256;
const READ_BYTES: usize = 64 * 1024;

/// Converter state carried from one rollout line to the next
/// (`codex_history_items_continue`).
#[derive(Default)]
pub(super) struct Converter {
    pub(super) items: Vec<Value>,
    pub(super) unmatched_messages: Vec<(usize, bool)>,
    pub(super) turn_id: String,
}

#[derive(Debug, Default, Clone, Copy)]
pub(super) struct Stats {
    pub(super) lines: u64,
    pub(super) bytes: u64,
    pub(super) rows: usize,
    pub(super) gaps: usize,
    /// Largest capacity of the line buffer.
    pub(super) peak_line: usize,
    /// Most rollout bytes that the rows in memory came from at one time.
    pub(super) peak_pending: usize,
}

/// After `thread/resume`: the newest page for the `claude:history` event and
/// the reply (unchanged), and the whole rollout in the session's history index.
pub(super) fn resume(
    state: &CodexAppServerState,
    app: &HostContext,
    session_id: &str,
    thread_id: &str,
    owner: &History,
) -> Value {
    let path = codex_sessions_root(app).and_then(|root| find_codex_session_log(&root, thread_id));
    let page = path
        .as_deref()
        .and_then(|path| codex_history_page_from_path(path, session_id, None))
        .unwrap_or_else(|| json!({ "items": [], "before": null, "hasMore": false }));
    let newest = page["items"].as_array().map(Vec::as_slice).unwrap_or_default();
    let rollout = path.as_deref().map(File::open);
    let (installed, stats, error) =
        install_with(state, rollout, newest, session_id, thread_id, owner, &mut || {});
    log_codex(
        app,
        session_id,
        format!(
            "resume_session history thread={thread_id} rows={} lines={} bytes={} gaps={} peakLine={} peakPending={} installed={installed}{}",
            stats.rows,
            stats.lines,
            stats.bytes,
            stats.gaps,
            stats.peak_line,
            stats.peak_pending,
            error.map(|error| format!(" error={error}")).unwrap_or_default()
        ),
    );
    page
}

/// Reads the whole rollout into a new history index and installs it, with the
/// newest rows as `messages`, only into the session that `owner` identifies
/// and only while that session is still bound to `thread_id`. The sessions
/// lock is taken only for that check and the swap, never while reading. When
/// reading fails, it installs `newest`, the page that `resume` read, instead.
pub(super) fn install_with(
    state: &CodexAppServerState,
    rollout: Option<io::Result<impl Read>>,
    newest: &[Value],
    session_id: &str,
    thread_id: &str,
    owner: &History,
    after_batch: &mut dyn FnMut(),
) -> (bool, Stats, Option<io::Error>) {
    let mut ingest = Ingest::default();
    let error = rollout
        .and_then(|rollout| rollout.and_then(|file| ingest.read(file, session_id, after_batch)).err());
    ingest.stats.rows = ingest.history.len() + ingest.converter.items.len();
    let stats = ingest.stats;
    let (history, messages) = if error.is_none() {
        ingest.flush(ingest.flushable(KEEP_BYTES));
        (ingest.history, ingest.converter.items)
    } else {
        // A read error drops the rows read before it and installs the newest
        // page alone, as a resume that read only that page did.
        let split = newest.len().saturating_sub(MSG_BUFFER_CAP);
        let history = History::default();
        history.append(&newest[..split]);
        (history, newest[split..].to_vec())
    };
    let mut sessions = state.inner.sessions.lock().expect("codex sessions lock");
    // A stop, reset, new start or account change during the read replaced the
    // session, its history index or its thread; that session keeps its own.
    let installed = match sessions.get_mut(session_id) {
        Some(session)
            if session.remote_history.same_session(owner)
                && session.thread_id.as_deref() == Some(thread_id) =>
        {
            session.remote_history = history;
            session.messages = messages;
            true
        }
        _ => false,
    };
    (installed, stats, error)
}

#[derive(Default)]
struct Ingest {
    history: History,
    converter: Converter,
    /// Rollout bytes attributed to each row in memory. A line's bytes go to the
    /// newest row; a line can only add to that row or older ones, so the rows
    /// kept from any index on never hold more than their attributed bytes.
    weights: Vec<usize>,
    pending: usize,
    stats: Stats,
}

impl Ingest {
    fn read(&mut self, rollout: impl Read, session_id: &str, after_batch: &mut dyn FnMut()) -> io::Result<()> {
        let mut reader = BufReader::with_capacity(READ_BYTES, rollout);
        let mut line = Vec::new();
        loop {
            let start = self.stats.bytes;
            let (len, whole) = read_line(&mut reader, &mut line)?;
            if len == 0 {
                return Ok(());
            }
            self.stats.lines += 1;
            self.stats.bytes += len;
            self.stats.peak_line = self.stats.peak_line.max(line.capacity());
            let held = if whole {
                let text = String::from_utf8_lossy(&line);
                codex_history_items_continue(&mut self.converter, session_id, &text, Some(start));
                line.len()
            } else {
                self.stats.gaps += 1;
                let id = format!("hist-gap-{start}-{}", self.stats.bytes);
                self.converter.items.push(json!({ "id": id, "sessionId": session_id,
                    "role": "system", "timestamp": 0,
                    "content": "[History gap: record exceeds history byte window]",
                    "historyGap": { "id": id, "sizeBytes": len } }));
                0
            };
            self.weights.resize(self.converter.items.len(), 0);
            if let Some(newest) = self.weights.last_mut() {
                *newest += held;
                self.pending += held;
            }
            self.stats.peak_pending = self.stats.peak_pending.max(self.pending);
            if (self.weights.len() >= MSG_BUFFER_CAP + BATCH_ROWS || self.pending > PENDING_BYTES)
                && self.flush(self.flushable(PENDING_BYTES / 2))
            {
                after_batch();
            }
        }
    }

    /// Rows to write now: all but the newest `MSG_BUFFER_CAP`, and more while
    /// the rows kept came from more than `budget` bytes (the newest stays).
    fn flushable(&self, budget: usize) -> usize {
        let len = self.weights.len();
        let mut keep = len.min(MSG_BUFFER_CAP);
        let mut kept: usize = self.weights[len - keep..].iter().sum();
        while keep > 1 && kept > budget {
            kept -= self.weights[len - keep];
            keep -= 1;
        }
        len - keep
    }

    fn flush(&mut self, count: usize) -> bool {
        if count == 0 {
            return false;
        }
        self.history.append(&self.converter.items[..count]);
        self.converter.items.drain(..count);
        self.pending -= self.weights.drain(..count).sum::<usize>();
        // A later line can no longer pair with a written row; it stays a row of
        // its own, as across the boundary of a history page.
        self.converter.unmatched_messages.retain_mut(|(index, _)| {
            let kept = *index >= count;
            if kept {
                *index -= count;
            }
            kept
        });
        true
    }
}

/// Reads one line, newline included, into `line`. A line longer than
/// `LINE_CAP` is consumed without keeping it. Returns the line's length and
/// whether `line` holds it.
fn read_line(reader: &mut impl BufRead, line: &mut Vec<u8>) -> io::Result<(u64, bool)> {
    line.clear();
    let mut len = 0u64;
    let mut whole = true;
    loop {
        let buf = match reader.fill_buf() {
            Ok(buf) => buf,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        if buf.is_empty() {
            break;
        }
        let (n, end) = match buf.iter().position(|b| *b == b'\n') {
            Some(i) => (i + 1, true),
            None => (buf.len(), false),
        };
        whole = whole && line.len() + n <= LINE_CAP;
        if whole {
            if line.len() + n > line.capacity() {
                // Grow by doubling, never past the cap.
                let target = (line.len() + n).max(line.capacity() * 2).min(LINE_CAP);
                line.reserve_exact(target - line.len());
            }
            line.extend_from_slice(&buf[..n]);
        } else {
            line.clear();
        }
        len += n as u64;
        reader.consume(n);
        if end {
            break;
        }
    }
    Ok((len, whole))
}
