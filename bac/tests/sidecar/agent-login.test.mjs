// Only scripted CLI processes. No provider contact, tokens, or real credentials.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { __setAgentLauncherForTests } from '../../../node-sidecar/src/bac/agents.mjs'
import { authStatus, challenge, createAgentLogins } from '../../../node-sidecar/src/bac/agent-login.mjs'

const poll = async (login, params, wanted) => {
  for (let i = 0; i < 200; i++) {
    const result = await login({ ...params, action: 'poll' })
    if (result.state === wanted) return result
    if (result.state !== 'pending' && result.state !== 'device') assert.fail('unexpected state: ' + result.state)
    await sleep(15)
  }
  assert.fail('no response: ' + wanted)
}

test('status reports explicit evidence only, including zero exit Grok sign-in prompts', () => {
  assert.equal(authStatus('agy', 0, ''), 'signedIn')
  assert.equal(authStatus('agy', 1, ''), 'signedOut')
  assert.equal(authStatus('agy', 2, 'network error'), 'unknown')
  assert.equal(authStatus('grok', 0, 'Available models:'), 'signedIn')
  assert.equal(authStatus('grok', 0, 'Not authenticated. Run grok login'), 'signedOut')
  assert.equal(authStatus('grok', 0, 'server down'), 'unknown')
  assert.equal(authStatus('grok', 1, 'Default model: fallback'), 'unknown')
})

test('only complete provider HTTPS links and a bounded display code are extracted', () => {
  for (const url of ['http://accounts.google.com/auth', 'https://accounts.google.com.example/', 'https://somebody@accounts.google.com/', 'https://accounts.google.com:4443/', 'https://accounts.x.ai/']) {
    assert.equal(challenge('agy', url + '\n'), null)
  }
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?state=example&scope=a%20b'
  assert.equal(challenge('agy', url), null)
  assert.deepEqual(challenge('agy', '\x1b[33m' + url + '\x1b[0m\nCLI diagnostic'), { state: 'authorization', url })
  assert.equal(challenge('grok', 'https://accounts.x.ai/device\n'), null)
  const device = 'https://accounts.x.ai/device?user_code=ABCD-1234'
  assert.deepEqual(challenge('grok', device + '\n'), { state: 'device', code: 'ABCD-1234', url: device })
})

test('the host launches only the CLI of the selected agent with fixed arguments', { skip: process.platform === 'win32' }, async t => {
  const folder = mkdtempSync(join(tmpdir(), 'agent-login-'))
  const program = join(folder, 'fixture with spaces')
  writeFileSync(program, `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ')
if (args === 'login --status') process.exit(0)
if (args === 'models') { console.log('Available models:'); process.exit(0) }
if (args === 'login --no-browser') {
  process.stderr.write('Private diagnostic\\nhttps://accounts.google.com/o/oauth2/v2/')
  setTimeout(() => process.stderr.write('auth?state=test\\n'), 10)
  process.stdin.on('data', code => process.exit(code.toString() === '4/example-code\\n' ? 0 : 1))
} else if (args === 'login --device-auth') {
  console.log('Go to https://accounts.x.ai/device')
  console.log('Enter code: ABCD-1234')
  setTimeout(() => process.exit(0), 300)
} else process.exit(1)
`, { mode: 0o700 })
  for (const id of ['agy', 'grok']) __setAgentLauncherForTests(id, { command: program, args: ['ignored'] })
  const login = createAgentLogins({ startMs: 3000, loginMs: 3000 })
  t.after(() => {
    for (const id of ['agy', 'grok']) __setAgentLauncherForTests(id, null)
    rmSync(folder, { recursive: true, force: true })
  })
  assert.deepEqual(await login({ agentId: 'gemini', action: 'start' }), { state: 'unsupported' })
  const agy = { agentId: 'agy' }
  assert.deepEqual(await login({ ...agy, action: 'status' }), { state: 'signedIn' })
  agy.loginId = (await login({ ...agy, action: 'start' })).loginId
  assert.ok(agy.loginId)
  assert.deepEqual(await login({ ...agy, action: 'start' }), { state: 'busy' })
  assert.deepEqual(await login({ ...agy, action: 'status' }), { state: 'busy' })
  assert.deepEqual(await login({ ...agy, action: 'cancel', loginId: 'stale' }), { state: 'expired' })
  const prompt = await poll(login, agy, 'authorization')
  assert.deepEqual(prompt, { state: 'authorization', url: 'https://accounts.google.com/o/oauth2/v2/auth?state=test' })
  assert.deepEqual(await login({ ...agy, action: 'submit', code: 'two\nlines' }), { state: 'failed' })
  assert.deepEqual(await login({ ...agy, action: 'submit', code: '4/example-code' }), { state: 'pending' })
  assert.deepEqual(await login({ ...agy, action: 'submit', code: 'repeat' }), { state: 'failed' })
  await poll(login, agy, 'signedIn')
  const grok = { agentId: 'grok', loginId: (await login({ agentId: 'grok', action: 'start' })).loginId }
  assert.deepEqual(await poll(login, grok, 'device'), { state: 'device', url: 'https://accounts.x.ai/device', code: 'ABCD-1234' })
  assert.deepEqual(await login({ ...grok, action: 'submit', code: 'never' }), { state: 'failed' })
  await poll(login, grok, 'signedIn')
})

