// The turn of a prompt handed to Claude, as the sidecar's `bac:claude.turn` names it: one record
// per prompt handed to the SDK, ended by the first terminal of its session after that, kept in
// memory only. The SDK is a fake in this process; no Claude program is started or looked for.

import * as assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { call, closeAll, event, eventsOf, mark, named, root } from './harness.mjs'

const sidecar = await import('../../../node-sidecar/src/server.mjs')
// A send resolves the path of the Claude program before it asks the SDK; the fake SDK starts none,
// so no program is looked for or installed.
process.env.BAT_SIDECAR_CLAUDE_BIN = join(root, 'no-claude-in-tests')
const turns = () => import('../../../node-sidecar/src/bac/claude-turns.mjs')

const startedSessions = []
after(async () => {
  for (const sessionId of startedSessions) await call('claude.stopSession', { sessionId })
  sidecar.__setSdkOverrideForTests(undefined)
  await closeAll()
})

const SDK_SESSION = 'fake-sdk-session-0001'
const TURN_ID = /^batp-[0-9a-f]{32}$/

const init = () => ({ type: 'system', subtype: 'init', session_id: SDK_SESSION, model: 'claude-fake', permissionMode: 'default' })
const assistant = (text) => ({ type: 'assistant', session_id: SDK_SESSION, message: { id: `msg-${text}`, role: 'assistant', content: [{ type: 'text', text }] } })
const success = (text) => ({ type: 'result', subtype: 'success', is_error: false, session_id: SDK_SESSION, result: text, stop_reason: 'end_turn', num_turns: 1, duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0 })
const failure = () => ({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: SDK_SESSION, errors: ['fake failure'], stop_reason: null, num_turns: 1, duration_ms: 1, duration_api_ms: 1, total_cost_usd: 0 })

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

// The SDK of the recorder of Claude endings: one query per live session, and every prompt handed
// to it runs `script` with what that turn can wait for. `index` counts the prompts of the whole
// fake, across the queries a session starts.
function fakeSdk(script) {
  let index = 0
  return {
    query({ prompt, options }) {
      let interrupted = false
      let waiting = []
      const generator = (async function* () {
        for await (const message of prompt) {
          interrupted = false
          yield* script({
            index: index++,
            message,
            interrupt: () => (interrupted ? Promise.resolve() : new Promise((resolve) => waiting.push(resolve))),
            abort: () => new Promise((_, reject) => {
              const signal = options?.abortController?.signal
              const fire = () => reject(new Error('Request was aborted.'))
              if (signal?.aborted) fire()
              else signal?.addEventListener('abort', fire, { once: true })
            }),
          })
        }
      })()
      generator.interrupt = async () => {
        interrupted = true
        const wake = waiting
        waiting = []
        for (const resolve of wake) resolve()
      }
      generator.initializationResult = async () => ({})
      return generator
    },
  }
}

let sessions = 0
// A started Claude session whose sends reach `sdk`.
async function claudeSession(sdk) {
  sidecar.__setSdkOverrideForTests(sdk)
  const sessionId = `claude-turn-${++sessions}`
  const cwd = join(root, sessionId)
  mkdirSync(cwd, { recursive: true })
  const answer = await call('claude.startSession', { sessionId, options: { cwd } })
  assert.equal(answer.ok, true, JSON.stringify(answer))
  startedSessions.push(sessionId)
  return { sessionId, cwd }
}

const turnOf = (sessionId, clientMessageId) => call('bac:claude.turn', { sessionId, clientMessageId })
const send = (sessionId, clientMessageId, prompt = 'work') => call('claude.sendMessage', { sessionId, prompt, clientMessageId })
const terminals = (sessionId, from) => named(eventsOf(sessionId, from), 'claude:turn-end').map((params) => params.payload)

// Waits until the session has sent `count` terminals from `from` on.
async function terminalsUntil(sessionId, from, count) {
  await event(sessionId, 'claude:turn-end', { from, where: () => terminals(sessionId, from).length >= count })
  return terminals(sessionId, from)
}

