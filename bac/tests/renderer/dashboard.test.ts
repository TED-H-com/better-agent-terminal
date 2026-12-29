import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { bridge } from './bridge.ts'
import i18next from '../../../renderer/src/i18n.ts'
import {
  allowSharing, dashboard, openWorkspaceMap, presentation, stopSharing, type DashboardReply,
} from '../../../renderer/src/bac/dashboard.ts'
import { DashboardSharing } from '../../../renderer/src/bac/DashboardSharing.tsx'
import { settingsStore } from '../../../renderer/src/stores/settings-store.ts'

const ready: DashboardReply = {
  runtime: 'ready', version: '0.2.21', program: path.resolve('batc-managed-runtime'),
  central: 'running', window: true, notice: null, sharing: 'off',
}

test('every action sends just its name to the local desktop', async () => {
  bridge.forget()
  bridge.answer('bac_dashboard', ready)
  const names = ['status', 'choose', 'open', 'start', 'stop', 'share', 'unshare'] as const
  for (const op of names) assert.deepEqual(await dashboard(op), ready)
  assert.deepEqual(bridge.calls, names.map(op => ({ cmd: 'bac_dashboard', args: { op } })))
})

test('workspace navigation sends no path and cannot degrade into an unscoped launch', async () => {
  bridge.forget()
  bridge.answer('bac_dashboard', ready)
  assert.equal(await openWorkspaceMap('ws-1', 'profile-1'), true)
  assert.equal(await openWorkspaceMap('ws-2', null), true)
  bridge.answer('bac_dashboard', { ...ready, notice: 'inProgress' })
  assert.equal(await openWorkspaceMap('ws-3', null), false)
  assert.equal(await openWorkspaceMap('', 'profile-1'), false)
  assert.deepEqual(bridge.calls, [
    { cmd: 'bac_dashboard', args: { op: 'workMap', workspaceId: 'ws-1', remoteProfileId: 'profile-1' } },
    { cmd: 'bac_dashboard', args: { op: 'workMap', workspaceId: 'ws-2', remoteProfileId: null } },
    { cmd: 'bac_dashboard', args: { op: 'workMap', workspaceId: 'ws-3', remoteProfileId: null } },
  ])
})

test('uncertain replies and rejected calls never display a healthy central or raw text', async () => {
  for (const value of [
    undefined, null, [], {}, 'private', { ...ready, version: null }, { ...ready, version: 'private text' },
    { ...ready, runtime: 'unknown' }, { ...ready, program: 'relative' }, { ...ready, program: null },
    { ...ready, central: 'live' }, { ...ready, window: 1 }, { ...ready, notice: 'private' },
    { ...ready, notice: undefined }, { ...ready, notice: 'failed' }, { ...ready, runtime: 'invalid' },
    { ...ready, token: 'private' }, () => { throw new Error('private') },
    { ...ready, sharing: undefined }, { ...ready, sharing: null }, { ...ready, sharing: 'private' },
    { ...ready, sharing: 'Shared' }, { ...ready, sharing: 1 }, { ...ready, sharing: 'toString' },
    Object.fromEntries(Object.entries(ready).filter(([key]) => key !== 'sharing')),
  ]) {
    bridge.answer('bac_dashboard', value)
    assert.deepEqual(await dashboard('status'), {
      runtime: 'invalid', version: null, program: null, central: 'unknown', window: false, notice: 'failed',
      sharing: 'failed',
    })
  }
})

