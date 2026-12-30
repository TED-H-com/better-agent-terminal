use super::*;
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    fs,
    time::{Duration, Instant},
};
use window::{blocked, entry, last_window, Navigation};

#[test]
fn only_one_known_operation_is_accepted() {
    for name in [
        "status", "choose", "start", "open", "stop", "share", "unshare",
    ] {
        assert!(request(&json!({"op":name})).is_ok());
    }
    for body in [
        json!(null),
        json!(["open"]),
        json!({}),
        json!({"op":1}),
        json!({"op":"ensure"}),
        json!({"op":"stop","confirmed":true}),
        json!({"op":"choose","program":"other"}),
        json!({"op":"share","port":9876}),
        json!({"op":"unshare","confirmed":true}),
        json!({"op":"Share"}),
        json!({"op":"publish"}),
    ] {
        assert!(request(&body).is_err());
    }
}

#[test]
fn a_direct_launch_requires_the_platform_runtime_name() {
    let root = tempfile::tempdir().unwrap();
    let prefix = |name: &str, windows| launcher::program_prefix(&root.path().join(name), windows);
    for (name, args) in [
        ("batc", &["managed-runtime"][..]),
        ("batc-managed-runtime", &[][..]),
    ] {
        assert_eq!(prefix(name, false), Some(args));
        assert!(launcher::program_prefix(Path::new(name), false).is_none());
        assert!(prefix(name, true).is_none());
        for exe in [
            format!("{name}.exe"),
            format!("{}.EXE", name.to_ascii_uppercase()),
        ] {
            assert_eq!(prefix(&exe, true), Some(args));
            assert!(prefix(&exe, false).is_none());
        }
    }
    for name in [
        "BATC",
        "batc.cmd",
        "batc.exe.bat",
        "batc-other",
        "BATC-managed-runtime",
        "runtime.exe",
        "batc-managed-runtime.cmd",
        "batc-managed-runtime.BaT",
        "runtime.CMD",
    ] {
        assert!(prefix(name, true).is_none());
        assert!(prefix(name, false).is_none());
    }
}

#[test]
fn either_reserved_label_blocks_every_command() {
    for name in ["bac-dashboard-", "bac-dashboard-1", "bac-dashboard-retired"] {
        assert!(reserved(name));
        assert!(blocked(name, "main"));
        assert!(blocked("profile-2", name));
    }
    for name in ["main", "profile-2", "detached-3", "other-bac-dashboard-1"] {
        assert!(!blocked(name, name));
    }
}

#[test]
fn last_application_window_excludes_the_dying_label_and_all_dashboards() {
    let labels = ["main".to_string(), window::label(1), window::label(2)];
    assert!(last_window("main", labels.iter()));
    assert!(!last_window("bac-dashboard-1", labels.iter().skip(1)));
    assert!(!last_window("detached-1", labels.iter()));
    assert!(last_window("profile-1", labels.iter().skip(1)));
}

#[test]
fn sign_in_requires_an_exact_regular_file() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("browser-handoffs");
    fs::create_dir(&folder).unwrap();
    let name = format!("{}.html", "a1".repeat(16));
    let valid = folder.join(&name);
    fs::write(&valid, "").unwrap();
    assert_eq!(entry(root.path(), &valid), Url::from_file_path(&valid).ok());
    let outside = root.path().join(&name);
    for path in [
        outside.clone(),
        folder.join(name.to_uppercase()),
        folder.join("a.html"),
        folder.join(format!("{}.html", "g".repeat(32))),
        folder.join(format!("{}.htm", "d".repeat(32))),
    ] {
        fs::write(&path, "").unwrap();
        assert!(entry(root.path(), &path).is_none());
    }
    fs::remove_file(&valid).unwrap();
    fs::create_dir(&valid).unwrap();
    assert!(entry(root.path(), &valid).is_none());
    #[cfg(unix)]
    {
        fs::remove_dir(&valid).unwrap();
        std::os::unix::fs::symlink(outside, &valid).unwrap();
        assert!(entry(root.path(), &valid).is_none());
        fs::remove_file(&valid).unwrap();
        fs::rename(&folder, root.path().join("previous")).unwrap();
        std::os::unix::fs::symlink(root.path(), folder).unwrap();
        assert!(entry(root.path(), &valid).is_none());

        let real = root.path().join("real");
        let alias = root.path().join("alias");
        let real_root = real.join("central");
        let alias_root = alias.join("central");
        let relative = Path::new("browser-handoffs").join(&name);
        let other = root.path().join("other/central").join(&relative);
        let file = real_root.join(&relative);
        for path in [&file, &other] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "").unwrap();
        }
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        assert!(entry(&alias_root, &other).is_none());
        let linked_root = root.path().join("linked-root");
        std::os::unix::fs::symlink(&real_root, &linked_root).unwrap();
        assert!(entry(&linked_root, &file).is_none());
        let alias_file = alias_root.join(relative);
        assert_eq!(entry(&alias_root, &file), Url::from_file_path(&file).ok());
        assert_eq!(
            entry(&real_root, &alias_file),
            Url::from_file_path(&alias_file).ok()
        );
    }
}

#[test]
fn first_navigation_recognises_the_decoded_file_path_once() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("one ' % é");
    let file = Url::from_file_path(folder.join("entry.html")).unwrap();
    let alternate = Url::parse(
        &file
            .as_str()
            .replace("'", "%27")
            .replace("%C3%A9", "%c3%a9"),
    )
    .unwrap();
    assert_ne!(alternate, file);
    for allowed in [&file, &alternate] {
        let mut nav = Navigation::File(file.clone());
        for denied in [
            Url::from_file_path(folder.join("other.html")).unwrap(),
            Url::parse(&format!("{file}?x")).unwrap(),
            Url::parse(&format!("{file}#x")).unwrap(),
            Url::parse(&format!("file://otherhost{}", file.path())).unwrap(),
        ] {
            assert!(!nav.allow(&denied));
        }
        assert!(nav.allow(allowed));
        assert!(!nav.allow(&file));
        assert!(!nav.allow(&alternate));
    }
}

#[test]
fn navigation_allows_one_file_one_handoff_and_only_the_dashboard_afterwards() {
    let root = tempfile::tempdir().unwrap();
    let file = Url::from_file_path(root.path().join("entry.html")).unwrap();
    let origin = "http://127.0.0.1:31337";
    let action = format!("{origin}/api/v1/browser-handoff");
    let dashboard = format!("{origin}/dashboard/");
    let mut nav = Navigation::File(file.clone());
    let mut allow = |s: &str| nav.allow(&Url::parse(s).unwrap());
    assert!(!allow(&action));
    assert!(!allow(&dashboard));
    assert!(!allow(&format!("{file}#other")));
    assert!(allow(file.as_str()));
    assert!(!allow(file.as_str()));
    assert!(!allow(&dashboard));
    for prefix in [
        "https://127.0.0.1:31337",
        "http://localhost:31337",
        "http://127.0.0.2:31337",
        "http://[::1]:31337",
        "http://127.0.0.1",
        "http://127.0.0.1:0",
        "http://user@127.0.0.1:31337",
        "http://:pw@127.0.0.1:31337",
    ] {
        assert!(!allow(&format!("{prefix}/api/v1/browser-handoff")));
    }
    for suffix in ["#", "?", "/", "?query", "?workbench=1", "#hash"] {
        assert!(!allow(&format!("{action}{suffix}")));
    }
    assert!(allow(&action));
    for denied in [
        &action[..],
        file.as_str(),
        "http://127.0.0.1:31337/dashboard/other",
        "http://localhost:31337/dashboard/",
        "http://127.0.0.1:31338/dashboard/",
        "http://user@127.0.0.1:31337/dashboard/",
        "https://127.0.0.1:31337/dashboard/",
        "data:text/plain,hello",
    ] {
        assert!(!allow(denied));
        assert!(!allow(&format!("{denied}?workbench=1")));
    }
    for suffix in ["?workbench=1#/home", "?workbench=0", "?query", "?"] {
        assert!(allow(&format!("{dashboard}{suffix}")), "{suffix}");
    }
    assert!(allow(&dashboard));
    assert!(allow(&format!("{dashboard}#/home")));
    assert!(!allow(&action));
}

fn signed_in() -> Navigation {
    let root = tempfile::tempdir().unwrap();
    let file = Url::from_file_path(root.path().join("entry.html")).unwrap();
    let mut nav = Navigation::File(file.clone());
    assert!(nav.allow(&file));
    assert!(nav.allow(&Url::parse("http://127.0.0.1:31337/api/v1/browser-handoff").unwrap()));
    nav
}