// Lets the sidecar finish what a turn does after its terminal (the queue, the finally blocks).
async function settled() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

function openTurn(answer) {
  assert.deepEqual(Object.keys(answer).sort(), ['state', 'turnId'])
  assert.equal(answer.state, 'open')
  assert.match(answer.turnId, TURN_ID)
  return answer.turnId
}

test('a completed turn is named at its handoff and ended by its terminal', async () => {
  const release = deferred()
  const { sessionId } = await claudeSession(fakeSdk(async function* () {
    yield init()
    await release.promise
    yield assistant('done')
    yield success('done')
  }))
  assert.deepEqual(await turnOf(sessionId, 'op-success'), { state: 'unknown' })
  const from = mark()
  const answer = await send(sessionId, 'op-success')
  assert.deepEqual(answer, { ok: true, accepted: true, queued: false })
  const turnId = openTurn(await turnOf(sessionId, 'op-success'))
  release.resolve()
  const [end] = await terminalsUntil(sessionId, from, 1)
  assert.deepEqual(await turnOf(sessionId, 'op-success'), { state: 'ended', turnId, reason: 'completed', sdkSessionId: SDK_SESSION })
  // Reading again names the same turn.
  assert.deepEqual(await turnOf(sessionId, 'op-success'), { state: 'ended', turnId, reason: 'completed', sdkSessionId: SDK_SESSION })
  // The upstream events are what they were: the terminal has its own fields and no event names the turn.
  assert.deepEqual(end, { reason: 'completed', result: 'done', sdkSessionId: SDK_SESSION })
  assert.equal(JSON.stringify(eventsOf(sessionId, from)).includes(turnId), false)
  // Another session does not see the record.
  assert.deepEqual(await turnOf(`${sessionId}-other`, 'op-success'), { state: 'unknown' })
})

test('an error result ends the turn as an error without an SDK session', async () => {
  const { sessionId } = await claudeSession(fakeSdk(async function* () {
    yield init()
    yield failure()
  }))
  const from = mark()
  await send(sessionId, 'op-error')
  const [end] = await terminalsUntil(sessionId, from, 1)
  assert.deepEqual(end, { reason: 'error' })
  const record = await turnOf(sessionId, 'op-error')
  assert.match(record.turnId, TURN_ID)
  assert.deepEqual(record, { state: 'ended', turnId: record.turnId, reason: 'error', sdkSessionId: null })
})

test('a hard abort ends the turn once and its second terminal changes nothing', async () => {
  const started = deferred()
  const { sessionId } = await claudeSession(fakeSdk(async function* (turn) {
    if (turn.index === 0) {
      yield init()
      started.resolve()
      await turn.abort()
    } else {
      yield init()
      yield success('after')
    }
  }))
  const before = (await turns()).__claudeTurnsForTests().size()
  const from = mark()
  await send(sessionId, 'op-abort')
  await started.promise
  const turnId = openTurn(await turnOf(sessionId, 'op-abort'))
  assert.deepEqual(await call('claude.abortSession', { sessionId }), { ok: true })
  assert.deepEqual(await terminalsUntil(sessionId, from, 2), [{ reason: 'aborted' }, { reason: 'aborted' }])
  await settled()
  assert.deepEqual(await turnOf(sessionId, 'op-abort'), { state: 'ended', turnId, reason: 'aborted', sdkSessionId: null })
  assert.equal((await turns()).__claudeTurnsForTests().size(), before + 1)
  // The next prompt has its own turn, ended by its own terminal only.
  const next = mark()
  await send(sessionId, 'op-after-abort')
  await terminalsUntil(sessionId, next, 1)
  const record = await turnOf(sessionId, 'op-after-abort')
  assert.notEqual(record.turnId, turnId)
  assert.deepEqual(record, { state: 'ended', turnId: record.turnId, reason: 'completed', sdkSessionId: SDK_SESSION })
  assert.deepEqual(await turnOf(sessionId, 'op-abort'), { state: 'ended', turnId, reason: 'aborted', sdkSessionId: null })
})