test('every runtime, central state and notice has a distinct translation and safe actions', async () => {
  const idle = { ...ready, central: 'unknown', window: false } as const
  for (const runtime of ['unset', 'invalid', 'outdated', 'ready'] as const) {
    const reply = runtime === 'ready' ? idle : { ...idle, runtime, version: null, program: null }
    bridge.answer('bac_dashboard', reply)
    const view = presentation(await dashboard('status'))
    assert.equal(view.runtime, 'dashboard.' + runtime)
    assert.equal(view.canOpen, runtime === 'ready')
    assert.equal(view.canStart, runtime === 'ready')
    assert.equal(view.canStop, runtime === 'ready')
  }
  for (const central of ['unknown', 'running', 'stopped', 'stopping', 'recovery'] as const) {
    const reply = { ...idle, central }
    bridge.answer('bac_dashboard', reply)
    const view = presentation(await dashboard('status'))
    assert.equal(view.central, 'dashboard.' + central)
    assert.equal(view.canOpen, central !== 'stopped' && central !== 'stopping')
    // A read-only status cannot settle a pending stop. Only an explicit Start can resume it.
    assert.equal(view.canStart, true)
    assert.equal(view.canStop, central !== 'stopped' && central !== 'stopping')
  }
  for (const notice of ['busy', 'refused', 'stillStopping', 'newerData', 'failed', 'inProgress', null] as const) {
    bridge.answer('bac_dashboard', { ...idle, notice })
    assert.equal(presentation(await dashboard('stop')).notice, notice ? 'dashboard.' + notice : null)
  }
  assert.equal(presentation(ready).open, 'dashboard.focus')
  assert.equal(presentation(idle).open, 'dashboard.open')
})

for (const notice of ['pickInvalid', 'pickOutdated'] as const) {
  test(notice + ' keeps the current controls and the saved program', async () => {
    for (const before of [ready, { ...ready, window: false }]) {
      bridge.answer('bac_dashboard', { ...before, notice })
      const reply = await dashboard('choose')
      assert.deepEqual(reply, { ...before, notice })
      assert.deepEqual(presentation(reply), { ...presentation(before), notice: 'dashboard.' + notice })
    }
    const unset = { runtime: 'unset', version: null, program: null, central: 'unknown', window: false, notice, sharing: 'off' }
    bridge.answer('bac_dashboard', unset)
    assert.deepEqual(await dashboard('choose'), unset)
    bridge.answer('bac_dashboard', { ...unset, notice: null })
    assert.deepEqual(await dashboard('status'), { ...unset, notice: null })
  })
}

test('all four languages offer the same local central controls', () => {
  const keys = (language: string) => Object.keys(JSON.parse(readFileSync(
    path.resolve(__dirname, '../../../renderer/src/bac/locales', language + '.json'), 'utf8',
  )).dashboard).sort()
  const english = keys('en')
  for (const name of ['local', 'choose', 'open', 'start', 'stop', 'warning', 'check', 'pickInvalid', 'pickOutdated']) assert.ok(english.includes(name))
  for (const name of ['share', 'shareConfirm', 'shareAllow', 'unshare', 'unshareNote']) assert.ok(english.includes(name))
  for (const language of ['zh-TW', 'zh-CN', 'ja']) assert.deepEqual(keys(language), english)
})

const locale = (language: string) => JSON.parse(readFileSync(
  path.resolve(__dirname, '../../../renderer/src/bac/locales', language + '.json'), 'utf8',
)).dashboard as Record<string, string>

test('every state of the sharing has its own text and offers only what can change it', () => {
  const english = locale('en')
  const seen = new Set<string>()
  for (const sharing of ['off', 'shared', 'serverStopped', 'notLoopback', 'failed', 'unsupported'] as const) {
    const view = presentation({ ...ready, sharing })
    assert.equal(view.sharing, 'dashboard.sharing' + sharing[0].toUpperCase() + sharing.slice(1))
    assert.ok(english[view.sharing.slice('dashboard.'.length)], view.sharing)
    seen.add(view.sharing)
    assert.equal(view.canShare, sharing !== 'shared' && sharing !== 'unsupported')
    assert.equal(view.canUnshare, sharing !== 'off' && sharing !== 'unsupported')
    // The central's own controls do not depend on the sharing.
    const { sharing: _s, canShare: _a, canUnshare: _b, ...rest } = view
    const { sharing: _t, canShare: _c, canUnshare: _d, ...base } = presentation(ready)
    assert.deepEqual(rest, base)
  }
  assert.equal(seen.size, 6)
})

