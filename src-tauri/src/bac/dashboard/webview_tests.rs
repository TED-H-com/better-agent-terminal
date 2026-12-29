//! Real WebKitGTK webviews built by wry, with wry's own page message handler.
use super::{
    desktop::remove_channel,
    window::{follow, leave, Navigation},
};
use gtk::prelude::*;
use std::{
    cell::RefCell,
    io::{Read, Write},
    net::TcpListener,
    rc::Rc,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::Url;
use webkit2gtk::WebViewExt;
use wry::{WebViewBuilder, WebViewBuilderExtUnix, WebViewExtUnix};

// The title proves that the page's script ran, whether or not posting works.
const PAGE: &str = "<!doctype html><title></title><script>\
document.title = 'ran'; window.ipc.postMessage('page');</script>";
const LOAD: Duration = Duration::from_secs(30);
const QUIET: Duration = Duration::from_secs(3);

fn serve(page: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!(
        "http://127.0.0.1:{}/",
        listener.local_addr().unwrap().port()
    );
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let _ = stream.read(&mut [0; 4096]);
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\n\
                 Connection: close\r\n\r\n{page}",
                page.len()
            );
        }
    });
    url
}

fn pump(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + limit;
    while Instant::now() < end {
        while gtk::events_pending() {
            gtk::main_iteration_do(false);
        }
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    done()
}

// GTK stays bound to the thread that initialised it, so one test runs every case.
#[test]
#[ignore = "needs a display"]
fn a_page_reaches_native_code_only_while_its_channel_exists() {
    gtk::init().unwrap();
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    let container = gtk::Box::new(gtk::Orientation::Vertical, 0);
    window.add(&container);
    window.show_all();
    let container = &container;
    let open = |url: &str, remove: bool| {
        let messages = Rc::new(RefCell::new(Vec::<String>::new()));
        let record = messages.clone();
        let view = WebViewBuilder::new()
            .with_url(url)
            .with_ipc_handler(move |request| record.borrow_mut().push(request.into_body()))
            .build_gtk(container)
            .unwrap();
        // Same order as the product: removed before the main loop runs again.
        if remove {
            assert!(remove_channel(&view.webview()));
        }
        let ran = move || view.webview().title().is_some_and(|t| t == "ran");
        (ran, messages)
    };
    let http = serve(PAGE);

    let (ran, messages) = open(&http, false);
    assert!(
        pump(LOAD, || !messages.borrow().is_empty()),
        "control page posted nothing"
    );
    assert!(ran());
    assert_eq!(messages.borrow().as_slice(), ["page"]);

    let (ran, messages) = open(&http, true);
    assert!(pump(LOAD, &ran), "page without a channel never ran");
    pump(QUIET, || false);
    assert!(
        messages.borrow().is_empty(),
        "removed channel still delivered"
    );

    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("sign-in.html");
    std::fs::write(&file, PAGE).unwrap();
    let url = Url::from_file_path(&file).unwrap();
    let (ran, messages) = open(url.as_str(), true);
    assert!(pump(LOAD, &ran), "file page without a channel never ran");
    pump(QUIET, || false);
    // Reaching this line means the process survived the file page's message.
    assert!(
        messages.borrow().is_empty(),
        "file page delivered a message"
    );
}

const LINKS: &str = "<!doctype html><title></title>\
<a id=out href='https://example.com/pull/1?tab=files' target=_blank>out</a>\
<a id=own href='/dashboard/other' target=_blank>own</a>\
<a id=plain href='https://example.com/docs/setup'>plain</a>\
<script>document.title = 'ran';</script>";

#[test]
#[ignore = "needs a display"]
fn a_link_that_leaves_the_dashboard_goes_to_the_opener_and_opens_no_window() {
    gtk::init().unwrap();
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    let container = gtk::Box::new(gtk::Orientation::Vertical, 0);
    window.add(&container);
    window.show_all();
    let page = serve(LINKS);
    let port = Url::parse(&page).unwrap().port().unwrap();
    // The state after sign-in, with this server as the central.
    let navigation = Rc::new(Mutex::new(Navigation::Dashboard(port)));
    let opened = Rc::new(RefCell::new(Vec::<String>::new()));
    let requests = Rc::new(RefCell::new(0));
    let navigations = Rc::new(RefCell::new(Vec::<String>::new()));
    let (record, count, state) = (opened.clone(), requests.clone(), navigation.clone());
    let (followed, asked) = (opened.clone(), navigations.clone());
    let dashboard = format!("{page}dashboard/");
    let view = WebViewBuilder::new()
        .with_url(&dashboard)
        .with_new_window_req_handler(move |url, _| {
            *count.borrow_mut() += 1;
            leave(&state, &url, |url| record.borrow_mut().push(url));
            wry::NewWindowResponse::Deny
        })
        .with_navigation_handler(move |url| {
            asked.borrow_mut().push(url.clone());
            let Ok(url) = Url::parse(&url) else {
                return false;
            };
            follow(&navigation, &url, |url| followed.borrow_mut().push(url))
        })
        .build_gtk(&container)
        .unwrap();
    let ran = || view.webview().title().is_some_and(|t| t == "ran");
    assert!(pump(LOAD, ran), "page never ran");
    let windows = gtk::Window::list_toplevels().len();

    view.evaluate_script("document.getElementById('out').click()")
        .unwrap();
    assert!(
        pump(LOAD, || *requests.borrow() == 1),
        "no new-window request"
    );
    assert_eq!(
        opened.borrow().as_slice(),
        ["https://example.com/pull/1?tab=files"]
    );

    view.evaluate_script("document.getElementById('own').click()")
        .unwrap();
    assert!(pump(LOAD, || *requests.borrow() == 2), "no second request");
    pump(QUIET, || false);
    assert_eq!(opened.borrow().len(), 1, "the central's own page left");
    assert_eq!(gtk::Window::list_toplevels().len(), windows);

    // A plain link asks the window itself to navigate.
    let asked = navigations.borrow().len();
    view.evaluate_script("document.getElementById('plain').click()")
        .unwrap();
    assert!(
        pump(LOAD, || navigations.borrow().len() > asked),
        "no navigation request"
    );
    pump(QUIET, || false);
    assert_eq!(
        opened.borrow().as_slice(),
        [
            "https://example.com/pull/1?tab=files",
            "https://example.com/docs/setup"
        ]
    );
    assert_eq!(
        view.url().unwrap(),
        dashboard,
        "the window left the Dashboard"
    );
    assert!(ran(), "the Dashboard page was replaced");
    assert_eq!(gtk::Window::list_toplevels().len(), windows);
}

// A document-start selector must be visible before the page's first read.
// Returning to the fleet must produce a same-document route change.
#[test]
#[ignore = "needs a display"]
fn scoped_map_opens_without_a_global_read_and_can_return_to_fleet() {
    gtk::init().unwrap();
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    let container = gtk::Box::new(gtk::Orientation::Vertical, 0);
    window.add(&container);
    window.show_all();
    let page = serve("<!doctype html><title></title><script>document.title=location.hash || 'unscoped'; window.onhashchange=()=>{document.title='next'+location.hash}</script>");
    let scoped = super::Scope::new(&"AB".repeat(32), "default", "工作-01").unwrap();
    let view = WebViewBuilder::new()
        .with_url(format!("{page}dashboard/"))
        .with_initialization_script(scoped.initial_route())
        .build_gtk(&container)
        .unwrap();
    assert!(remove_channel(&view.webview()));
    assert!(pump(LOAD, || view
        .webview()
        .title()
        .is_some_and(|t| !t.is_empty())));
    let initial = view.webview().title().unwrap();
    assert_eq!(
        initial,
        "#/work-map/bat/08a420a99445c6be57cdd821f0af239352699917df39d62c9ccfc03cd2831c1b"
    );
    let current = Url::parse(&view.url().unwrap()).unwrap();
    let fleet = super::work_map::destination(current, None)
        .unwrap()
        .unwrap();
    view.load_url(fleet.as_str()).unwrap();
    assert!(pump(LOAD, || view
        .webview()
        .title()
        .is_some_and(|t| t == "next#/work-map")));
}