test('two queued prompts are two turns, ended in the order they were handed over', async () => {
  const started = deferred()
  const release = deferred()
  const { sessionId } = await claudeSession(fakeSdk(async function* (turn) {
    if (turn.index === 0) {
      yield init()
      started.resolve()
      await release.promise
      yield success('first')
    } else {
      yield failure()
    }
  }))
  const from = mark()
  await send(sessionId, 'op-first')
  await started.promise
  const second = send(sessionId, 'op-second', 'second')
  // Waiting in line is not a handoff.
  const first = openTurn(await turnOf(sessionId, 'op-first'))
  assert.deepEqual(await turnOf(sessionId, 'op-second'), { state: 'unknown' })
  release.resolve()
  assert.deepEqual(await second, { ok: true, accepted: true, queued: true })
  assert.deepEqual(await terminalsUntil(sessionId, from, 2), [{ reason: 'completed', result: 'first', sdkSessionId: SDK_SESSION }, { reason: 'error' }])
  assert.deepEqual(await turnOf(sessionId, 'op-first'), { state: 'ended', turnId: first, reason: 'completed', sdkSessionId: SDK_SESSION })
  const record = await turnOf(sessionId, 'op-second')
  assert.notEqual(record.turnId, first)
  assert.deepEqual(record, { state: 'ended', turnId: record.turnId, reason: 'error', sdkSessionId: null })
})

test('a queued prompt that is cancelled is never named; the turn before it ends interrupted', async () => {
  const started = deferred()
  const { sessionId } = await claudeSession(fakeSdk(async function* (turn) {
    yield init()
    started.resolve()
    await turn.interrupt()
    yield failure()
  }))
  const from = mark()
  await send(sessionId, 'op-interrupted')
  await started.promise
  const queued = send(sessionId, 'op-cancelled', 'second')
  const turnId = openTurn(await turnOf(sessionId, 'op-interrupted'))
  assert.deepEqual(await call('claude.interruptTurn', { sessionId }), { ok: true })
  assert.deepEqual(await queued, { ok: false, cancelled: true })
  assert.deepEqual(await terminalsUntil(sessionId, from, 1), [{ reason: 'interrupted', sdkSessionId: SDK_SESSION }])
  await settled()
  assert.deepEqual(await turnOf(sessionId, 'op-interrupted'), { state: 'ended', turnId, reason: 'interrupted', sdkSessionId: SDK_SESSION })
  assert.deepEqual(await turnOf(sessionId, 'op-cancelled'), { state: 'unknown' })
  assert.deepEqual(terminals(sessionId, from).length, 1)
})

test('a turn stopped or reset without a terminal stays open, also when the session starts again', async () => {
  for (const method of ['claude.stopSession', 'claude.resetSession']) {
    const started = deferred()
    const { sessionId, cwd } = await claudeSession(fakeSdk(async function* (turn) {
      yield init()
      if (turn.index === 0) {
        started.resolve()
        await turn.abort()
      } else {
        yield success('again')
      }
    }))
    const from = mark()
    await send(sessionId, 'op-ended-without-terminal')
    await started.promise
    const turnId = openTurn(await turnOf(sessionId, 'op-ended-without-terminal'))
    await call(method, { sessionId })
    await settled()
    assert.deepEqual(await turnOf(sessionId, 'op-ended-without-terminal'), { state: 'open', turnId }, method)
    // The same session started again: its next terminal ends its own turn, never the old one.
    assert.equal((await call('claude.startSession', { sessionId, options: { cwd } })).ok, true)
    await send(sessionId, 'op-next')
    assert.deepEqual(await terminalsUntil(sessionId, from, 1), [{ reason: 'completed', result: 'again', sdkSessionId: SDK_SESSION }], method)
    await settled()
    assert.deepEqual(await turnOf(sessionId, 'op-ended-without-terminal'), { state: 'open', turnId }, method)
    const next = await turnOf(sessionId, 'op-next')
    assert.deepEqual(next, { state: 'ended', turnId: next.turnId, reason: 'completed', sdkSessionId: SDK_SESSION }, method)
    assert.equal(terminals(sessionId, from).length, 1, method)
  }
})