const sharingPart = (reply: DashboardReply) => renderToStaticMarkup(createElement(DashboardSharing, {
  view: presentation(reply), waiting: false, onShare: () => {}, onUnshare: () => {},
}))

test('where sharing is not available the dialog says so and offers no button', async () => {
  const unsupported: DashboardReply = { ...ready, sharing: 'unsupported' }
  bridge.answer('bac_dashboard', unsupported)
  assert.deepEqual(await dashboard('status'), unsupported)
  for (const [language, sentence] of [
    ['en', 'Sharing with the Connector on this computer is not available on Windows yet.'],
    ['zh-TW', 'Windows 上尚未開放與這台電腦上的 Connector 共用。'],
  ] as const) {
    await i18next.changeLanguage(language)
    assert.equal(sharingPart(unsupported), `<div class="bac-dashboard-share"><p>${sentence}</p></div>`, language)
  }
  await i18next.changeLanguage('en')
  // Every other state keeps both buttons.
  for (const sharing of ['off', 'shared', 'serverStopped', 'notLoopback', 'failed'] as const) {
    assert.equal(sharingPart({ ...ready, sharing }).match(/<button /g)?.length, 2, sharing)
  }
})

test('the confirmation says in English and Traditional Chinese exactly what allowing does', () => {
  const english = locale('en')
  for (const part of [
    "the application's server starts each time the application starts",
    'the Connector on this computer can read the server\'s connection token from a file that only this account can read',
    "choose This computer in the Dashboard's setup",
  ]) assert.ok(english.shareConfirm.includes(part), part)
  assert.match(english.unshareNote, /keeps running; stop it in Settings → Remote/)
  assert.match(english.sharingNotLoopback, /loopback address/)
  assert.match(english.sharingNotLoopback, /Settings → Remote, choose localhost or All interfaces/)
  const chinese = locale('zh-TW')
  for (const part of [
    '應用程式的伺服器會在每次啟動應用程式時一併啟動',
    '這台電腦上的 Connector 可以從一個只有這個帳戶能讀取的檔案中讀取伺服器的連線權杖',
    '在 Dashboard 的設定中選擇「這台電腦」',
  ]) assert.ok(chinese.shareConfirm.includes(part), part)
  assert.match(chinese.unshareNote, /伺服器會繼續執行；如要停止，請到「設定 → 遠端」/)
  assert.match(chinese.sharingNotLoopback, /本機迴路位址/)
  assert.match(chinese.sharingNotLoopback, /「設定 → 遠端」選擇 localhost 或 All interfaces/)
  for (const language of ['en', 'zh-TW', 'zh-CN', 'ja']) {
    const texts = locale(language)
    for (const key of ['share', 'shareConfirm', 'shareAllow', 'unshare', 'unshareNote',
      'sharingOff', 'sharingShared', 'sharingServerStopped', 'sharingNotLoopback', 'sharingFailed',
      'shareTailscale', 'shareNotStarted', 'sharingUnsupported']) {
      assert.ok(texts[key] && texts[key] !== english[key] || language === 'en', language + ' ' + key)
    }
  }
})

const shared: DashboardReply = { ...ready, sharing: 'shared' }

function serverAnswers(running: boolean) {
  bridge.answer('remote_server_status', { running, port: running ? 9876 : null })
  bridge.answer('remote_start_server', { port: 9876, token: 'not shown', fingerprint: 'AA', boundHost: '127.0.0.1' })
  bridge.answer('settings_save', undefined)
  bridge.answer('bac_dashboard', shared)
}