#[test]
fn only_a_web_page_on_another_origin_leaves_the_dashboard() {
    let nav = signed_in();
    let long = format!("https://example.com/{}", "a".repeat(2048 - 20));
    assert_eq!(long.len(), 2048);
    let opened = |address: &str| nav.external(address).map(String::from);
    assert_eq!(
        opened("HTTPS://Example.COM/Path").as_deref(),
        Some("https://example.com/Path")
    );
    for address in [
        "https://github.com/o/r/pull/1",
        "http://example.com/a?b=c#d",
        "https://[2001:db8::1]:8443/x",
        "http://[::1]:31337/dashboard/",
        "https://example.com./",
        "http://127.0.0.1:8080/",
        "http://127.0.0.1/",
        "https://127.0.0.1:31337/",
        "http://localhost:31337/",
        &long,
    ] {
        assert_eq!(opened(address).as_deref(), Some(address));
    }
    let over = format!("{long}b");
    let grows = format!("https://example.com/{}", "é".repeat(1000));
    for address in [
        "http://127.0.0.1:31337/dashboard/",
        "http://127.0.0.1:31337/other",
        "http://127.0.0.1:31337/api/v1/browser-handoff",
        "HTTP://127.0.0.1:31337/",
        "http://127.0.0.1.:31337/",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,hello",
        "blob:http://127.0.0.1:31337/0b6f0f3c-0000-4000-8000-000000000000",
        "blob:https://example.com/0b6f0f3c-0000-4000-8000-000000000000",
        "mailto:someone@example.com",
        "ftp://example.com/file",
        "vscode://file/x",
        "about:blank",
        "https://user@example.com/",
        "https://:secret@example.com/",
        "https://user:secret@example.com/",
        "https://",
        "https://exa mple.com/",
        "not a url",
        "",
        &over,
        &grows,
    ] {
        assert!(nav.external(address).is_none(), "{address}");
    }
}

#[test]
fn nothing_leaves_the_window_before_sign_in_has_finished() {
    let root = tempfile::tempdir().unwrap();
    let file = Url::from_file_path(root.path().join("entry.html")).unwrap();
    let mut nav = Navigation::File(file.clone());
    let page = "https://example.com/";
    assert!(nav.external(page).is_none());
    assert!(nav.allow(&file));
    assert!(nav.external(page).is_none());
    assert!(nav.allow(&Url::parse("http://127.0.0.1:31337/api/v1/browser-handoff").unwrap()));
    assert!(nav.external(page).is_some());
    // A refused navigation leaves the signed-in state as it was.
    assert!(!nav.allow(&Url::parse(page).unwrap()));
    assert!(nav.external(page).is_some());
}

#[test]
fn a_plain_link_to_another_site_stays_refused_and_reaches_the_opener_once() {
    let nav = std::sync::Mutex::new(signed_in());
    let opened = RefCell::new(Vec::new());
    let follow = |address: &str| {
        let url = Url::parse(address).unwrap();
        window::follow(&nav, &url, |url| opened.borrow_mut().push(url))
    };
    let over = format!("https://example.com/{}", "a".repeat(2048));
    // The central's own Dashboard is a normal navigation.
    assert!(follow("http://127.0.0.1:31337/dashboard/"));
    assert!(follow("http://127.0.0.1:31337/dashboard/?view=work"));
    assert!(follow(
        "blob:http://127.0.0.1:31337/0b6f0f3c-0000-4000-8000-000000000000"
    ));
    for address in [
        "https://example.com/docs/setup",
        "HTTPS://Example.COM/agents#top",
        "http://127.0.0.1:8080/",
        "http://127.0.0.1:31337/other",
        "http://127.0.0.1:31337/api/v1/browser-handoff",
        "https://127.0.0.1:31337/dashboard/",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,hello",
        "blob:https://example.com/0b6f0f3c-0000-4000-8000-000000000000",
        "about:blank",
        "mailto:someone@example.com",
        "https://user:secret@example.com/",
        &over,
    ] {
        assert!(!follow(address), "{address}");
    }
    assert_eq!(
        opened.borrow().as_slice(),
        [
            "https://example.com/docs/setup",
            "https://example.com/agents#top",
            "http://127.0.0.1:8080/",
            "https://127.0.0.1:31337/dashboard/",
        ]
    );
    // The window is still at the Dashboard.
    assert!(follow("http://127.0.0.1:31337/dashboard/"));
    assert_eq!(opened.borrow().len(), 4);
}

#[test]
fn a_plain_link_before_sign_in_has_finished_opens_nothing() {
    let root = tempfile::tempdir().unwrap();
    let file = Url::from_file_path(root.path().join("entry.html")).unwrap();
    let handoff = Url::parse("http://127.0.0.1:31337/api/v1/browser-handoff").unwrap();
    let page = Url::parse("https://example.com/docs/setup").unwrap();
    let nav = std::sync::Mutex::new(Navigation::File(file.clone()));
    let opened = RefCell::new(Vec::new());
    let follow = |url: &Url| window::follow(&nav, url, |url| opened.borrow_mut().push(url));
    assert!(!follow(&page));
    assert!(
        follow(&file),
        "the refused link did not advance the sign-in"
    );
    assert!(!follow(&page));
    assert!(opened.borrow().is_empty());
    assert!(follow(&handoff));
    assert!(!follow(&page));
    assert_eq!(
        opened.borrow().as_slice(),
        ["https://example.com/docs/setup"]
    );
}

#[derive(Default)]
struct Views {
    server: RefCell<Option<RemoteConnectionInfo>>,
    pick: RefCell<Option<PathBuf>>,
    visible: Cell<bool>,
    fail: Cell<bool>,
    queued: Cell<bool>,
    labels: RefCell<Vec<String>>,
    focused: Cell<bool>,
    scope: Cell<Option<Scope>>,
}

impl Windows for Views {
    fn connection(&self) -> Option<RemoteConnectionInfo> {
        self.server.borrow().clone()
    }
    fn choose(&self) -> Result<Option<PathBuf>, ()> {
        Ok(self.pick.take())
    }
    fn open(&self) -> bool {
        self.visible.get()
    }
    fn focus(&self, scope: Option<Scope>) -> Result<(), ()> {
        self.scope.set(scope);
        self.focused.set(true);
        Ok(())
    }
    fn create(&self, label: &str, url: Url, scope: Option<Scope>) -> Result<(), ()> {
        self.scope.set(scope);
        assert_eq!(url.scheme(), "file");
        self.labels.borrow_mut().push(label.into());
        if self.fail.get() {
            return Err(());
        }
        self.visible.set(true);
        Ok(())
    }
    fn destroy_all(&self) -> Result<(), ()> {
        if self.fail.get() {
            return Err(());
        }
        if !self.queued.get() {
            self.visible.set(false);
        }
        Ok(())
    }
}

#[test]
fn concurrent_action_has_no_effect() {
    let view = Views::default();
    let app = Controller::default();
    let dir = tempfile::tempdir().unwrap();
    let _held = app.sequence.lock().unwrap();
    view.pick.replace(Some(dir.path().to_owned()));
    let reply = app.act(dir.path(), &view, Op::Choose);
    assert_eq!(reply.notice, Some(Notice::InProgress));
    assert!(view.pick.borrow().is_some());
    assert!(!dir.path().join("bac").exists());
}

#[test]
fn a_refused_pick_reports_the_current_window_state() {
    let dir = tempfile::tempdir().unwrap();
    let app = Controller::default();
    let view = Views::default();
    *app.last.lock().unwrap() = Reply {
        window: true,
        ..Reply::default()
    };
    // Closed while the picker was open; the name is never run.
    view.pick.replace(Some(dir.path().join("other")));
    let reply = app.act(dir.path(), &view, Op::Choose);
    assert_eq!(reply.notice, Some(Notice::PickInvalid));
    assert!(!reply.window);
    view.visible.set(true);
    view.pick.replace(Some(dir.path().join("other")));
    assert!(app.act(dir.path(), &view, Op::Choose).window);
}

/// A fixed test value with the server's token shape.
const TEST_TOKEN: &str = "0123456789abcdef0123456789abcdef";

fn server(bound_host: &str) -> RemoteConnectionInfo {
    RemoteConnectionInfo {
        port: 4100,
        token: TEST_TOKEN.into(),
        fingerprint: ["AB"; 32].join(":"),
        bound_host: bound_host.into(),
    }
}