test('a prompt that fails before the handoff is never named', async () => {
  const { sessionId } = await claudeSession({ query() { throw new Error('fake spawn failure') } })
  const from = mark()
  const answer = await send(sessionId, 'op-failed')
  assert.equal(answer.ok, false)
  assert.match(answer.error, /fake spawn failure/)
  assert.deepEqual(await terminalsUntil(sessionId, from, 1), [{ reason: 'error' }])
  assert.deepEqual(await turnOf(sessionId, 'op-failed'), { state: 'unknown' })
})

test('the reply without an SDK is never named', async () => {
  const { sessionId } = await claudeSession(null)
  const from = mark()
  assert.deepEqual(await send(sessionId, 'op-stub'), { ok: true, stub: true })
  assert.deepEqual(await terminalsUntil(sessionId, from, 1), [{ reason: 'completed', result: '(stub)' }])
  assert.deepEqual(await turnOf(sessionId, 'op-stub'), { state: 'unknown' })
})

test('a repeated client message identifier names one turn, and a send without one names none', async () => {
  const { sessionId } = await claudeSession(fakeSdk(async function* () {
    yield init()
    yield success('done')
  }))
  const records = (await turns()).__claudeTurnsForTests()
  const from = mark()
  await send(sessionId, 'op-once')
  await terminalsUntil(sessionId, from, 1)
  await settled()
  const first = await turnOf(sessionId, 'op-once')
  assert.equal(first.state, 'ended')
  const size = records.size()
  const again = mark()
  const duplicate = await send(sessionId, 'op-once')
  assert.equal(duplicate.duplicate, true)
  await settled()
  assert.deepEqual(terminals(sessionId, again), [])
  assert.deepEqual(await turnOf(sessionId, 'op-once'), first)
  assert.equal(records.size(), size)
  // Without a client message identifier the prompt runs and nothing is recorded.
  const plain = mark()
  assert.deepEqual(await call('claude.sendMessage', { sessionId, prompt: 'no identifier' }), { ok: true, accepted: true, queued: false })
  await terminalsUntil(sessionId, plain, 1)
  await settled()
  assert.equal(records.size(), size)
})

test('an ended record outlives the replay of its terminal and then answers unknown', async () => {
  const { REPLAY_RETENTION_MS, ENDED_LIFETIME_MS, OPEN_LIFETIME_MS, __setClaudeTurnClockForTests } = await turns()
  // The host keeps a terminal for ten minutes (bat-remote-protocol session_replay RETENTION_MS).
  assert.equal(REPLAY_RETENTION_MS, 10 * 60 * 1000)
  assert.ok(ENDED_LIFETIME_MS >= REPLAY_RETENTION_MS)
  assert.ok(OPEN_LIFETIME_MS > ENDED_LIFETIME_MS)
  let now = 1_000_000
  const restore = __setClaudeTurnClockForTests(() => now)
  try {
    const { sessionId } = await claudeSession(fakeSdk(async function* () {
      yield init()
      yield success('done')
    }))
    const from = mark()
    await send(sessionId, 'op-expiring')
    await terminalsUntil(sessionId, from, 1)
    const ended = await turnOf(sessionId, 'op-expiring')
    assert.equal(ended.state, 'ended')
    now += ENDED_LIFETIME_MS
    assert.deepEqual(await turnOf(sessionId, 'op-expiring'), ended)
    now += 1
    assert.deepEqual(await turnOf(sessionId, 'op-expiring'), { state: 'unknown' })
  } finally {
    restore()
  }
})