test('missing, failed and slow CLIs never leak diagnostics or falsely confirm login', async () => {
  const params = { agentId: 'agy', action: 'start' }
  const missing = createAgentLogins({ run: () => null })
  assert.deepEqual(await missing(params), { state: 'missing' })
  const run = script => spawn(process.execPath, ['-e', script], { stdio: 'pipe' })
  const silent = createAgentLogins({ run: () => run('setInterval(()=>{},1000)'), statusMs: 100, startMs: 100 })
  assert.deepEqual(await silent({ ...params, action: 'status' }), { state: 'unknown' })
  await poll(silent, { ...params, ...await silent(params) }, 'failed')
  const failed = createAgentLogins({ run: () => run('console.error("private");process.exit(1)') })
  await poll(failed, { ...params, ...await failed(params) }, 'failed')
  const verify = createAgentLogins({ run: (_id, action) => run(action === 'status' ? 'process.exit(1)' : '') })
  await poll(verify, { ...params, ...await verify(params) }, 'failed')
})

test('timed out, cancelled or superseded login handles cannot submit or cancel a later login', async () => {
  const login = createAgentLogins({
    run: () => spawn(process.execPath, ['-e', "console.log('https://accounts.google.com/test');setInterval(()=>{},1000)"]),
    loginMs: 150,
  })
  const params = { agentId: 'agy', action: 'start' }
  const first = await login(params)
  assert.deepEqual(await login({ ...params, action: 'cancel', loginId: first.loginId }), { state: 'cancelled' })
  const second = await login(params)
  assert.notEqual(second.loginId, first.loginId)
  assert.deepEqual(await login({ ...params, action: 'submit', loginId: first.loginId, code: 'x' }), { state: 'expired' })
  const active = { ...params, loginId: second.loginId }
  await poll(login, active, 'authorization')
  await sleep(220)
  assert.deepEqual(await login({ ...active, action: 'poll' }), { state: 'expired' })
})

test('one shared retry after a Grok negative gives refresh time to settle without starting login', async () => {
  let reads = 0
  const steps = []
  const login = createAgentLogins({
    run: (id, action) => {
      steps.push([id, action, Date.now()])
      const message = ++reads === 2 ? 'Available models:' : 'Not authenticated'
      return spawn(process.execPath, ['-e', 'console.log(' + JSON.stringify(message) + ')'])
    },
  })
  const params = { agentId: 'grok', action: 'status' }
  const first = login(params)
  await sleep(150)
  const second = login(params)
  assert.deepEqual(await login({ ...params, action: 'start' }), { state: 'busy' })
  assert.deepEqual(await first, { state: 'signedIn' })
  assert.deepEqual(await second, { state: 'signedIn' })
  assert.equal(reads, 2)
  assert.ok(steps[1][2] - steps[0][2] >= 480)
  assert.deepEqual(await login(params), { state: 'signedOut' })
  assert.equal(reads, 4)
  assert.ok(steps.every(([id, action]) => id === 'grok' && action === 'status'))
})