fn shared_files(data: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(data.join("bac"))
        .map(|entries| {
            entries
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .filter(|name| name.starts_with("local-host"))
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

#[test]
fn every_reply_says_whether_the_sessions_are_shared() {
    let reply = serde_json::to_value(Reply::default()).unwrap();
    let mut keys: Vec<_> = reply.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(
        keys,
        ["central", "notice", "program", "runtime", "sharing", "version", "window"]
    );
    assert_eq!(reply["sharing"], "off");
}

#[test]
fn only_the_share_operation_writes_the_files_and_unshare_leaves_the_server() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let app = Controller::default();
    let view = Views::default();
    view.server.replace(Some(server("127.0.0.1")));
    for op in [Op::Status, Op::Start, Op::Open, Op::Stop, Op::Unshare] {
        assert_eq!(app.act(data, &view, op).sharing, Sharing::Off);
        assert!(shared_files(data).is_empty(), "nothing is written");
    }
    let reply = app.act(data, &view, Op::Share);
    assert_eq!(reply.sharing, Sharing::Shared);
    assert_eq!(reply.notice, None);
    assert_eq!(shared_files(data), ["local-host.json", "local-host.token"]);
    assert_eq!(app.act(data, &view, Op::Status).sharing, Sharing::Shared);
    view.server.replace(None);
    assert_eq!(
        app.act(data, &view, Op::Status).sharing,
        Sharing::ServerStopped
    );
    view.server.replace(Some(server("127.0.0.1")));
    let reply = app.act(data, &view, Op::Unshare);
    assert_eq!(reply.sharing, Sharing::Off);
    assert!(shared_files(data).is_empty());
    assert!(view.server.borrow().is_some(), "the server keeps running");
    assert_eq!(app.act(data, &view, Op::Unshare).sharing, Sharing::Off);
}

#[test]
fn a_server_away_from_the_loopback_address_is_not_shared() {
    let dir = tempfile::tempdir().unwrap();
    let app = Controller::default();
    let view = Views::default();
    view.server.replace(Some(server("100.101.102.103")));
    let reply = app.act(dir.path(), &view, Op::Share);
    assert_eq!(reply.sharing, Sharing::NotLoopback);
    assert!(!dir.path().join("bac").exists());
    // Without a running server nothing can be described.
    view.server.replace(None);
    assert_eq!(
        app.act(dir.path(), &view, Op::Share).sharing,
        Sharing::Failed
    );
    assert!(!dir.path().join("bac").exists());
}

#[test]
fn sharing_waits_for_another_action_like_every_operation() {
    let dir = tempfile::tempdir().unwrap();
    let app = Controller::default();
    let view = Views::default();
    view.server.replace(Some(server("127.0.0.1")));
    let held = app.sequence.lock().unwrap();
    let reply = app.act(dir.path(), &view, Op::Share);
    assert_eq!(reply.notice, Some(Notice::InProgress));
    assert!(!dir.path().join("bac").exists());
    drop(held);
    assert_eq!(
        app.act(dir.path(), &view, Op::Share).sharing,
        Sharing::Shared
    );
}

#[cfg(unix)]
mod process {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    const CANARY: &str = "sensitive-output-canary";
    // A stand-in for the Connector program, kept in the repository with its
    // executable bit; each rig reaches it through a link of the required name
    // and it finds its answers beside the link. The test process never runs a
    // file that it wrote: a child that another test thread starts meanwhile
    // inherits that file while it is still open for writing, and running it
    // then fails as "text file busy".
    const PROGRAM: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/bac/dashboard/testdata/connector-program.sh"
    );

    struct Rig {
        root: tempfile::TempDir,
        program: PathBuf,
        app: Controller,
        view: Views,
    }

    impl Rig {
        fn new() -> Self {
            Self::named("batc-managed-runtime")
        }
        fn named(name: &str) -> Self {
            let root = tempfile::tempdir().unwrap();
            let program = root.path().join(name);
            symlink(PROGRAM, &program).unwrap();
            let rig = Self {
                root,
                program,
                app: Controller::default(),
                view: Views::default(),
            };
            rig.describe(true);
            rig
        }
        fn write(&self, op: &str, code: u8, output: impl AsRef<[u8]>) {
            fs::write(
                self.root.path().join(format!("{op}.code")),
                code.to_string(),
            )
            .unwrap();
            fs::write(self.root.path().join(format!("{op}.out")), output).unwrap();
        }
        fn answer(&self, op: &str, code: u8, reply: Value) {
            self.write(op, code, format!("{reply}\n"));
        }
        fn describe(&self, current: bool) {
            self.answer(
                "describe",
                0,
                json!({"protocol":1,"runtime_version":"0.2.21",
                "features":if current { vec!["embedded_dashboard"] } else { vec![] },
                "data_dir":self.root.path().join("central")}),
            );
        }
        fn choose(&self) -> Reply {
            self.view.pick.replace(Some(self.program.clone()));
            self.act(Op::Choose)
        }
        fn act(&self, op: Op) -> Reply {
            let reply = self.app.act(self.root.path(), &self.view, op);
            let public = serde_json::to_string(&reply).unwrap();
            assert!(!format!("{reply:?}{public}").contains(CANARY));
            assert!(!public.contains("browser-handoffs") && !public.contains("31337"));
            assert_eq!(
                serde_json::from_str::<Value>(&public)
                    .unwrap()
                    .as_object()
                    .unwrap()
                    .len(),
                7
            );
            reply
        }
        fn calls(&self) -> String {
            fs::read_to_string(self.root.path().join("calls")).unwrap_or_default()
        }
        fn browser(&self) {
            let folder = self.root.path().join("central/browser-handoffs");
            fs::create_dir_all(&folder).unwrap();
            let path = folder.join(format!("{}.html", "b".repeat(32)));
            fs::write(&path, CANARY).unwrap();
            self.answer("browser", 0, json!({"protocol":1,"handoff_file":path}));
        }
        fn error(&self, op: &str, code: &str, state: Value) {
            self.answer(op,1,json!({"protocol":1,"error":code,"message":CANARY,"errno":null,"winerror":null,
                "location":{"phase":"unknown","storage":"none"},"lifecycle":state,"recorded_data_step":4,"supported_data_step":3}));
        }
    }
    fn lifecycle(state: &str) -> Value {
        json!({"state":state,"requested_at":(state!="running").then_some(10),"stopped_at":(state=="stopped").then_some(11)})
    }

    #[test]
    fn every_operation_uses_the_selected_programs_argument_order() {
        for name in ["batc-managed-runtime", "batc"] {
            let rig = Rig::named(name);
            rig.answer(
                "status",
                0,
                json!({"protocol":1,"lifecycle":lifecycle("running")}),
            );
            rig.error(
                "resume",
                "SERVICE_STILL_STOPPING",
                lifecycle("stop_pending"),
            );
            rig.browser();
            rig.answer(
                "stop",
                0,
                json!({"protocol":1,"stopped":true,"lifecycle":lifecycle("stopped")}),
            );
            assert_eq!(rig.choose().runtime, Runtime::Ready, "{name}");
            assert_eq!(rig.act(Op::Status).notice, None);
            assert_eq!(rig.act(Op::Start).notice, Some(Notice::StillStopping));
            assert!(rig.act(Op::Open).window);
            assert_eq!(rig.act(Op::Stop).central, Central::Stopped);
            assert_eq!(
                rig.calls(),
                "describe\ndescribe\nstatus\ndescribe\nresume\ndescribe\nbrowser\ndescribe\nstop\n"
            );
        }
    }

    #[test]
    fn batc_keeps_the_selected_link_across_updates() {
        let rig = Rig::named("batc");
        let first = rig.root.path().join("first");
        let next = rig.root.path().join("next");
        fs::rename(&rig.program, &first).unwrap();
        symlink(&first, &rig.program).unwrap();
        assert_eq!(rig.choose().program.as_ref(), Some(&rig.program));
        assert_eq!(
            choice::load(rig.root.path()).unwrap().as_ref(),
            Some(&rig.program)
        );
        symlink(PROGRAM, &next).unwrap();
        fs::remove_file(&first).unwrap();
        fs::remove_file(&rig.program).unwrap();
        symlink(&next, &rig.program).unwrap();
        rig.answer(
            "status",
            0,
            json!({"protocol":1,"lifecycle":lifecycle("stopped")}),
        );
        assert_eq!(rig.act(Op::Status).central, Central::Stopped);
        assert_eq!(rig.calls(), "describe\ndescribe\nstatus\n");
    }

    #[test]
    fn batc_without_the_subcommand_is_outdated_for_a_pick_or_saved_choice() {
        let rig = Rig::named("batc");
        rig.write("describe", 2, "");
        assert_eq!(rig.choose().notice, Some(Notice::PickOutdated));
        choice::save(rig.root.path(), rig.program.clone()).unwrap();
        assert_eq!(rig.act(Op::Status).runtime, Runtime::Outdated);
        assert_eq!(rig.calls(), "describe\ndescribe\n");
    }

    fn assert_refused_pick(candidate: &Rig, path: &Path, calls: &str, notice: &str) {
        let rig = Rig::new();
        rig.choose();
        rig.browser();
        let previous = rig.act(Op::Open);
        assert_eq!(previous.central, Central::Running);
        assert_eq!(previous.runtime, Runtime::Ready);
        let saved = rig.root.path().join("bac/dashboard.json");
        let bytes = fs::read(&saved).unwrap();
        rig.view.pick.replace(Some(path.to_owned()));
        let reply = rig.act(Op::Choose);
        assert_eq!(candidate.calls(), calls);
        assert_eq!(rig.calls(), "describe\ndescribe\nbrowser\n");
        assert_eq!(fs::read(&saved).unwrap(), bytes);
        let previous = serde_json::to_value(previous).unwrap();
        let mut expected = previous.clone();
        expected["notice"] = json!(notice);
        assert_eq!(serde_json::to_value(reply).unwrap(), expected);
        assert_eq!(serde_json::to_value(rig.act(Op::Choose)).unwrap(), previous);
        rig.answer(
            "status",
            0,
            json!({"protocol":1,"lifecycle":lifecycle("running")}),
        );
        assert_eq!(serde_json::to_value(rig.act(Op::Status)).unwrap(), previous);
        assert_eq!(
            rig.calls(),
            "describe\ndescribe\nbrowser\ndescribe\nstatus\n"
        );
    }

    #[test]
    fn a_pick_with_another_name_never_runs() {
        let candidate = Rig::new();
        let other = candidate.root.path().join("other");
        fs::rename(&candidate.program, &other).unwrap();
        assert_refused_pick(&candidate, &other, "", "pickInvalid");
    }

    #[test]
    fn a_malformed_description_keeps_the_running_choice() {
        let candidate = Rig::new();
        candidate.write("describe", 0, "garbage");
        assert_refused_pick(&candidate, &candidate.program, "describe\n", "pickInvalid");
    }

    #[test]
    fn an_old_runtime_keeps_the_running_choice() {
        let candidate = Rig::new();
        candidate.write("describe", 2, "");
        assert_refused_pick(&candidate, &candidate.program, "describe\n", "pickOutdated");
    }

    #[test]
    fn a_saved_program_with_another_name_never_runs() {
        let rig = Rig::new();
        let other = rig.root.path().join("other");
        fs::rename(&rig.program, &other).unwrap();
        choice::save(rig.root.path(), other).unwrap();
        let reply = rig.act(Op::Status);
        assert!(rig.calls().is_empty());
        assert_eq!(reply.runtime, Runtime::Invalid);
    }

    #[test]
    fn a_save_failure_never_pairs_running_with_failed() {
        let rig = Rig::new();
        rig.choose();
        rig.browser();
        assert_eq!(rig.act(Op::Open).central, Central::Running);
        let saved = rig.root.path().join("bac/dashboard.json");
        fs::remove_file(&saved).unwrap();
        symlink(&rig.program, &saved).unwrap();
        let failed = rig.choose();
        assert_eq!(failed.notice, Some(Notice::Failed));
        assert_eq!(failed.central, Central::Unknown);
    }

    #[test]
    fn removing_an_unreadable_choice_clears_the_stop_record_on_display() {
        let rig = Rig::new();
        rig.choose();
        rig.answer(
            "status",
            0,
            json!({"protocol":1,"lifecycle":lifecycle("stopped")}),
        );
        assert_eq!(rig.act(Op::Status).central, Central::Stopped);
        let saved = rig.root.path().join("bac/dashboard.json");
        fs::write(&saved, "{").unwrap();
        assert_eq!(rig.act(Op::Status).runtime, Runtime::Invalid);
        fs::remove_file(saved).unwrap();
        assert_eq!(
            serde_json::to_value(rig.act(Op::Status)).unwrap(),
            json!({
                "runtime":"unset","version":null,"program":null,"central":"unknown","window":false,"notice":null,
                "sharing":"off"
            })
        );
    }

    #[test]
    fn only_a_supported_native_pick_replaces_the_private_choice() {
        let rig = Rig::new();
        let root = rig.root.path();
        assert_eq!(rig.act(Op::Status).runtime, Runtime::Unset);
        assert_eq!(rig.act(Op::Choose).runtime, Runtime::Unset);
        assert!(rig.calls().is_empty() && !root.join("bac").exists());
        let mut unset = serde_json::to_value(Reply::default()).unwrap();
        rig.write("describe", 0, "garbage");
        unset["notice"] = json!("pickInvalid");
        assert_eq!(serde_json::to_value(rig.choose()).unwrap(), unset);
        rig.write("describe", 2, "");
        unset["notice"] = json!("pickOutdated");
        assert_eq!(serde_json::to_value(rig.choose()).unwrap(), unset);
        rig.describe(false);
        assert_eq!(serde_json::to_value(rig.choose()).unwrap(), unset);
        assert!(!root.join("bac").exists());
        rig.describe(true);
        assert_eq!(rig.choose().runtime, Runtime::Ready);
        let saved = root.join("bac/dashboard.json");
        let bytes = fs::read(&saved).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"program":rig.program})
        );
        assert_eq!(
            fs::metadata(&saved).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(rig.act(Op::Choose).runtime, Runtime::Ready);
        rig.view
            .pick
            .replace(Some(root.join("missing/batc-managed-runtime")));
        let invalid = rig.act(Op::Choose);
        assert_eq!(invalid.runtime, Runtime::Ready);
        assert_eq!(
            serde_json::to_value(invalid).unwrap()["notice"],
            "pickInvalid"
        );
        assert_eq!(fs::read(&saved).unwrap(), bytes);
        rig.describe(false);
        assert_eq!(rig.act(Op::Start).runtime, Runtime::Outdated);
        assert!(!rig.calls().contains("resume"));
        fs::remove_file(&saved).unwrap();
        symlink(&rig.program, &saved).unwrap();
        assert!(choice::load(root).is_err());
        assert!(choice::save(root, rig.program.clone()).is_err());
    }

    #[test]
    fn status_projects_the_hold_and_only_start_remembers_success() {
        let rig = Rig::new();
        rig.choose();
        for (state, central) in [
            ("stopped", Central::Stopped),
            ("stop_pending", Central::Stopping),
            ("running", Central::Unknown),
        ] {
            rig.answer(
                "status",
                0,
                json!({"protocol":1,"lifecycle":lifecycle(state)}),
            );
            assert_eq!(rig.act(Op::Status).central, central);
        }
        rig.answer("resume",0,json!({"protocol":1,"runtime_version":"0.2.21","endpoint":"http://127.0.0.1:31337",
            "token":CANARY,"actor":"test","server_id":"service","principal_id":"person","runtime_difference":"same",
            "bundled_runtime":{"version":"0.2.21","commit":null,"source":"this_process","build_source":"package","observed_at":1},
            "running_runtime":{"version":"0.2.21","commit":null,"source":"capabilities","build_source":"package","observed_at":1}}));
        assert_eq!(rig.act(Op::Start).central, Central::Running);
        assert_eq!(rig.act(Op::Status).central, Central::Running);
        assert_eq!(rig.calls(),"describe\ndescribe\nstatus\ndescribe\nstatus\ndescribe\nstatus\ndescribe\nresume\ndescribe\nstatus\n");
        assert!(!rig.root.path().join("central").exists());
        rig.write("status", 0, "{");
        assert_eq!(rig.act(Op::Status).central, Central::Unknown);
    }

    #[test]
    fn fleet_entry_opens_the_map_only_for_a_compatible_central() {
        let rig = Rig::new();
        rig.choose();
        rig.browser();
        assert!(rig.act(Op::Open).window);
        assert!(rig.view.scope.get().is_none());
        rig.view.visible.set(false);
        rig.answer(
            "describe",
            0,
            json!({
                "protocol":1, "runtime_version":"fixture",
                "features":["embedded_dashboard","pm_work_map_v1"],
                "data_dir":rig.root.path().join("central"),
            }),
        );
        rig.choose();
        assert!(rig.act(Op::Open).window);
        assert!(rig.view.scope.get() == Some(Scope::Fleet));
        assert!(Scope::Fleet.initial_route().contains("'#/work-map'"));
    }

    #[test]
    fn scoped_navigation_requires_feature_on_the_opening_launcher() {
        let rig = Rig::new();
        let scope = Scope::new(&"AB".repeat(32), "default", "work").unwrap();
        rig.choose();
        rig.browser();
        let blocked = rig.act(Op::WorkMap(scope));
        assert!(!blocked.window && blocked.notice == Some(Notice::Failed));
        assert!(!rig.calls().contains("browser"));
        assert!(rig.act(Op::Open).window);
        rig.answer(
            "describe",
            0,
            json!({
                "protocol":1, "runtime_version":"fixture",
                "features":["embedded_dashboard","pm_work_map_v1"],
                "data_dir":rig.root.path().join("central"),
            }),
        );
        rig.choose();
        assert_eq!(rig.act(Op::WorkMap(scope)).notice, Some(Notice::Failed));
        assert!(!rig.view.focused.get());
        rig.view.visible.set(false);
        let ready = rig.act(Op::WorkMap(scope));
        assert!(ready.window && ready.notice.is_none());
        assert!(rig.view.scope.get() == Some(scope));
        let opened = rig.calls();
        assert!(rig.act(Op::Open).window);
        assert!(rig.view.scope.get().is_none());
        assert!(rig.act(Op::WorkMap(scope)).window);
        assert!(rig.view.scope.get() == Some(scope));
        assert_eq!(rig.calls(), opened);
    }

    #[test]
    fn open_focus_and_stop_share_one_window_and_preserve_busy_work() {
        let rig = Rig::new();
        rig.choose();
        rig.browser();
        let opened = rig.act(Op::Open);
        assert!(opened.window && opened.central == Central::Running);
        assert!(rig.act(Op::Open).window && rig.view.focused.get());
        assert_eq!(rig.calls(), "describe\ndescribe\nbrowser\n");
        for (code, notice) in [
            ("SERVICE_BUSY", Notice::Busy),
            ("SERVICE_STOP_REFUSED", Notice::Refused),
        ] {
            rig.error("stop", code, lifecycle("running"));
            let refused = rig.act(Op::Stop);
            assert!(refused.window && refused.central == Central::Running);
            assert_eq!(refused.notice, Some(notice));
        }
        for (state, central) in [
            ("stop_pending", Central::Stopping),
            ("stopped", Central::Stopped),
        ] {
            rig.answer(
                "stop",
                0,
                json!({"protocol":1,"stopped":state=="stopped","lifecycle":lifecycle(state)}),
            );
            let stopped = rig.act(Op::Stop);
            assert!(!stopped.window && stopped.notice.is_none());
            assert_eq!(stopped.central, central);
            rig.view.fail.set(true);
            assert_eq!(rig.act(Op::Open).notice, Some(Notice::Failed));
            rig.view.fail.set(false);
            assert!(rig.act(Op::Open).window);
        }
        assert_eq!(rig.calls().matches("stop\n").count(), 4);
        assert_eq!(
            rig.view.labels.borrow().as_slice(),
            [
                "bac-dashboard-1",
                "bac-dashboard-2",
                "bac-dashboard-3",
                "bac-dashboard-4",
                "bac-dashboard-5"
            ]
        );
    }

    #[test]
    fn a_window_that_cannot_be_made_safe_leaves_nothing_open() {
        let rig = Rig::new();
        rig.choose();
        rig.browser();
        rig.view.fail.set(true);
        let failed = rig.act(Op::Open);
        assert_eq!(failed.notice, Some(Notice::Failed));
        assert!(!failed.window && !rig.view.visible.get() && !rig.view.focused.get());
        assert_eq!(failed.central, Central::Unknown);
        // The next Open asks the launcher for a new one-use sign-in file.
        rig.view.fail.set(false);
        rig.browser();
        let opened = rig.act(Op::Open);
        assert!(opened.window && opened.notice.is_none());
        assert_eq!(opened.central, Central::Running);
        assert_eq!(
            rig.calls(),
            "describe\ndescribe\nbrowser\ndescribe\nbrowser\n"
        );
        assert_eq!(
            rig.view.labels.borrow().as_slice(),
            ["bac-dashboard-1", "bac-dashboard-2"]
        );
    }

    #[test]
    fn explicit_start_and_recovery_are_distinct_from_open() {
        let rig = Rig::new();
        rig.choose();
        rig.error("browser", "SERVICE_STOPPED", lifecycle("stopped"));
        assert_eq!(rig.act(Op::Open).central, Central::Stopped);
        assert!(!rig.calls().contains("resume"));
        rig.error(
            "resume",
            "SERVICE_STILL_STOPPING",
            lifecycle("stop_pending"),
        );
        let pending = rig.act(Op::Start);
        assert_eq!(
            (pending.central, pending.notice),
            (Central::Stopping, Some(Notice::StillStopping))
        );
        for (code, notice) in [
            ("JOURNAL_NEWER_DATA_STEP", Some(Notice::NewerData)),
            ("SERVICE_LIFECYCLE_UNPROVEN", None),
            ("MANAGED_RUNTIME_UNAVAILABLE", None),
        ] {
            rig.error("browser", code, Value::Null);
            let reply = rig.act(Op::Open);
            assert_eq!((reply.central, reply.notice), (Central::Recovery, notice));
            rig.write("status", 1, "");
            assert_eq!(rig.act(Op::Status).central, Central::Recovery);
            rig.answer(
                "status",
                0,
                json!({"protocol":1,"lifecycle":lifecycle("running")}),
            );
            let ok = rig.act(Op::Status);
            assert_eq!((ok.central, ok.notice), (Central::Unknown, None));
        }
    }

    #[test]
    fn uncertain_output_is_always_a_failure() {
        let rig = Rig::new();
        rig.choose();
        let valid = json!({"protocol":1,"lifecycle":lifecycle("running")}).to_string();
        for (rc, bytes) in [
            (0, "{".into()),
            (1, "".into()),
            (1, valid.clone()),
            (0, valid.repeat(2)),
            (0, format!("{valid}{}", " ".repeat(16384))),
            (
                0,
                json!({"protocol":2,"lifecycle":lifecycle("running")}).to_string(),
            ),
            (
                1,
                json!({"protocol":1,"error":"UNKNOWN","message":CANARY}).to_string(),
            ),
        ] {
            rig.write("status", rc, bytes);
            assert_eq!(rig.act(Op::Status).notice, Some(Notice::Failed));
        }
        rig.answer(
            "stop",
            0,
            json!({"protocol":1,"stopped":true,"lifecycle":lifecycle("stop_pending")}),
        );
        assert_eq!(rig.act(Op::Stop).notice, Some(Notice::Failed));
        rig.answer("resume", 0, json!({"protocol":1,"token":CANARY}));
        assert_eq!(rig.act(Op::Start).notice, Some(Notice::Failed));
    }

    #[test]
    fn a_missing_timestamp_or_a_conflicting_status_is_uncertain() {
        let rig = Rig::new();
        rig.choose();
        for reply in [
            json!({"protocol":1,"lifecycle":{"state":"running"}}),
            json!({"protocol":1,"lifecycle":lifecycle("running"),"stopped":true}),
        ] {
            rig.answer("status", 0, reply);
            assert_eq!(rig.act(Op::Status).notice, Some(Notice::Failed));
        }
    }

    #[test]
    fn another_window_still_sees_the_local_choice_during_an_action() {
        let rig = Rig::new();
        rig.choose();
        rig.browser();
        rig.act(Op::Open);
        let before = rig.calls();
        let _held = rig.app.sequence.lock().unwrap();
        let reply = rig.act(Op::Stop);
        assert_eq!(reply.notice, Some(Notice::InProgress));
        assert_eq!(reply.program.as_ref(), Some(&rig.program));
        assert!(reply.window && reply.central == Central::Running);
        assert_eq!(before, rig.calls());
    }

    #[test]
    fn a_refusal_that_contradicts_the_stop_record_is_uncertain() {
        let rig = Rig::new();
        rig.choose();
        rig.error("stop", "SERVICE_BUSY", lifecycle("stopped"));
        assert_eq!(rig.act(Op::Stop).notice, Some(Notice::Failed));
        rig.error("resume", "SERVICE_STILL_STOPPING", lifecycle("stopped"));
        let reply = rig.act(Op::Start);
        assert_eq!(reply.central, Central::Stopped);
        assert_eq!(reply.notice, Some(Notice::StillStopping));
    }

    #[test]
    fn accepted_stop_does_not_offer_a_window_queued_for_destruction() {
        let rig = Rig::new();
        rig.choose();
        rig.browser();
        rig.act(Op::Open);
        rig.answer(
            "stop",
            0,
            json!({"protocol":1,"stopped":true,"lifecycle":lifecycle("stopped")}),
        );
        rig.view.queued.set(true);
        let reply = rig.act(Op::Stop);
        assert!(!reply.window && reply.central == Central::Stopped);
        assert_eq!(reply.notice, None);
        assert_eq!(rig.calls().matches("stop\n").count(), 1);
    }

    #[test]
    fn a_failed_window_destruction_never_repeats_a_service_stop() {
        let rig = Rig::new();
        rig.choose();
        rig.browser();
        rig.act(Op::Open);
        rig.answer(
            "stop",
            0,
            json!({"protocol":1,"stopped":true,"lifecycle":lifecycle("stopped")}),
        );
        rig.view.fail.set(true);
        let reply = rig.act(Op::Stop);
        assert_eq!(reply.notice, Some(Notice::Failed));
        assert!(reply.window && reply.central == Central::Stopped);
        assert_eq!(rig.calls().matches("stop\n").count(), 1);
    }

    #[test]
    fn deadline_includes_waiting_for_the_launcher_to_exit() {
        let rig = Rig::new();
        fs::write(rig.root.path().join("delay"), "").unwrap();
        let start = Instant::now();
        assert!(CommandName::Describe
            .run_for(&rig.program, None, Duration::from_millis(160))
            .is_err());
        assert!(start.elapsed() < Duration::from_secs(3));
    }
}

