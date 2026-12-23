import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = path => readFileSync(new URL('../../../' + path, import.meta.url), 'utf8')
const lib = read('src-tauri/src/lib.rs')
const app = read('src-tauri/src/commands/app.rs')
const notifications = read('src-tauri/src/commands/notification.rs')
const sidebar = read('renderer/src/components/Sidebar.tsx')
const compact = source => source.replace(/\{\/\*.*?\*\/\}/g, '').replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim()
function guard(name, source, pattern) {
  test(name, () => {
    assert.equal(source.replaceAll(' */}', '').split('bac-hook: ' + name + '\n').length, 2, 'one marked site')
    assert.ok(pattern.test(compact(source)), 'check the behavior next to ' + name)
  })
}

guard('dashboard-module', lib, /#\[cfg\(any\(feature = "desktop", test\)\)\] #\[path = "bac\/dashboard\/mod.rs"\] mod bac_dashboard;/)
guard('dashboard-lifecycle', lib, /if !headless \{ builder = builder.plugin\(tauri_plugin_single_instance::init\( app_cmd::handle_second_instance, \)\); builder = bac_dashboard::desktop::configure\(builder\); \}/)
guard('dashboard-guard', lib, /\.invoke_handler\(bac_dashboard::desktop::guard\(tauri::generate_handler!\[ settings::settings_load, .*remote_tunnel_cmd::remote_tunnel_status, \]\)\)/)
guard('dashboard-command', lib, /bac_agents_cmd::bac_agents, bac_dashboard::desktop::bac_dashboard,/)
guard('dashboard-active', app, /fn active_webview_window\([^{]*\{ let windows = crate::bac_dashboard::desktop::bat_windows\(app\); windows \.values\(\)/)
guard('dashboard-cycle', app, /fn app_focus_next_window\([^{]*\{ let windows = crate::bac_dashboard::desktop::bat_windows\(&app\); if windows.len\(\)/)
guard('dashboard-notifications', notifications, /fn publish_update\([^{]*\{ .*\.webview_windows\(\) \.keys\(\) \.filter\(\|label\| !crate::bac_dashboard::reserved\(label\)\) \.filter\(\|label\| remote_profile_target_id/)
guard('dashboard-import', sidebar, /import \{ DashboardControl \} from '\.\.\/bac\/DashboardControl'/)
guard('dashboard-entry', sidebar, /<div className="sidebar-footer-buttons"> <DashboardControl \/> <button className="settings-btn" onClick=\{onOpenProfiles\}>/)

test('the desktop guard checks both labels before forwarding and grants no plugin capabilities', () => {
  const source = compact(read('src-tauri/src/bac/dashboard/desktop.rs'))
  assert.ok(source.includes('let view = invoke.message.webview_ref(); if blocked(view.window().label(), view.label()) { invoke.resolver.reject("Dashboard commands unavailable"); true } else { handler(invoke) }'))
  const capabilities = JSON.parse(read('src-tauri/capabilities/default.json'))
  assert.deepEqual(capabilities.windows, ['main', 'profile-*', 'detached-*'])
  assert.equal(capabilities.webviews, undefined)
  assert.equal(capabilities.remote, undefined)
})

test('the launcher has a private output pipe and no logging sink', () => {
  const source = compact(read('src-tauri/src/bac/dashboard/launcher.rs'))
  assert.ok(source.includes('.stdin(Stdio::null()) .stderr(Stdio::null()) .stdout(Stdio::piped())'))
  assert.doesNotMatch(source, /print|dbg!|log::|log_tauri|tracing::|\.output\(/)
})

test('the private window gives popups no window, saves only its own downloads and follows application lifetime', () => {
  const source = compact(read('src-tauri/src/bac/dashboard/desktop.rs'))
  for (const required of [
    'WebviewUrl::External(file)', '.incognito(true)', '.visible(false)', '.on_navigation(',
    'follow(&navigation, url, |url| {', 'crate::commands::shell::shell_open_external(follower.clone(), url)',
    '.on_new_window(move |url, _| {', 'leave(&state, url.as_str(), |url| {',
    'crate::commands::shell::shell_open_external(opener.clone(), url)', 'NewWindowResponse::Deny })',
    '.on_download(move |view, event| match event {',
    'downloads.request(&saving, url.as_str(), destination.file_name(), dir)', 'Download::Refused => false',
    'view.path().download_dir()', '.show(|_| {});',
    'WindowEvent::Destroyed', 'last_window(window.label(), app.webview_windows().keys())',
    'app.destroy_all()', 'window.remove_menu()', 'window.show()',
  ]) assert.ok(source.includes(required), required)
  assert.doesNotMatch(source, /window_registry|\.eval\(|NewWindowResponse::(Allow|Create)/)
  // Links leave through the app's existing opener only.
  assert.doesNotMatch(source, /OpenerExt|open_url|open_path|open::that|Command::new|blocking_show/)
})
