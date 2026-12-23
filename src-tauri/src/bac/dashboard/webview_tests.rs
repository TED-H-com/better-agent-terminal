//! Real WebKitGTK webviews built by wry, with wry's own page message handler.
use super::desktop::remove_channel;
use gtk::prelude::*;
use std::{
    cell::RefCell,
    io::{Read, Write},
    net::TcpListener,
    rc::Rc,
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

fn serve() -> String {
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
                 Connection: close\r\n\r\n{PAGE}",
                PAGE.len()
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
    let http = serve();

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