#[test]
fn a_new_window_request_hands_an_accepted_address_to_the_opener_once() {
    let nav = std::sync::Mutex::new(signed_in());
    let opened = RefCell::new(Vec::new());
    for address in [
        "https://example.com/pull/1",
        "http://127.0.0.1:31337/dashboard/",
        "file:///etc/passwd",
        "javascript:alert(1)",
    ] {
        window::leave(&nav, address, |url| opened.borrow_mut().push(url));
    }
    assert_eq!(opened.borrow().as_slice(), ["https://example.com/pull/1"]);
}

const BLOB: &str = "blob:http://127.0.0.1:31337/0b6f0f3c-0000-4000-8000-000000000000";

#[test]
fn only_the_signed_in_dashboard_downloads_from_its_own_origin() {
    let root = tempfile::tempdir().unwrap();
    let file = Url::from_file_path(root.path().join("entry.html")).unwrap();
    let handoff = Url::parse("http://127.0.0.1:31337/api/v1/browser-handoff").unwrap();
    let accepted = [
        BLOB,
        "BLOB:http://127.0.0.1:31337/0b6f0f3c-0000-4000-8000-000000000000",
        "http://127.0.0.1:31337/api/v1/reports/1",
        "http://127.0.0.1:31337/dashboard/export.json?x=1",
    ];
    let mut nav = Navigation::File(file.clone());
    for address in accepted {
        assert!(!nav.download(address), "before sign-in: {address}");
    }
    assert!(nav.allow(&file));
    for address in accepted {
        assert!(!nav.download(address), "during sign-in: {address}");
    }
    assert!(nav.allow(&handoff));
    for address in accepted {
        assert!(nav.download(address), "{address}");
    }
    for address in [
        "blob:http://127.0.0.1:31338/0b6f0f3c-0000-4000-8000-000000000000",
        "blob:https://127.0.0.1:31337/0b6f0f3c-0000-4000-8000-000000000000",
        "blob:http://localhost:31337/0b6f0f3c-0000-4000-8000-000000000000",
        "blob:https://example.com/0b6f0f3c-0000-4000-8000-000000000000",
        "blob:http://user@127.0.0.1:31337/0b6f0f3c-0000-4000-8000-000000000000",
        "blob:null/0b6f0f3c-0000-4000-8000-000000000000",
        "blob:file:///tmp/x",
        "https://127.0.0.1:31337/api/v1/reports/1",
        "http://127.0.0.1:31338/api/v1/reports/1",
        "http://127.0.0.2:31337/api/v1/reports/1",
        "http://[::1]:31337/api/v1/reports/1",
        "http://user:pw@127.0.0.1:31337/api/v1/reports/1",
        "https://example.com/file.json",
        "data:application/json,{}",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "not a url",
        "",
    ] {
        assert!(!nav.download(address), "{address}");
    }
}

