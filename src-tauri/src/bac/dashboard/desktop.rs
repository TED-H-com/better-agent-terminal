//! Tauri bindings for the local controller. The external page has no app commands.
//!
//! On Linux the Dashboard window also has no native message channel: the page
//! cannot post anything to the app. On Windows and macOS the channel still
//! exists and the label check in [`guard`] is the only layer that refuses the
//! page's requests.
use super::{
    download::{folder, Done, Downloads, Request as Download},
    request, reserved,
    window::{blocked, follow, last_window, leave, Navigation},
    work_map, Controller, Op, Reply, Scope, Windows,
};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tauri::{
    ipc::{Invoke, InvokeBody, Request},
    webview::{DownloadEvent, NewWindowResponse},
    AppHandle, Builder, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
    Wry,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

pub(crate) fn configure(builder: Builder<Wry>) -> Builder<Wry> {
    builder
        .manage(Controller::default())
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) {
                let app = window.app_handle();
                if last_window(window.label(), app.webview_windows().keys()) {
                    let _ = app.destroy_all();
                }
            }
        })
}

pub(crate) fn guard(
    handler: impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let view = invoke.message.webview_ref();
        if blocked(view.window().label(), view.label()) {
            invoke.resolver.reject("Dashboard commands unavailable");
            true
        } else {
            handler(invoke)
        }
    }
}

#[tauri::command]
pub(crate) async fn bac_dashboard(
    app: AppHandle,
    window: WebviewWindow,
    input: Request<'_>,
) -> Result<Reply, &'static str> {
    let InvokeBody::Json(body) = input.body() else {
        return Err("Invalid Dashboard request");
    };
    let op = if body.get("op").and_then(|v| v.as_str()) == Some("workMap") {
        let selection = work_map::Selection::parse(body)?;
        let scope = selection
            .resolve(&app, window.label())
            .ok_or("Workspace unavailable")?;
        Op::WorkMap(scope)
    } else {
        request(body)?
    };
    crate::async_rt::spawn_blocking(move || {
        let controller = app
            .try_state::<Controller>()
            .ok_or("Dashboard unavailable")?;
        let data = crate::app_data::app_data_dir(&app).map_err(|_| "Dashboard unavailable")?;
        Ok(controller.act(&data, &app, op))
    })
    .await
    .map_err(|_| "Dashboard unavailable")?
}

pub(crate) fn bat_windows(app: &AppHandle) -> HashMap<String, WebviewWindow> {
    let mut windows = app.webview_windows();
    windows.retain(|label, _| !reserved(label));
    windows
}

fn dashboards(app: &AppHandle) -> impl Iterator<Item = WebviewWindow> {
    app.webview_windows()
        .into_values()
        .filter(|w| reserved(w.label()))
}

impl Windows for AppHandle {
    fn packaged_program(&self) -> Result<Option<PathBuf>, ()> {
        let Some(expected) = option_env!("BAT_SUITE_RUNTIME_SHA256") else {
            return Ok(None);
        };
        super::bundled::resolve(self.path().resource_dir().map_err(|_| ())?, expected).map(Some)
    }

    fn connection(&self) -> Option<crate::remote_server::RemoteConnectionInfo> {
        self.try_state::<crate::remote_server::RustRemoteServerState>()?
            .connection_info()
    }

    fn choose(&self) -> Result<Option<PathBuf>, ()> {
        self.dialog()
            .file()
            .blocking_pick_file()
            .map(|file| file.into_path().map_err(|_| ()))
            .transpose()
    }

    fn open(&self) -> bool {
        dashboards(self).next().is_some()
    }

    fn focus(&self, scope: Option<Scope>) -> Result<(), ()> {
        let window = dashboards(self).next().ok_or(())?;
        if let Some(url) = work_map::destination(window.url().map_err(|_| ())?, scope)? {
            window.navigate(url).map_err(|_| ())?;
        }
        window
            .unminimize()
            .and_then(|_| window.show())
            .and_then(|_| window.set_focus())
            .map_err(|_| ())
    }

    fn create(&self, label: &str, file: Url, scope: Option<Scope>) -> Result<(), ()> {
        let window = build(self, label.to_owned(), file, scope)?;
        let result = (|| {
            // The last app window may have closed while the launcher was working.
            if bat_windows(self).is_empty() {
                return Err(());
            }
            #[cfg(any(target_os = "linux", windows))]
            window.remove_menu().map_err(|_| ())?;
            window.show().map_err(|_| ())
        })();
        if result.is_err() {
            let _ = window.destroy();
        }
        result
    }

    fn destroy_all(&self) -> Result<(), ()> {
        let mut result = Ok(());
        for window in dashboards(self) {
            result = result.and(window.destroy().map_err(|_| ()));
        }
        result
    }
}

