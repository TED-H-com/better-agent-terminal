import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { bridge } from './bridge.ts'
import {
  allowSharing, dashboard, presentation, stopSharing, type DashboardReply,
} from '../../../renderer/src/bac/dashboard.ts'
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
  for (const sharing of ['off', 'shared', 'serverStopped', 'notLoopback', 'failed'] as const) {
    const view = presentation({ ...ready, sharing })
    assert.equal(view.sharing, 'dashboard.sharing' + sharing[0].toUpperCase() + sharing.slice(1))
    assert.ok(english[view.sharing.slice('dashboard.'.length)], view.sharing)
    seen.add(view.sharing)
    assert.equal(view.canShare, sharing !== 'shared')
    assert.equal(view.canUnshare, sharing !== 'off')
    // The central's own controls do not depend on the sharing.
    const { sharing: _s, canShare: _a, canUnshare: _b, ...rest } = view
    const { sharing: _t, canShare: _c, canUnshare: _d, ...base } = presentation(ready)
    assert.deepEqual(rest, base)
  }
  assert.equal(seen.size, 5)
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
      'sharingOff', 'sharingShared', 'sharingServerStopped', 'sharingNotLoopback', 'sharingFailed']) {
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
  assert.match(source, /onClick=\{\(\) => setConfirming\('share'\)\}>\{t\('dashboard\.share'\)\}/)
  assert.match(source, /className="dialog-btn cancel" onClick=\{\(\) => setConfirming\(null\)\}/)
})

test('allowing starts a stopped server the way Settings does, keeps a running one and then shares', async () => {
  settingsStore.setRemoteServerPort(4321)
  settingsStore.setRemoteServerBindInterface('all')
  settingsStore.setRemoteServerAutoStart(false)
  bridge.forget()
  serverAnswers(false)
  assert.deepEqual(await allowSharing(), shared)
  assert.equal(settingsStore.getSettings().remoteServerAutoStart, true)
  assert.deepEqual(bridge.order('remote_server_status', 'remote_start_server', 'bac_dashboard'),
    ['remote_server_status', 'remote_start_server', 'bac_dashboard'])
  assert.deepEqual(bridge.of('remote_start_server')[0].args, { options: { port: 4321, bindInterface: 'all' } })
  assert.deepEqual(bridge.of('bac_dashboard')[0].args, { op: 'share' })
  const saves = bridge.of('settings_save')
  const saved = JSON.parse(String(saves[saves.length - 1]?.args.data))
  assert.equal(saved.remoteServerAutoStart, true)
  assert.equal(saved.remoteServerPort, 4321)
  assert.equal(saved.remoteServerBindInterface, 'all')

  // A running server is never restarted and its interface and port stay.
  bridge.forget()
  serverAnswers(true)
  assert.deepEqual(await allowSharing(), shared)
  assert.deepEqual(bridge.order('remote_server_status', 'remote_start_server', 'remote_stop_server', 'bac_dashboard'),
    ['remote_server_status', 'bac_dashboard'])

  // The Settings panel's defaults when nothing was saved.
  const settings = settingsStore.getSettings()
  settings.remoteServerPort = undefined
  settings.remoteServerBindInterface = undefined
  bridge.forget()
  serverAnswers(false)
  await allowSharing()
  assert.deepEqual(bridge.of('remote_start_server')[0].args, { options: { port: 9876, bindInterface: 'localhost' } })

  // A server that cannot be asked or started still ends with the app's own answer.
  bridge.forget()
  bridge.answer('remote_server_status', () => { throw new Error('private') })
  bridge.answer('bac_dashboard', { ...ready, sharing: 'failed' })
  assert.equal((await allowSharing()).sharing, 'failed')
  assert.deepEqual(bridge.order('remote_start_server', 'bac_dashboard'), ['bac_dashboard'])
})

test('stopping the sharing asks for nothing else and changes no setting', async () => {
  bridge.forget()
  serverAnswers(true)
  bridge.answer('bac_dashboard', ready)
  assert.deepEqual(await stopSharing(), ready)
  assert.deepEqual(bridge.calls, [{ cmd: 'bac_dashboard', args: { op: 'unshare' } }])
})