#[test]
fn a_suggested_name_becomes_one_safe_file_name() {
    use download::safe_name;
    for (suggested, name) in [
        ("report.json", "report.json"),
        ("report-1-zh-TW.md", "report-1-zh-TW.md"),
        ("../../etc/passwd", "passwd"),
        ("..\\..\\Windows\\win.ini", "win.ini"),
        ("dir/", "download"),
        ("..", "download"),
        ("...", "download"),
        ("", "download"),
        (" \t", "download"),
        (".bashrc", "bashrc"),
        ("...hidden.json", "hidden.json"),
        ("a\u{0}b\nc\u{7f}d\u{1b}.json", "abcd.json"),
        ("a:b*c?d\"e<f>g|h.txt", "a_b_c_d_e_f_g_h.txt"),
        ("name. ", "name"),
        ("報告 2026.json", "報告 2026.json"),
    ] {
        assert_eq!(safe_name(suggested), name, "{suggested:?}");
    }
    let long = format!("{}.json", "x".repeat(500));
    let name = safe_name(&long);
    assert_eq!(name.chars().count(), 200);
    assert_eq!(name, format!("{}.json", "x".repeat(195)));
    // The limit counts bytes of UTF-8: two-byte letters fit a hundred times.
    let wide = "é".repeat(500);
    assert_eq!(safe_name(&wide), "é".repeat(100));
}

