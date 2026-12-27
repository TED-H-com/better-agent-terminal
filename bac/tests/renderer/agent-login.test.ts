import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { loginResult, startLogin, statusOf } from '../../../renderer/src/bac/agent-login.ts'

test('status comes from the selected account, preserving unknown, busy and missing states', () => {
  assert.equal(statusOf('claude', { loggedIn: false }), 'signedOut')
  assert.equal(statusOf('claude', { authenticated: true }), 'signedIn')
  assert.equal(statusOf('claude', null), 'unknown')
  assert.equal(statusOf('codex', { accounts: [{ authenticated: true, active: false }] }), 'signedOut')
  assert.equal(statusOf('codex', { accounts: [{ active: true, authenticated: true, needsLogin: true }] }), 'signedOut')
  assert.equal(statusOf('codex', { activeAccountId: 'current', accounts: [{ id: 'current', authenticated: true }] }), 'signedIn')
  const home = { activeCodexHome: 'A', accounts: [{ codexHome: 'A', authenticated: true, unified: false }] }
  assert.equal(statusOf('codex', home), 'signedIn')
  home.accounts[0].unified = true
  assert.equal(statusOf('codex', home), 'signedOut')
  for (const state of ['signedIn', 'signedOut', 'busy', 'missing', 'unsupported']) assert.equal(statusOf('agy', { state }), state)
  assert.equal(statusOf('grok', { state: 'partial' }), 'unknown')
})

test('a compromised or outdated remote reply cannot supply arbitrary external links or display data', () => {
  const agy = { state: 'authorization', url: 'https://accounts.google.com/auth' }
  assert.deepEqual(loginResult('agy', { ...agy, private: 'ignored' }), agy)
  for (const url of ['javascript:void(0)', 'file:///tmp/', 'https://accounts.google.com.invalid/', 'https://user@accounts.google.com/', 'http://accounts.google.com/', 'https://accounts.x.ai/device']) {
    assert.deepEqual(loginResult('agy', { ...agy, url }), { state: 'failed' })
  }
  const grok = { state: 'device', code: 'ABCD-EFGH', url: 'https://accounts.x.ai/device' }
  assert.deepEqual(loginResult('grok', grok), grok)
  assert.deepEqual(loginResult('grok', { ...grok, code: 'extra\ninformation' }), { state: 'failed' })
  assert.deepEqual(loginResult('agy', grok), { state: 'failed' })
  assert.deepEqual(loginResult('grok', { state: 'error', error: 'private' }), { state: 'failed' })
})

test('cancel before the handle arrives releases the request exactly once without showing it', async () => {
  const actions: unknown[] = []
  const attempt = startLogin('grok', async request => {
    actions.push(request)
    return { state: 'pending', loginId: 'first' }
  }, () => assert.fail('the window is gone'))
  attempt.cancel()
  attempt.cancel()
  await sleep(0)
  assert.deepEqual(actions, [
    { agentId: 'grok', action: 'start' },
    { agentId: 'grok', action: 'cancel', loginId: 'first' },
  ])
})

test('paste-back is single-use and a stale poll cannot overwrite a successful login', async () => {
  let poll = 0
  let resume!: (value: unknown) => void
  const held = new Promise(resolve => { resume = resolve })
  const actions: string[] = []
  const observed: string[] = []
  const attempt = startLogin('agy', async request => {
    actions.push(request.action)
    if (request.action === 'start') return { state: 'pending', loginId: 'first' }
    if (request.action === 'poll') {
      if (++poll > 1) return held
      return { state: 'authorization', url: 'https://accounts.google.com/auth' }
    }
    if (request.action === 'submit') {
      assert.equal(request.code, '4/example')
      return { state: 'signedIn' }
    }
    return { state: 'cancelled' }
  }, result => observed.push(result.state), 2)
  for (let i = 0; i < 100 && poll < 2; i++) await sleep(5)
  attempt.submit('line\nbreak')
  attempt.submit('4/example')
  attempt.submit('second')
  resume({ state: 'failed' })
  await sleep(10)
  attempt.cancel()
  assert.deepEqual(actions, ['start', 'poll', 'poll', 'submit'])
  assert.deepEqual(observed, ['pending', 'authorization', 'pending', 'signedIn'])
})

test('lost host after start ends polling, asks to cancel and reveals no diagnostics', async () => {
  const actions: string[] = []
  const observed: unknown[] = []
  startLogin('grok', async ({ action }) => {
    actions.push(action)
    if (action === 'start') return { state: 'pending', loginId: 'first' }
    throw new Error('private')
  }, reply => observed.push(reply), 3)
  for (let i = 0; i < 100 && observed.length < 2; i++) await sleep(5)
  assert.deepEqual(actions, ['start', 'poll', 'cancel'])
  assert.deepEqual(observed[observed.length - 1], { state: 'failed' })
})
