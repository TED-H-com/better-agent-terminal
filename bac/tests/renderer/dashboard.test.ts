import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { bridge } from './bridge.ts'
import { dashboard, presentation, type DashboardReply } from '../../../renderer/src/bac/dashboard.ts'

const ready: DashboardReply = {
  runtime: 'ready', version: '0.2.21', program: path.resolve('batc-managed-runtime'),
  central: 'running', window: true, notice: null,
}

test('every action sends just its name to the local desktop', async () => {
  bridge.forget()
  bridge.answer('bac_dashboard', ready)
  const names = ['status', 'choose', 'open', 'start', 'stop'] as const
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
  ]) {
    bridge.answer('bac_dashboard', value)
    assert.deepEqual(await dashboard('status'), {
      runtime: 'invalid', version: null, program: null, central: 'unknown', window: false, notice: 'failed',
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
    const unset = { runtime: 'unset', version: null, program: null, central: 'unknown', window: false, notice }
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
  for (const language of ['zh-TW', 'zh-CN', 'ja']) assert.deepEqual(keys(language), english)
})