#[test]
fn a_long_name_fits_in_two_hundred_bytes_and_keeps_its_extension() {
    use download::safe_name;
    let chinese = format!("{}.json", "報".repeat(300));
    let name = safe_name(&chinese);
    assert!(name.len() <= 200, "{} bytes", name.len());
    assert!(name.ends_with(".json"));
    let stem = name.strip_suffix(".json").unwrap();
    assert!(!stem.is_empty() && stem.chars().all(|c| c == '報'));
    assert_eq!(stem.chars().count(), (200 - ".json".len()) / 3);
    let mixed = format!("a{}.md", "é".repeat(300));
    let name = safe_name(&mixed);
    assert!(name.len() <= 200 && name.ends_with(".md") && name.starts_with('a'));
}

#[test]
fn a_windows_device_name_gets_a_leading_underscore() {
    use download::safe_name;
    for (suggested, name) in [
        ("CON", "_CON"),
        ("con.txt", "_con.txt"),
        ("Prn.json", "_Prn.json"),
        ("aux", "_aux"),
        ("NUL.tar.gz", "_NUL.tar.gz"),
        ("COM1", "_COM1"),
        ("com9.log", "_com9.log"),
        ("LPT1.txt", "_LPT1.txt"),
        ("lPt9", "_lPt9"),
        ("dir/CON.txt", "_CON.txt"),
        ("CONSOLE.txt", "CONSOLE.txt"),
        ("COM10.txt", "COM10.txt"),
        ("COM0", "COM0"),
        ("LPT", "LPT"),
        ("report-con.txt", "report-con.txt"),
    ] {
        assert_eq!(safe_name(suggested), name, "{suggested:?}");
    }
}

const OTHER_BLOB: &str = "blob:http://127.0.0.1:31337/0b6f0f3c-0000-4000-8000-000000000001";

struct Staged {
    root: tempfile::TempDir,
    downloads: download::Downloads,
    nav: std::sync::Mutex<Navigation>,
}

impl Staged {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let staging = root.path().join("data/bac/dashboard-downloads");
        Self {
            downloads: download::Downloads::new(Some(staging)),
            root,
            nav: std::sync::Mutex::new(signed_in()),
        }
    }
    fn staging(&self) -> PathBuf {
        self.root.path().join("data/bac/dashboard-downloads")
    }
    fn folder(&self) -> PathBuf {
        self.root.path().join("Downloads")
    }
    fn request(&self, address: &str, name: &str) -> download::Request {
        self.downloads.request(
            &self.nav,
            address,
            Some(std::ffi::OsStr::new(name)),
            Some(self.folder()),
        )
    }
    fn save(&self, address: &str, name: &str) -> PathBuf {
        match self.request(address, name) {
            download::Request::Save(path) => path,
            _ => panic!("not accepted: {address}"),
        }
    }
    fn stages(&self) -> Vec<PathBuf> {
        fs::read_dir(self.staging())
            .map(|entries| entries.map(|e| e.unwrap().path()).collect())
            .unwrap_or_default()
    }
}