test('nothing is asked of the app until the person confirms', async () => {
  // Opening the confirmation and cancelling it are local to the dialog: the only
  // calls that write anything are those of allowSharing.
  bridge.forget()
  serverAnswers(false)
  assert.deepEqual(bridge.calls, [])
  const before = settingsStore.getSettings().remoteServerAutoStart
  assert.notEqual(before, true)
  const source = readFileSync(path.resolve(__dirname, '../../../renderer/src/bac/DashboardControl.tsx'), 'utf8')
  assert.equal(source.match(/allowSharing/g)?.length, 2, 'imported once and run only by the confirm button')
  assert.match(source, /onClick=\{\(\) => void run\(allowSharing\)\}>\{t\('dashboard\.shareAllow'\)\}/)
  assert.match(source, /onShare=\{\(\) => setConfirming\('share'\)\}/)
  const sharing = readFileSync(path.resolve(__dirname, '../../../renderer/src/bac/DashboardSharing.tsx'), 'utf8')
  assert.match(sharing, /onClick=\{onShare\}>\{t\('dashboard\.share'\)\}/)
  assert.match(source, /className="dialog-btn cancel" onClick=\{\(\) => setConfirming\(null\)\}/)
})

// Saves the settings a test starts from, then forgets those calls.
function saved(values: { port?: number, bindInterface?: 'localhost' | 'tailscale' | 'all' }) {
  const settings = settingsStore.getSettings()
  settings.remoteServerPort = values.port
  settings.remoteServerBindInterface = values.bindInterface
  settingsStore.setRemoteServerAutoStart(false)
  bridge.forget()
}

// Whether any save turned on starting the server with the application.
const savedWithStart = () => bridge.of('settings_save')
  .some(call => JSON.parse(String(call.args.data)).remoteServerAutoStart === true)

// The app answers `status` with the sharing as it is, and `share` with `onShare`.
function appAnswers(onShare: DashboardReply['sharing']) {
  bridge.answer('bac_dashboard', ({ op }: Record<string, unknown>) =>
    op === 'share' ? { ...ready, sharing: onShare } : { ...ready, sharing: 'off' })
}

test('allowing starts a stopped server the way Settings does and turns on the start only once shared', async () => {
  for (const [values, options] of [
    [{ port: 4321, bindInterface: 'localhost' }, { port: 4321, bindInterface: 'localhost' }],
    [{ port: 4321, bindInterface: 'all' }, { port: 4321, bindInterface: 'all' }],
    [{}, { port: 9876, bindInterface: 'localhost' }],
  ] as const) {
    saved(values)
    serverAnswers(false)
    assert.deepEqual(await allowSharing(), shared)
    assert.deepEqual(bridge.of('remote_start_server').map(call => call.args), [{ options }])
    assert.deepEqual(bridge.order('remote_server_status', 'remote_start_server', 'bac_dashboard', 'settings_save'),
      ['remote_server_status', 'remote_start_server', 'bac_dashboard', 'settings_save'])
    assert.deepEqual(bridge.of('bac_dashboard').map(call => call.args), [{ op: 'share' }])
    assert.equal(settingsStore.getSettings().remoteServerAutoStart, true)
    assert.ok(savedWithStart())
  }
})

test('a running server on any interface is never restarted and the app decides', async () => {
  for (const bindInterface of ['localhost', 'all', 'tailscale'] as const) {
    saved({ port: 4321, bindInterface })
    serverAnswers(true)
    appAnswers(bindInterface === 'tailscale' ? 'notLoopback' : 'shared')
    const reply = await allowSharing()
    assert.equal(reply.sharing, bindInterface === 'tailscale' ? 'notLoopback' : 'shared')
    assert.deepEqual(bridge.order('remote_server_status', 'remote_start_server', 'remote_stop_server', 'bac_dashboard'),
      ['remote_server_status', 'bac_dashboard'])
    assert.equal(savedWithStart(), bindInterface !== 'tailscale')
  }
})

