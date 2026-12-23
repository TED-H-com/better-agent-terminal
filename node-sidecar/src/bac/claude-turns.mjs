// The turn of a prompt handed to Claude, named for the host's `bac:claude-turn` channel.
//
// Claude's own events stay exactly as upstream sends them. A record is made where
// claude-send.mjs hands a prompt to the SDK (its hook claude-turn-handoff) and ended by the first
// 'claude:turn-end' event the sidecar sends for that session afterwards (the hook event-observers
// in lib/protocol.mjs). The SDK answers the prompts of a session in the order they were handed
// over, so that terminal belongs to the oldest open record. Records are kept in memory only.

import { randomBytes } from 'node:crypto'

import { eventObservers } from '../lib/protocol.mjs'
import { sessions } from '../lib/state.mjs'

// How long the host keeps a sent event for replay (`RETENTION_MS` in bat-remote-protocol's
// session_replay.rs). An ended record outlives its terminal there by a margin, so a client that
// has read the terminal can still read the record.
export const REPLAY_RETENTION_MS = 10 * 60 * 1000
export const ENDED_LIFETIME_MS = 15 * 60 * 1000
// A turn that has not ended a day after its handoff is taken for one that ended without a
// terminal (stop, reset); its record leaves memory then.
export const OPEN_LIFETIME_MS = 24 * 60 * 60 * 1000
// The sidecar recognizes the last 256 client message identifiers of a session as repeats
// (MAX_CLIENT_MESSAGE_REQUESTS in claude-send.mjs); a session keeps as many records.
export const SESSION_RECORDS = 256
// The host's replay keeps at most 20,000 events (MAX_EVENTS in session_replay.rs) and a turn
// handed to Claude puts at least three there (the `starting` and `waiting_for_api` status events
// before the handoff, and its terminal), so it never holds the terminals of more than 6,666 such
// turns. Every record is a few hundred bytes at most.
export const RECORDS = 8192

// Both identifiers in the host's `Id` grammar (`valid_id` in bac-host-contracts): a record that
// the channel can never ask for is not made, which also bounds the size of every record.
const ID = /^[A-Za-z0-9_.:-]{1,128}$/
const isId = (value) => typeof value === 'string' && ID.test(value)

// A record that a cap gives up before another: an ended one before an open one, the one that
// ended first, then the one that was handed over first.
function goesFirst(a, b) {
  if ((a.endedAt === null) !== (b.endedAt === null)) return a.endedAt !== null
  if (a.endedAt !== null && a.endedAt !== b.endedAt) return a.endedAt < b.endedAt
  return a.sequence < b.sequence
}

function oldest(records) {
  let pick = null
  for (const record of records) if (!pick || goesFirst(record, pick)) pick = record
  return pick
}

// `now` is the clock; `current` gives the session object that runs a session now.
export function createClaudeTurns({ now = Date.now, current = (sessionId) => sessions.get(sessionId) } = {}) {
  // sessionId → (clientMessageId → record), in the order of the handoffs.
  const bySession = new Map()
  // A number for each session object that handed a prompt over. A stop, a reset or a resume
  // replaces the object, so a terminal ends only a turn of the session object that runs now.
  const owners = new WeakMap()
  let nextOwner = 0
  let count = 0
  let sequence = 0
  let nextExpiry = Infinity

  const ownerOf = (session) => {
    if (!owners.has(session)) owners.set(session, ++nextOwner)
    return owners.get(session)
  }
  const expiresAt = (record) => (record.endedAt === null ? record.handedOffAt + OPEN_LIFETIME_MS : record.endedAt + ENDED_LIFETIME_MS)
  const track = (record) => { nextExpiry = Math.min(nextExpiry, expiresAt(record)) }

  function* all() {
    for (const records of bySession.values()) yield* records.values()
  }

  function remove(record) {
    const records = bySession.get(record.sessionId)
    if (!records?.delete(record.clientMessageId)) return
    count--
    if (!records.size) bySession.delete(record.sessionId)
  }

  // A record is kept up to and including the moment its lifetime ends.
  function expire(time) {
    if (!(time > nextExpiry)) return
    nextExpiry = Infinity
    for (const record of [...all()]) {
      if (time > expiresAt(record)) remove(record)
      else track(record)
    }
  }

  function handedOff(session, params) {
    const sessionId = params?.sessionId
    const clientMessageId = params?.clientMessageId
    if (!session || typeof session !== 'object' || !isId(sessionId) || !isId(clientMessageId)) return
    const time = now()
    expire(time)
    let records = bySession.get(sessionId)
    // The first handoff of an identifier keeps it.
    if (records?.has(clientMessageId)) return
    if (!records) bySession.set(sessionId, (records = new Map()))
    const record = {
      sessionId,
      clientMessageId,
      turnId: `batp-${randomBytes(16).toString('hex')}`,
      owner: ownerOf(session),
      sequence: ++sequence,
      handedOffAt: time,
      endedAt: null,
      reason: null,
      sdkSessionId: null,
    }
    records.set(clientMessageId, record)
    count++
    track(record)
    if (records.size > SESSION_RECORDS) remove(oldest(records.values()))
    if (count > RECORDS) remove(oldest(all()))
  }

  function observe(name, params) {
    if (name !== 'claude:turn-end') return
    const sessionId = params?.sessionId
    if (typeof sessionId !== 'string' || !bySession.has(sessionId)) return
    const time = now()
    expire(time)
    const owner = owners.get(current(sessionId) ?? {})
    if (owner === undefined) return
    for (const record of bySession.get(sessionId)?.values() ?? []) {
      if (record.endedAt === null && record.owner === owner) {
        const payload = params.payload
        record.endedAt = time
        record.reason = typeof payload?.reason === 'string' ? payload.reason : ''
        record.sdkSessionId = typeof payload?.sdkSessionId === 'string' ? payload.sdkSessionId : null
        track(record)
        return
      }
    }
  }

  function turn(params) {
    const sessionId = params?.sessionId
    const clientMessageId = params?.clientMessageId
    if (!isId(sessionId) || !isId(clientMessageId)) return { state: 'unknown' }
    expire(now())
    const record = bySession.get(sessionId)?.get(clientMessageId)
    if (!record) return { state: 'unknown' }
    if (record.endedAt === null) return { state: 'open', turnId: record.turnId }
    return { state: 'ended', turnId: record.turnId, reason: record.reason, sdkSessionId: record.sdkSessionId }
  }

  return { handedOff, observe, turn, size: () => count }
}

let clock = Date.now
const records = createClaudeTurns({ now: () => clock() })
// Neither a send nor an event may fail because of a record.
eventObservers.push((name, params) => {
  try { records.observe(name, params) } catch { /* the event is sent as it is */ }
})

// Called by claude-send.mjs once `live.push` has taken the prompt of `params`.
export function handedOff(session, params) {
  try { records.handedOff(session, params) } catch { /* the turn stays unnamed */ }
}

// The answer of the sidecar method `bac:claude.turn`.
export const claudeTurn = (params) => records.turn(params)

export const __claudeTurnsForTests = () => records
export function __setClaudeTurnClockForTests(now) {
  const previous = clock
  clock = now ?? Date.now
  return () => { clock = previous }
}