// Every entry of a folder with its bytes, to compare a folder before and after.
fn listing(dir: &Path) -> Vec<(String, Vec<u8>)> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .map(|e| {
                    let path = e.unwrap().path();
                    let name = path.file_name().unwrap().to_string_lossy().into_owned();
                    (name, fs::read(&path).unwrap_or_default())
                })
                .collect()
        })
        .unwrap_or_default();
    entries.sort();
    entries
}

#[test]
fn a_download_is_written_into_a_new_directory_of_its_own() {
    let rig = Staged::new();
    assert!(rig.stages().is_empty());
    let first = rig.save(BLOB, "report.json");
    let stage = first.parent().unwrap().to_path_buf();
    assert_eq!(first.file_name().unwrap(), "report.json");
    assert_eq!(
        rig.stages(),
        std::slice::from_ref(&stage),
        "one directory that did not exist"
    );
    assert!(stage.is_dir() && fs::read_dir(&stage).unwrap().next().is_none());
    assert!(!rig.folder().exists(), "the Downloads folder is untouched");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&stage).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
    }
    let second = rig.save(OTHER_BLOB, "report.json");
    assert_ne!(second.parent().unwrap(), stage);
    assert_eq!(rig.stages().len(), 2);
}

#[test]
fn a_finished_download_moves_into_downloads_and_its_directory_goes() {
    let rig = Staged::new();
    let staged = rig.save(BLOB, "report.json");
    fs::write(&staged, "{}").unwrap();
    let saved = rig.folder().join("report.json");
    assert_eq!(
        rig.downloads.finish(BLOB, true),
        Some(download::Done::Saved(saved.clone()))
    );
    assert_eq!(fs::read_to_string(&saved).unwrap(), "{}");
    assert!(rig.stages().is_empty(), "the staging directory is removed");
    assert_eq!(rig.downloads.finish(BLOB, true), None, "reported once");
    let again = rig.save(BLOB, "report.json");
    fs::write(&again, "[]").unwrap();
    assert_eq!(
        rig.downloads.finish(BLOB, true),
        Some(download::Done::Saved(rig.folder().join("report (1).json")))
    );
    assert_eq!(fs::read_to_string(&saved).unwrap(), "{}");
}

#[test]
fn a_file_that_appears_under_the_name_meanwhile_is_never_touched() {
    let rig = Staged::new();
    let staged = rig.save(BLOB, "report.json");
    fs::create_dir_all(rig.folder()).unwrap();
    let foreign = rig.folder().join("report.json");
    fs::write(&foreign, b"another program\x00\xff").unwrap();
    fs::write(&staged, "{}").unwrap();
    let landed = rig.folder().join("report (1).json");
    assert_eq!(
        rig.downloads.finish(BLOB, true),
        Some(download::Done::Saved(landed.clone()))
    );
    assert_eq!(fs::read(&foreign).unwrap(), b"another program\x00\xff");
    assert_eq!(fs::read_to_string(&landed).unwrap(), "{}");
    assert!(rig.stages().is_empty());
}

#[test]
fn a_failed_download_leaves_the_downloads_folder_as_it_was() {
    let rig = Staged::new();
    fs::create_dir_all(rig.folder()).unwrap();
    fs::write(rig.folder().join("report.json"), "foreign").unwrap();
    let before = listing(&rig.folder());
    let staged = rig.save(BLOB, "report.json");
    fs::write(&staged, "partial").unwrap();
    assert_eq!(
        rig.downloads.finish(BLOB, false),
        Some(download::Done::Failed("report.json".into()))
    );
    assert_eq!(listing(&rig.folder()), before);
    assert!(rig.stages().is_empty());
    // Success without a written file is a failure as well.
    rig.save(BLOB, "report.json");
    assert_eq!(
        rig.downloads.finish(BLOB, true),
        Some(download::Done::Failed("report.json".into()))
    );
    assert_eq!(listing(&rig.folder()), before);
    assert!(rig.stages().is_empty());
    // Without a Downloads folder nothing is created there either.
    let empty = Staged::new();
    empty.save(BLOB, "report.json");
    assert!(empty.downloads.finish(BLOB, false).unwrap().failed());
    assert!(!empty.folder().exists() && empty.stages().is_empty());
}

#[test]
fn without_links_the_download_is_copied_beside_foreign_files() {
    let rig = Staged::new();
    fs::create_dir_all(rig.folder()).unwrap();
    fs::write(rig.folder().join("report.json"), "foreign").unwrap();
    let staged = rig.save(BLOB, "report.json");
    fs::write(&staged, "ours").unwrap();
    let tried = RefCell::new(Vec::new());
    let done = rig.downloads.finish_with(BLOB, true, |_, candidate| {
        tried.borrow_mut().push(candidate.to_path_buf());
        Err(std::io::ErrorKind::Unsupported.into())
    });
    let landed = rig.folder().join("report (1).json");
    assert_eq!(done, Some(download::Done::Saved(landed.clone())));
    assert_eq!(
        tried.into_inner(),
        [rig.folder().join("report.json"), landed.clone()]
    );
    assert_eq!(fs::read_to_string(&landed).unwrap(), "ours");
    assert_eq!(
        fs::read_to_string(rig.folder().join("report.json")).unwrap(),
        "foreign"
    );
    assert!(rig.stages().is_empty());
}

#[test]
fn a_downloads_folder_taken_by_a_file_fails_and_keeps_the_file() {
    let rig = Staged::new();
    fs::write(rig.folder(), "a file where the folder belongs").unwrap();
    let staged = rig.save(BLOB, "report.json");
    fs::write(&staged, "{}").unwrap();
    assert_eq!(
        rig.downloads.finish(BLOB, true),
        Some(download::Done::Failed("report.json".into()))
    );
    assert_eq!(
        fs::read_to_string(rig.folder()).unwrap(),
        "a file where the folder belongs"
    );
    assert!(rig.stages().is_empty());
}

#[test]
fn a_copy_that_fails_leaves_nothing_in_downloads_or_staging() {
    let rig = Staged::new();
    fs::create_dir_all(rig.folder()).unwrap();
    let staged = rig.save(BLOB, "report.json");
    fs::write(&staged, "ours").unwrap();
    let tried = RefCell::new(Vec::new());
    // No second name can be made, and the staged file turns into a directory
    // of the same name, so the copy into the new file fails part-way.
    let done = rig.downloads.finish_with(BLOB, true, |from, candidate| {
        tried.borrow_mut().push(candidate.to_path_buf());
        fs::remove_file(from)?;
        fs::create_dir(from)?;
        Err(std::io::ErrorKind::Unsupported.into())
    });
    assert_eq!(done, Some(download::Done::Failed("report.json".into())));
    assert_eq!(tried.into_inner(), [rig.folder().join("report.json")]);
    assert!(
        listing(&rig.folder()).is_empty(),
        "nothing is left in Downloads"
    );
    assert!(rig.stages().is_empty(), "the staging directory is empty");
}

#[test]
fn closing_the_window_removes_the_pending_staging_directories() {
    let rig = Staged::new();
    let first = rig.save(BLOB, "report.json");
    fs::write(&first, "partial").unwrap();
    rig.save(OTHER_BLOB, "notes.md");
    assert_eq!(rig.stages().len(), 2);
    let Staged {
        root, downloads, ..
    } = rig;
    drop(downloads);
    let staging = root.path().join("data/bac/dashboard-downloads");
    assert_eq!(fs::read_dir(&staging).unwrap().count(), 0);
}

#[test]
fn downloads_are_refused_before_sign_in_from_other_origins_and_without_a_place() {
    use download::{Downloads, Request};
    let rig = Staged::new();
    let file = Url::from_file_path(rig.root.path().join("entry.html")).unwrap();
    let before = std::sync::Mutex::new(Navigation::File(file));
    let name = Some(std::ffi::OsStr::new("report.json"));
    let folder = Some(rig.folder());
    assert!(matches!(
        rig.downloads.request(&before, BLOB, name, folder.clone()),
        Request::Refused
    ));
    assert!(matches!(
        rig.request("https://example.com/x", "report.json"),
        Request::Refused
    ));
    assert!(
        rig.stages().is_empty(),
        "a refused download creates nothing"
    );
    assert!(matches!(
        rig.downloads.request(&rig.nav, BLOB, name, None),
        Request::NoFolder(name) if name == "report.json"
    ));
    let nowhere = Downloads::new(None);
    assert!(matches!(
        nowhere.request(&rig.nav, BLOB, name, folder.clone()),
        Request::Failed(name) if name == "report.json"
    ));
    let blocked = rig.root.path().join("blocked");
    fs::write(&blocked, "").unwrap();
    let unplaceable = Downloads::new(Some(blocked.join("staging")));
    assert!(matches!(
        unplaceable.request(&rig.nav, BLOB, name, folder),
        Request::Failed(_)
    ));
    assert!(rig.stages().is_empty() && !rig.folder().exists());
    assert_eq!(
        rig.downloads.finish("http://127.0.0.1:31337/other", false),
        None
    );
}