// The records without the sidecar: a session object stands for a running Claude session, and the
// clock is the test's.
async function store() {
  const { createClaudeTurns } = await turns()
  const clock = { now: 0 }
  const current = new Map()
  const records = createClaudeTurns({ now: () => clock.now, current: (sessionId) => current.get(sessionId) })
  const session = (sessionId) => {
    const object = {}
    current.set(sessionId, object)
    return object
  }
  const terminal = (sessionId, payload) => records.observe('claude:turn-end', { sessionId, payload })
  const state = (sessionId, clientMessageId) => records.turn({ sessionId, clientMessageId }).state
  return { records, clock, current, session, terminal, state }
}

test('only a terminal of the running session ends its oldest open turn', async () => {
  const { records, session, terminal, state, current } = await store()
  const s = session('s')
  records.handedOff(s, { sessionId: 's', clientMessageId: 'a' })
  records.handedOff(s, { sessionId: 's', clientMessageId: 'b' })
  // Other events, other sessions and malformed events end nothing.
  records.observe('claude:status', { sessionId: 's', payload: { reason: 'completed' } })
  records.observe('claude:turn-end', null)
  records.observe('claude:turn-end', { sessionId: 7 })
  terminal('t', { reason: 'completed' })
  assert.deepEqual([state('s', 'a'), state('s', 'b')], ['open', 'open'])
  terminal('s', { reason: 'aborted' })
  terminal('s', { reason: 'completed', sdkSessionId: 'x' })
  assert.deepEqual(records.turn({ sessionId: 's', clientMessageId: 'a' }).reason, 'aborted')
  assert.deepEqual(records.turn({ sessionId: 's', clientMessageId: 'b' }).sdkSessionId, 'x')
  // A terminal while nothing is open changes nothing.
  const before = JSON.stringify([records.turn({ sessionId: 's', clientMessageId: 'a' }), records.turn({ sessionId: 's', clientMessageId: 'b' })])
  terminal('s', { reason: 'error' })
  assert.equal(JSON.stringify([records.turn({ sessionId: 's', clientMessageId: 'a' }), records.turn({ sessionId: 's', clientMessageId: 'b' })]), before)
  // A turn of a session object that is gone never ends, whatever the session sends later.
  records.handedOff(s, { sessionId: 's', clientMessageId: 'c' })
  session('s')
  terminal('s', { reason: 'completed' })
  assert.equal(state('s', 'c'), 'open')
  current.delete('s')
  terminal('s', { reason: 'completed' })
  assert.equal(state('s', 'c'), 'open')
  // The first handoff of an identifier keeps it; identifiers outside the host's grammar and
  // sends without one are not recorded.
  const t = session('t')
  records.handedOff(t, { sessionId: 't', clientMessageId: 'c' })
  const named = records.turn({ sessionId: 't', clientMessageId: 'c' })
  records.handedOff(t, { sessionId: 't', clientMessageId: 'c' })
  assert.deepEqual(records.turn({ sessionId: 't', clientMessageId: 'c' }), named)
  const size = records.size()
  for (const params of [{ sessionId: 't' }, { sessionId: 't', clientMessageId: '' }, { sessionId: 't', clientMessageId: '   ' },
    { sessionId: 't', clientMessageId: 'a b' }, { sessionId: 't', clientMessageId: 'x'.repeat(129) }, { sessionId: 'a/b', clientMessageId: 'c' }, null]) {
    records.handedOff(t, params)
  }
  assert.equal(records.size(), size)
  assert.equal(records.turn({ sessionId: 't', clientMessageId: 'x'.repeat(128) }).state, 'unknown')
  for (const params of [null, {}, { sessionId: 't' }, { sessionId: 't', clientMessageId: 7 }]) {
    assert.deepEqual(records.turn(params), { state: 'unknown' })
  }
})

