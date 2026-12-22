import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { Client } from './client.mjs'
import { normalize } from './normalize.mjs'
import { compare } from './comparator.mjs'
function packet(data, opcode = 1, final = true) {
  let header
  if (data.length < 126) header = Buffer.from([0, data.length])
  else if (data.length < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(data.length, 2) }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(data.length), 2) }
  header[0] = opcode | (final ? 128 : 0)
  return Buffer.concat([header, data])
}
for (const length of [125, 126, 127, 65535, 65536]) {
  const c = new Client(0, 'fixture', 'fixture')
  const frame = { data: 'x'.repeat(length - 11) }
  const bytes = packet(Buffer.from(JSON.stringify(frame)))
  for (let offset = 0; offset < bytes.length; offset += 7) {
    c.buffer = Buffer.concat([c.buffer, bytes.subarray(offset, offset + 7)]); c.parse()
  }
  assert.deepEqual(c.received, [frame])
}
const c = new Client(0, 'fixture', 'fixture')
const frame = { type: 'pong', id: 'fixture' }
const bytes = Buffer.concat([Buffer.from('BATGZIP1\0'), gzipSync(JSON.stringify(frame))])
c.buffer = Buffer.concat([packet(bytes.subarray(0, 10), 2, false), packet(bytes.subarray(10), 0)])
c.parse(); assert.deepEqual(c.received, [frame])
console.log('PASS WebSocket 125/126/127/65535/65536-byte boundaries and fragmented BATGZIP1 envelope (6 checks)')
const original = { clients: [{ sent: [{ type: 'invoke', id: 'meta', channel: 'claude:get-session-meta' }], received: [{ id: 'meta', result: { durationMs: 30, lastDataAt: null, unexpected: 1, inputState: { epoch: 'random', received: 2 } } }] }] }
const normalized = normalize(original, { dir: '/fixture/scratch', token: 'fixture' })
assert.equal(normalized.clients[0].received[0].result.durationMs, '<duration>')
assert.equal(normalized.clients[0].received[0].result.lastDataAt, null)
const changed = structuredClone(original)
changed.clients[0].received[0].result.inputState.extra = true
assert.equal(compare(normalized, normalize(changed, { dir: '/fixture/scratch', token: 'fixture' })).ok, false)
console.log('PASS field-scoped normalization, null preservation and unknown metadata detection (3 checks)')
const paged = { clients: [{
  sent: [
    { type: 'invoke', id: 'state', channel: 'claude:get-session-state' },
    { type: 'invoke', id: 'page', channel: 'agent:remote-history', params: { key: 'random-key', before: 2 } },
    { type: 'invoke', id: 'legacy', channel: 'claude:remote-history', args: ['fixture', 'random-key', 2, 50, null] },
    { type: 'invoke', id: 'stale', channel: 'claude:remote-history', params: { key: 'own-wrong-key', before: 2 } },
    { type: 'invoke', id: 'detail', channel: 'claude:remote-history', params: { key: 'random-key', before: 2, detail: 0 } },
    { type: 'invoke', id: 'part', channel: 'claude:remote-history', params: { key: 'random-key', before: 2, detail: 0 } },
  ],
  received: [
    { id: 'state', result: { messages: [{ id: 'a', timestamp: 5, remotePage: { key: 'random-key', before: 0, total: 2 } },
      { id: 'b', remoteDetail: { key: 'random-key', index: 1 }, payloadPreview: { result: true } }] } },
    { id: 'page', result: { start: 1, end: 2, hasMore: true, messages: [{ id: 'b', timestamp: 6, content: 'kept' }] } },
    { id: 'detail', result: { text: JSON.stringify({ id: 'b', timestamp: 6, content: 'kept' }), next: 39, done: true } },
    { id: 'part', result: { text: '{"id":"b","timest', next: 17, done: false } },
  ],
}] }
const pages = normalize(paged, { dir: '/fixture/scratch', token: 'fixture' }).clients[0]
assert.equal(pages.received[0].result.messages[0].remotePage.key, '<history-key-0>')
assert.equal(pages.received[0].result.messages[1].remoteDetail.key, '<history-key-0>')
assert.deepEqual([pages.sent[1].params.key, pages.sent[2].args[1], pages.sent[3].params.key], ['<history-key-0>', '<history-key-0>', 'own-wrong-key'])
assert.equal(pages.received[1].result.messages[0].id, pages.received[0].result.messages[1].id)
assert.deepEqual(JSON.parse(pages.received[2].result.text), { id: '<message-1>', timestamp: '<timestamp>', content: 'kept' })
assert.equal(pages.received[3].result.text, '{"id":"b","timest')
console.log('PASS history key identity in replies and requests, unissued key kept, row identity across pages, whole-row detail only (6 checks)')