#[test]
fn the_downloads_go_to_the_platforms_folder_or_else_to_downloads_at_home() {
    use download::folder;
    let platform = PathBuf::from("/data/Téléchargements");
    let home = PathBuf::from("/home/person");
    // The platform names a folder: it is used as it is.
    assert_eq!(
        folder(Some(platform.clone()), Some(home.clone())),
        Some(platform.clone())
    );
    assert_eq!(folder(Some(platform.clone()), None), Some(platform));
    // It names none, as on Linux without `XDG_DOWNLOAD_DIR` in `user-dirs.dirs`.
    assert_eq!(
        folder(None, Some(home.clone())),
        Some(home.join("Downloads"))
    );
    // No home directory either.
    assert_eq!(folder(None, None), None);
}

#[test]
fn a_download_without_a_platform_folder_is_saved_in_a_new_downloads_folder_at_home() {
    let rig = Staged::new();
    let home = rig.root.path().join("home");
    fs::create_dir(&home).unwrap();
    let staged = match rig.downloads.request(
        &rig.nav,
        BLOB,
        Some(std::ffi::OsStr::new("report.json")),
        download::folder(None, Some(home.clone())),
    ) {
        download::Request::Save(path) => path,
        _ => panic!("not accepted"),
    };
    assert!(!home.join("Downloads").exists());
    fs::write(&staged, "report").unwrap();
    let saved = home.join("Downloads").join("report.json");
    assert_eq!(
        rig.downloads.finish(BLOB, true),
        Some(download::Done::Saved(saved.clone()))
    );
    assert_eq!(fs::read(saved).unwrap(), b"report");
    assert!(rig.stages().is_empty());
}

#[test]
fn without_a_downloads_folder_the_notice_says_so_and_nothing_is_staged() {
    use download::{folder, Done, Request};
    let rig = Staged::new();
    assert!(matches!(
        rig.downloads.request(
            &rig.nav,
            BLOB,
            Some(std::ffi::OsStr::new("report.json")),
            folder(None, None)
        ),
        Request::NoFolder(name) if name == "report.json"
    ));
    assert!(rig.stages().is_empty());
    let missing = Done::NoFolder("report.json".into());
    let english = missing.notice(Some("en"));
    assert_eq!(
        english,
        "No Downloads folder could be found, so “report.json” was not saved."
    );
    assert_eq!(missing.notice(None), english);
    assert_eq!(missing.notice(Some("ja")), english);
    assert_eq!(
        missing.notice(Some("zh-TW")),
        "找不到「下載」資料夾，因此沒有儲存「report.json」。"
    );
    assert!(missing.failed());
}

#[test]
fn a_repeated_name_counts_up_within_two_hundred_bytes() {
    let rig = Staged::new();
    fs::create_dir_all(rig.folder()).unwrap();
    fs::write(rig.folder().join("notes"), "").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(
        rig.root.path().join("absent"),
        rig.folder().join("link.txt"),
    )
    .unwrap();
    let long = format!("{}.json", "x".repeat(195));
    fs::write(rig.folder().join(&long), "").unwrap();
    let mut expected = vec![
        ("notes", "notes (1)".to_owned()),
        (long.as_str(), format!("{} (1).json", "x".repeat(191))),
    ];
    #[cfg(unix)]
    expected.push(("link.txt", "link (1).txt".to_owned()));
    for (name, landed) in expected {
        let staged = rig.save(BLOB, name);
        fs::write(&staged, "new").unwrap();
        assert_eq!(
            rig.downloads.finish(BLOB, true),
            Some(download::Done::Saved(rig.folder().join(&landed))),
            "{name}"
        );
        assert!(landed.len() <= 200);
    }
}

#[test]
fn the_download_notice_names_the_file_in_the_apps_language() {
    use download::Done;
    let path = Path::new("Downloads").join("report (1).json");
    let saved = Done::Saved(path.clone());
    let failed = Done::Failed("report.json".into());
    let english = saved.notice(Some("en"));
    assert!(english.contains("“report (1).json”") && english.contains(&path.display().to_string()));
    assert_eq!(saved.notice(None), english);
    assert_eq!(saved.notice(Some("ja")), english);
    let chinese = saved.notice(Some("zh-TW"));
    assert!(chinese.contains("「report (1).json」") && chinese.contains("下載"));
    assert!(failed.notice(Some("en")).contains("failed"));
    assert!(failed.notice(Some("zh-TW")).contains("下載失敗"));
    assert!(failed.failed() && !saved.failed());
}

#[test]
fn a_download_from_an_object_url_passes_navigation_only_after_sign_in() {
    let root = tempfile::tempdir().unwrap();
    let file = Url::from_file_path(root.path().join("entry.html")).unwrap();
    let blob = Url::parse(BLOB).unwrap();
    let mut nav = Navigation::File(file.clone());
    assert!(!nav.allow(&blob));
    assert!(nav.allow(&file));
    assert!(!nav.allow(&blob));
    assert!(nav.allow(&Url::parse("http://127.0.0.1:31337/api/v1/browser-handoff").unwrap()));
    assert!(nav.allow(&blob));
    for other in [
        "blob:http://127.0.0.1:31338/0b6f0f3c-0000-4000-8000-000000000000",
        "blob:https://example.com/0b6f0f3c-0000-4000-8000-000000000000",
        "blob:null/0b6f0f3c-0000-4000-8000-000000000000",
        "http://127.0.0.1:31337/api/v1/reports/1",
    ] {
        assert!(!nav.allow(&Url::parse(other).unwrap()), "{other}");
    }
    // The window stays confined to the Dashboard afterwards.
    assert!(nav.allow(&Url::parse("http://127.0.0.1:31337/dashboard/").unwrap()));
    assert!(!nav.allow(&Url::parse("http://127.0.0.1:31337/other").unwrap()));
    assert!(nav.download(BLOB));
}

#[cfg(unix)]
fn set_mode(path: &std::path::Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

#[cfg(unix)]
fn mode_of(path: &std::path::Path) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
}

#[cfg(unix)]
#[test]
fn the_accounts_own_folder_that_others_can_write_to_is_made_private_for_the_choice() {
    for loose in [0o775, 0o777] {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("bac");
        fs::create_dir(&folder).unwrap();
        // Reading with nothing saved yet.
        set_mode(&folder, loose);
        assert_eq!(choice::load(root.path()).unwrap(), None, "{loose:o}");
        assert_eq!(mode_of(&folder), 0o700, "{loose:o}");
        // Writing, then reading what was written.
        set_mode(&folder, loose);
        let program = root.path().join("batc");
        choice::save(root.path(), program.clone()).unwrap();
        assert_eq!(mode_of(&folder), 0o700, "{loose:o}");
        set_mode(&folder, loose);
        assert_eq!(choice::load(root.path()).unwrap(), Some(program));
        assert_eq!(mode_of(&folder), 0o700, "{loose:o}");
    }
}

#[cfg(unix)]
#[test]
fn a_choice_folder_that_is_private_enough_keeps_its_mode() {
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("bac");
    fs::create_dir(&folder).unwrap();
    set_mode(&folder, 0o755);
    choice::save(root.path(), root.path().join("batc")).unwrap();
    assert!(choice::load(root.path()).unwrap().is_some());
    assert_eq!(mode_of(&folder), 0o755);
}

#[cfg(unix)]
#[test]
fn a_link_or_a_file_named_like_the_choice_folder_stays_refused() {
    use std::os::unix::fs::symlink;
    let outside = tempfile::tempdir().unwrap();
    let elsewhere = outside.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    set_mode(&elsewhere, 0o775);
    let root = tempfile::tempdir().unwrap();
    symlink(&elsewhere, root.path().join("bac")).unwrap();
    assert!(choice::load(root.path()).is_err());
    assert!(choice::save(root.path(), root.path().join("batc")).is_err());
    assert_eq!(mode_of(&elsewhere), 0o775);
    assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0);

    let root = tempfile::tempdir().unwrap();
    let plain = root.path().join("bac");
    fs::write(&plain, "plain").unwrap();
    set_mode(&plain, 0o664);
    assert!(choice::load(root.path()).is_err());
    assert!(choice::save(root.path(), root.path().join("batc")).is_err());
    assert_eq!(mode_of(&plain), 0o664);
}