test('records expire on the injected clock', async () => {
  const { ENDED_LIFETIME_MS, OPEN_LIFETIME_MS } = await turns()
  const { records, clock, session, terminal, state } = await store()
  const s = session('s')
  clock.now = 100
  records.handedOff(s, { sessionId: 's', clientMessageId: 'ended' })
  clock.now = 200
  terminal('s', { reason: 'completed', sdkSessionId: 'sdk' })
  records.handedOff(s, { sessionId: 's', clientMessageId: 'open' })
  clock.now = 200 + ENDED_LIFETIME_MS
  assert.deepEqual([state('s', 'ended'), state('s', 'open')], ['ended', 'open'])
  clock.now += 1
  assert.deepEqual([state('s', 'ended'), state('s', 'open')], ['unknown', 'open'])
  clock.now = 200 + OPEN_LIFETIME_MS
  assert.equal(state('s', 'open'), 'open')
  clock.now += 1
  assert.equal(state('s', 'open'), 'unknown')
  // An expired open turn is not ended by a later terminal: that ends nothing.
  terminal('s', { reason: 'completed' })
  assert.equal(records.size(), 0)
})

test('a session keeps its newest records and gives up the oldest ended one first', async () => {
  const { SESSION_RECORDS } = await turns()
  assert.equal(SESSION_RECORDS, 256)
  const { records, clock, session, terminal, state } = await store()
  const s = session('s')
  for (let i = 0; i < SESSION_RECORDS; i++) {
    clock.now = i
    records.handedOff(s, { sessionId: 's', clientMessageId: `m${i}` })
  }
  for (let i = 0; i < 3; i++) terminal('s', { reason: 'completed' })
  records.handedOff(s, { sessionId: 's', clientMessageId: 'over-1' })
  assert.deepEqual(['m0', 'm1', 'm2', 'm3', 'over-1'].map((id) => state('s', id)), ['unknown', 'ended', 'ended', 'open', 'open'])
  assert.equal(records.size(), SESSION_RECORDS)
  // With nothing ended left, the oldest open record goes.
  terminal('t', { reason: 'completed' })
  const t = session('t')
  for (let i = 0; i < SESSION_RECORDS + 1; i++) records.handedOff(t, { sessionId: 't', clientMessageId: `n${i}` })
  assert.deepEqual(['n0', 'n1', `n${SESSION_RECORDS}`].map((id) => state('t', id)), ['unknown', 'open', 'open'])
  assert.equal(records.size(), 2 * SESSION_RECORDS)
})

test('all sessions together keep a bounded number of records, the oldest ended going first', async () => {
  const { RECORDS, SESSION_RECORDS } = await turns()
  assert.equal(RECORDS, 8192)
  const { records, clock, session, terminal, state } = await store()
  const sessionsNeeded = RECORDS / SESSION_RECORDS
  const owners = []
  clock.now = 0
  for (let n = 0; n < sessionsNeeded; n++) {
    owners.push(session(`s${n}`))
    for (let i = 0; i < SESSION_RECORDS; i++) records.handedOff(owners[n], { sessionId: `s${n}`, clientMessageId: `m${i}` })
  }
  assert.equal(records.size(), RECORDS)
  // s1's first turn ends before s0's: s1 holds the oldest ended record although s0 handed over first.
  clock.now = 10
  terminal('s1', { reason: 'completed' })
  clock.now = 20
  terminal('s0', { reason: 'completed' })
  const extra = session('extra')
  records.handedOff(extra, { sessionId: 'extra', clientMessageId: 'e1' })
  assert.deepEqual([state('s1', 'm0'), state('s0', 'm0'), state('extra', 'e1')], ['unknown', 'ended', 'open'])
  records.handedOff(extra, { sessionId: 'extra', clientMessageId: 'e2' })
  assert.deepEqual([state('s0', 'm0'), state('s0', 'm1'), state('extra', 'e2')], ['unknown', 'open', 'open'])
  // Then the oldest open record of all.
  records.handedOff(extra, { sessionId: 'extra', clientMessageId: 'e3' })
  assert.deepEqual([state('s0', 'm1'), state('s0', 'm2'), state('extra', 'e3')], ['unknown', 'open', 'open'])
  assert.equal(records.size(), RECORDS)
})