fn builder<'a>(
    app: &'a AppHandle,
    label: &str,
    file: Url,
    scope: Option<Scope>,
) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    let navigation = Arc::new(Mutex::new(Navigation::File(file.clone())));
    let (state, saving) = (navigation.clone(), navigation.clone());
    let (opener, follower) = (app.clone(), app.clone());
    let staging = crate::app_data::app_data_dir_opt(app)
        .map(|data| data.join("bac").join("dashboard-downloads"));
    let downloads = Downloads::new(staging);
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(file));
    if let Some(map) = scope {
        builder = builder.initialization_script(map.initial_route());
    }
    builder
        .title("Dashboard")
        .inner_size(1180., 800.)
        .min_inner_size(800., 600.)
        .incognito(true)
        .visible(false)
        .on_navigation(move |url| {
            // The window stays at the Dashboard; a page on another site goes
            // to the system's default handler.
            follow(&navigation, url, |url| {
                let open = crate::commands::shell::shell_open_external(follower.clone(), url);
                crate::async_rt::spawn(open);
            })
        })
        .on_new_window(move |url, _| {
            // A page on another site goes to the system's default handler,
            // the way the app opens other links.
            leave(&state, url.as_str(), |url| {
                let open = crate::commands::shell::shell_open_external(opener.clone(), url);
                crate::async_rt::spawn(open);
            });
            NewWindowResponse::Deny
        })
        .on_download(move |view, event| match event {
            DownloadEvent::Requested { url, destination } => {
                let dir = folder(view.path().download_dir().ok(), view.path().home_dir().ok());
                match downloads.request(&saving, url.as_str(), destination.file_name(), dir) {
                    Download::Save(path) => {
                        *destination = path;
                        true
                    }
                    Download::Failed(name) => {
                        tell(&view, Done::Failed(name));
                        false
                    }
                    Download::NoFolder(name) => {
                        tell(&view, Done::NoFolder(name));
                        false
                    }
                    Download::Refused => false,
                }
            }
            DownloadEvent::Finished { url, success, .. } => {
                if let Some(done) = downloads.finish(url.as_str(), success) {
                    tell(&view, done);
                }
                true
            }
            _ => false,
        })
}

// A native message beside the Dashboard window. Nothing is opened or run.
fn tell(view: &tauri::Webview, done: Done) {
    let app = view.app_handle();
    let settings = crate::app_data::app_data_dir_opt(app)
        .and_then(|dir| {
            crate::commands::settings::settings_load_impl(&dir)
                .ok()
                .flatten()
        })
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    let language = settings.as_ref().and_then(|s| s.get("language")?.as_str());
    let kind = if done.failed() {
        MessageDialogKind::Error
    } else {
        MessageDialogKind::Info
    };
    app.dialog()
        .message(done.notice(language))
        .title("Dashboard")
        .kind(kind)
        .parent(&view.window())
        .show(|_| {});
}

#[cfg(not(target_os = "linux"))]
fn build(
    app: &AppHandle,
    label: String,
    file: Url,
    scope: Option<Scope>,
) -> Result<WebviewWindow, ()> {
    builder(app, &label, file, scope).build().map_err(|_| ())
}

// WebKitGTK passes each page message to a handler that aborts the process when
// the page address is a `file:` URL, as the sign-in file is. Create the window
// and remove its channel in one task on the main thread, so the main loop cannot
// deliver a page message in between. Other platforms keep creating it on the
// calling thread; on Windows, creating it from the main thread can deadlock.
#[cfg(target_os = "linux")]
fn build(
    app: &AppHandle,
    label: String,
    file: Url,
    scope: Option<Scope>,
) -> Result<WebviewWindow, ()> {
    let (send, receive) = std::sync::mpsc::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = send.send(build_without_channel(&handle, &label, file, scope));
    })
    .map_err(|_| ())?;
    // A task that never runs drops the sender, so this cannot wait forever.
    receive.recv().map_err(|_| ())?
}

#[cfg(target_os = "linux")]
fn build_without_channel(
    app: &AppHandle,
    label: &str,
    file: Url,
    scope: Option<Scope>,
) -> Result<WebviewWindow, ()> {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    let window = builder(app, label, file, scope).build().map_err(|_| ())?;
    let removed = Arc::new(AtomicBool::new(false));
    let done = removed.clone();
    // On the main thread the runtime runs this closure before returning.
    let ran = window.with_webview(move |view| {
        done.store(remove_channel(&view.inner()), Ordering::SeqCst);
    });
    if ran.is_err() || !removed.load(Ordering::SeqCst) {
        let _ = window.destroy();
        return Err(());
    }
    Ok(window)
}

/// Removes the script message handler that wry registers for page messages.
/// Returns false when the webview has no content manager to remove it from.
#[cfg(target_os = "linux")]
pub(super) fn remove_channel(view: &webkit2gtk::WebView) -> bool {
    use webkit2gtk::{UserContentManagerExt, WebViewExt};
    // The name wry gives the handler behind `window.ipc.postMessage`.
    const CHANNEL: &str = "ipc";
    let Some(manager) = view.user_content_manager() else {
        return false;
    };
    manager.unregister_script_message_handler(CHANNEL);
    true
}