test('every answer other than shared leaves the start setting as it was', async () => {
  for (const sharing of ['failed', 'notLoopback', 'serverStopped', 'off'] as const) {
    saved({ port: 4321, bindInterface: 'localhost' })
    serverAnswers(true)
    appAnswers(sharing)
    assert.equal((await allowSharing()).sharing, sharing)
    assert.equal(settingsStore.getSettings().remoteServerAutoStart, false, sharing)
    assert.ok(!savedWithStart(), sharing)
  }
})

test('a stopped server set to the Tailscale address is not started and nothing is shared', async () => {
  saved({ port: 4321, bindInterface: 'tailscale' })
  serverAnswers(false)
  appAnswers('shared')
  const reply = await allowSharing()
  assert.deepEqual(bridge.order('remote_start_server', 'settings_save'), [])
  assert.deepEqual(bridge.of('bac_dashboard').map(call => call.args), [{ op: 'status' }])
  assert.equal(reply.sharing, 'off')
  assert.equal(reply.notice, 'shareTailscale')
  assert.equal(presentation(reply).notice, 'dashboard.shareTailscale')
  assert.equal(settingsStore.getSettings().remoteServerAutoStart, false)
})

test('a start that fails or throws ends there with its own notice', async () => {
  for (const start of [() => ({ error: 'Address in use (os error 98) private detail' }), () => { throw new Error('private') }]) {
    saved({ port: 4321, bindInterface: 'all' })
    serverAnswers(false)
    bridge.answer('remote_start_server', start)
    appAnswers('shared')
    const reply = await allowSharing()
    assert.deepEqual(bridge.of('remote_start_server').length, 1)
    assert.deepEqual(bridge.of('bac_dashboard').map(call => call.args), [{ op: 'status' }])
    assert.deepEqual(bridge.order('settings_save'), [])
    assert.equal(reply.sharing, 'off')
    assert.equal(reply.notice, 'shareNotStarted')
    assert.equal(presentation(reply).notice, 'dashboard.shareNotStarted')
    assert.ok(!JSON.stringify(reply).includes('private'))
  }
  // A server whose status cannot be read is started like a stopped one.
  saved({ port: 4321, bindInterface: 'all' })
  serverAnswers(false)
  bridge.answer('remote_server_status', () => { throw new Error('private') })
  assert.deepEqual(await allowSharing(), shared)
  assert.deepEqual(bridge.order('remote_start_server', 'bac_dashboard'), ['remote_start_server', 'bac_dashboard'])
})

test('the notices of a refused sharing are the page\'s own and never accepted from the app', async () => {
  for (const notice of ['shareTailscale', 'shareNotStarted']) {
    bridge.forget()
    bridge.answer('bac_dashboard', { ...ready, notice })
    assert.equal((await dashboard('status')).notice, 'failed')
  }
  const english = locale('en')
  assert.match(english.shareTailscale, /Tailscale/)
  assert.match(english.shareTailscale, /Settings → Remote, choose localhost or All interfaces/)
  assert.match(english.shareNotStarted, /could not be started/)
  assert.match(english.shareNotStarted, /another program may be using its port/i)
  assert.match(english.shareNotStarted, /Settings → Remote/)
  const chinese = locale('zh-TW')
  assert.match(chinese.shareTailscale, /Tailscale/)
  assert.match(chinese.shareTailscale, /「設定 → 遠端」選擇 localhost 或 All interfaces/)
  assert.match(chinese.shareNotStarted, /無法啟動/)
  assert.match(chinese.shareNotStarted, /「設定 → 遠端」/)
})

test('stopping the sharing asks for nothing else and changes no setting', async () => {
  bridge.forget()
  serverAnswers(true)
  bridge.answer('bac_dashboard', ready)
  assert.deepEqual(await stopSharing(), ready)
  assert.deepEqual(bridge.calls, [{ cmd: 'bac_dashboard', args: { op: 'unshare' } }])
})
