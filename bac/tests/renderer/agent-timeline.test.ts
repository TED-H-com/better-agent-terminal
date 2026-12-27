// What the events of an agent session make of its timeline.

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  commandsFor, commandsOf, diffsOf, EMPTY_TIMELINE, isShown, locationsOf, planEntriesOf, reduceTimeline, toolSummary,
  type AgentEvent, type AgentTimeline, type AgentToolCall,
} from '../../../renderer/src/bac/agent-timeline.ts'

const told = (events: AgentEvent[], from: AgentTimeline = EMPTY_TIMELINE): AgentTimeline =>
  events.reduce(reduceTimeline, from)

const user = (id: string, content: string) => ({ id, sessionId: 's', role: 'user', content, timestamp: 1 })
const assistant = (id: string, content: string, thinking?: string) =>
  ({ id, sessionId: 's', role: 'assistant', content, timestamp: 2, ...(thinking ? { thinking } : {}) })
const tool = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, sessionId: 's', toolName: 'execute', input: { command: 'ls' }, status: 'running', timestamp: 3, ...extra })
const contents = (timeline: AgentTimeline) =>
  timeline.items.map(item => ('toolName' in item ? `tool:${item.id}:${item.status}` : `${item.role}:${item.content}`))

test('a message is added, and one with an id that is there takes that place', () => {
  const timeline = told([
    { type: 'message', message: user('u1', 'first') },
    { type: 'message', message: assistant('a1', 'answer') },
    { type: 'message', message: assistant('a1', 'answer, complete') },
    { type: 'message', message: { no: 'message' } },
    { type: 'message', message: tool('t0') },
  ])
  assert.deepEqual(contents(timeline), ['user:first', 'assistant:answer, complete'])
})

test('streamed words are shown while they arrive and give way to the message they become', () => {
  let timeline = told([
    { type: 'stream', data: { thinking: 'Let me ' } },
    { type: 'stream', data: { thinking: 'see.' } },
    { type: 'stream', data: { text: 'Hel' } },
    { type: 'stream', data: { text: 'lo' } },
    { type: 'stream', data: { neither: true } },
  ])
  assert.equal(timeline.streamingThinking, 'Let me see.')
  assert.equal(timeline.streamingText, 'Hello')
  assert.equal(timeline.running, true, 'a session that streams is working')

  // A user message does not end what the agent is saying; the agent's own message does.
  timeline = reduceTimeline(timeline, { type: 'message', message: user('u2', 'one more thing') })
  assert.equal(timeline.streamingText, 'Hello')
  timeline = reduceTimeline(timeline, { type: 'message', message: assistant('a1', 'Hello', 'Let me see.') })
  assert.equal(timeline.streamingText, '')
  assert.equal(timeline.streamingThinking, '')
})

test('a tool row is updated by its results and keeps its place', () => {
  let timeline = told([
    { type: 'toolUse', toolCall: tool('t1') },
    { type: 'message', message: assistant('a1', 'working') },
    { type: 'toolUse', toolCall: { no: 'tool' } },
    { type: 'toolResult', result: { id: 'unknown', status: 'completed' }, at: 50 },
  ])
  assert.deepEqual(contents(timeline), ['tool:t1:running', 'assistant:working'])

  // A result that is not final yet changes what the row says, not its status.
  timeline = reduceTimeline(timeline, {
    type: 'toolResult',
    at: 60,
    result: { id: 't1', title: 'List the folder', result: 'a.txt', locations: [{ path: '/w/a.txt', line: 3 }], input: { command: 'ls -la' } },
  })
  let row = timeline.items[0] as AgentToolCall
  assert.equal(row.status, 'running')
  assert.equal(row.completedAt, undefined)
  assert.equal(row.title, 'List the folder')
  assert.equal(row.result, 'a.txt')
  assert.deepEqual(row.input, { command: 'ls -la' })
  assert.deepEqual(locationsOf(row), ['/w/a.txt:3'])

  timeline = reduceTimeline(timeline, {
    type: 'toolResult',
    at: 70,
    result: { id: 't1', status: 'error', toolName: 'edit', result: 'refused', diffs: [{ path: '/w/a.txt', oldText: 'a', newText: 'b' }] },
  })
  row = timeline.items[0] as AgentToolCall
  assert.equal(row.status, 'error')
  assert.equal(row.completedAt, 70)
  assert.equal(row.toolName, 'edit')
  assert.equal(row.title, 'List the folder', 'what a result does not say stays as it was')
  assert.deepEqual(diffsOf(row), [{ path: '/w/a.txt', oldText: 'a', newText: 'b', truncated: false }])
  assert.deepEqual(contents(timeline), ['tool:t1:error', 'assistant:working'])
})

test('a tool row and a message with the same id are two rows', () => {
  const timeline = told([
    { type: 'message', message: user('same', 'hello') },
    { type: 'toolUse', toolCall: tool('same') },
    { type: 'toolResult', result: { id: 'same', status: 'completed' }, at: 9 },
  ])
  assert.deepEqual(contents(timeline), ['user:hello', 'tool:same:completed'])
})

test('the status of the session says whether it works, what it waits for and what it may do', () => {
  const before = told([{ type: 'stream', data: { text: 'x' } }])
  const timeline = reduceTimeline(before, {
    type: 'status',
    meta: {
      isStreaming: true, runtimeStatus: 'waiting_for_api', permissionMode: 'acceptEdits', model: 'm-1', sdkSessionId: 'conv-1',
      contextTokens: 1200, contextWindow: 200000, inputTokens: 10, outputTokens: 20, totalCost: 0.5, numTurns: 2,
      agentControlsRevision: 4, agent: { id: 'agy', name: 'Antigravity', version: '1.5.9' },
    },
  })
  assert.equal(timeline.running, true)
  assert.equal(timeline.runtimeStatus, 'waiting_for_api')
  assert.equal(timeline.permissionMode, 'acceptEdits')
  assert.deepEqual(timeline.meta, {
    model: 'm-1', sdkSessionId: 'conv-1', contextTokens: 1200, contextWindow: 200000, inputTokens: 10, outputTokens: 20,
    totalCost: 0.5, numTurns: 2, controlsRevision: 4, agentVersion: '1.5.9',
  })

  const idle = reduceTimeline(timeline, { type: 'status', meta: { isStreaming: false, contextTokens: 'many' } })
  assert.equal(idle.running, false)
  assert.equal(idle.runtimeStatus, null)
  assert.equal(idle.permissionMode, 'acceptEdits', 'a status that names no mode leaves the mode')
  assert.equal(idle.meta?.contextTokens, 0, 'what is not a number counts as nothing')
  assert.equal(idle.meta?.model, null)
  assert.equal(reduceTimeline(timeline, { type: 'status', meta: 'not a status' }), timeline)
})

test('the end of a turn ends its stream and its prompts', () => {
  const timeline = told([
    { type: 'status', meta: { isStreaming: true, runtimeStatus: 'starting' } },
    { type: 'stream', data: { text: 'half a sen' } },
    { type: 'permissionRequest', data: { toolUseId: 'p1', toolName: 'execute', options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } },
    { type: 'turnEnd' },
  ])
  assert.equal(timeline.running, false)
  assert.equal(timeline.runtimeStatus, null)
  assert.equal(timeline.streamingText, '')
  assert.deepEqual(timeline.permissions, [])
})

test('an error is told once', () => {
  // A failed turn writes its error into the timeline itself and then reports it.
  const reported = told([
    { type: 'message', message: { id: 'e1', sessionId: 's', role: 'system', content: 'Error: the agent stopped', timestamp: 5 } },
    { type: 'error', error: 'the agent stopped', at: 6 },
  ])
  assert.deepEqual(contents(reported), ['system:Error: the agent stopped'])

  // An error that nothing wrote down is written down here.
  const unreported = told([
    { type: 'message', message: user('u1', 'hello') },
    { type: 'error', error: 'the turn failed after it was accepted', at: 7 },
    { type: 'error', error: { not: 'text' }, at: 8 },
  ])
  assert.deepEqual(contents(unreported), [
    'user:hello', 'system:Error: the turn failed after it was accepted', 'system:Error: unknown error',
  ])
})

test('prompts wait in the order they were asked, each once, until they are resolved', () => {
  let timeline = told([
    { type: 'permissionRequest', data: { toolUseId: 'p1', toolName: 'edit', title: 'Edit a.txt', input: { path: 'a.txt' }, options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', kind: 'reject_once' },
      { name: 'no id' },
    ] } },
    { type: 'permissionRequest', data: { toolUseId: 'p2' } },
    { type: 'permissionRequest', data: { toolUseId: 'p1', toolName: 'execute' } },
    { type: 'permissionRequest', data: { no: 'id' } },
  ])
  assert.deepEqual(timeline.permissions, [
    { toolUseId: 'p1', toolName: 'edit', title: 'Edit a.txt', input: { path: 'a.txt' }, options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'reject', kind: 'reject_once' },
    ] },
    { toolUseId: 'p2', toolName: 'other', title: '', input: {}, options: [] },
  ])

  const same = reduceTimeline(timeline, { type: 'permissionResolved', toolUseId: 'unknown' })
  assert.equal(same, timeline)
  timeline = reduceTimeline(timeline, { type: 'permissionResolved', toolUseId: 'p1' })
  assert.deepEqual(timeline.permissions.map(item => item.toolUseId), ['p2'])
})

test('the commands of the agent are named without their slash', () => {
  const timeline = told([{ type: 'commands', commands: [
    { name: '/review', description: 'Review the change', argumentHint: '[path]' },
    { name: 'plan' },
    { name: '//' },
    { description: 'no name' },
    'not a command',
  ] }])
  assert.deepEqual(timeline.commands, [
    { name: 'review', description: 'Review the change', argumentHint: '[path]' },
    { name: 'plan', description: '', argumentHint: '' },
  ])
  assert.deepEqual(commandsOf('nothing'), [])
})

test('what is typed after a slash chooses among the commands until a space is typed', () => {
  const commands = commandsOf([{ name: 'plan' }, { name: 'Review' }, { name: 'reset' }])
  const names = (typed: string) => commandsFor(typed, commands).map(command => command.name)
  assert.deepEqual(names('/'), ['plan', 'Review', 'reset'])
  assert.deepEqual(names('/re'), ['Review', 'reset'])
  assert.deepEqual(names('/RES'), ['reset'])
  assert.deepEqual(names('/review'), ['Review'])
  assert.deepEqual(names('/review '), [], 'the command is chosen; what follows is its argument')
  assert.deepEqual(names('/nothing'), [])
  assert.deepEqual(names(''), [])
  assert.deepEqual(names('see /re'), [], 'a slash inside a message is not a command')
  assert.deepEqual(names('/re\nmore'), [])
})

test('the mode changes when the session says so, and a reset keeps it', () => {
  let timeline = told([
    { type: 'modeChange', mode: 'dontAsk' },
    { type: 'modeChange', mode: '' },
    { type: 'modeChange', mode: 7 },
    { type: 'message', message: user('u1', 'hello') },
    { type: 'commands', commands: [{ name: 'plan' }] },
    { type: 'stream', data: { text: 'x' } },
  ])
  assert.equal(timeline.permissionMode, 'dontAsk')
  timeline = reduceTimeline(timeline, { type: 'reset' })
  assert.deepEqual(timeline, { ...EMPTY_TIMELINE, permissionMode: 'dontAsk' })
})

test('a history takes the place of the rows', () => {
  const before = told([{ type: 'message', message: user('u1', 'old') }])
  const timeline = reduceTimeline(before, { type: 'history', items: [user('u2', 'loaded'), { junk: 1 }, tool('t1', { input: 'not an object' })] })
  assert.deepEqual(contents(timeline), ['user:loaded', 'tool:t1:running'])
  assert.deepEqual((timeline.items[1] as AgentToolCall).input, {}, 'a row is kept, with an input that can be read')
  assert.equal(reduceTimeline(before, { type: 'history', items: 'not a list' }), before)
})

test('a message that is being sent is shown at once and replaced by the copy of the session', () => {
  let timeline = told([{ type: 'sending', id: 'user-1', content: 'hello', at: 10 }])
  assert.deepEqual(timeline.items, [{ id: 'user-1', sessionId: '', role: 'user', content: 'hello', timestamp: 10, status: 'sending' }])

  timeline = reduceTimeline(timeline, { type: 'message', message: { id: 'user-1', sessionId: 's', role: 'user', content: 'hello', timestamp: 11 } })
  assert.equal(timeline.items.length, 1)
  assert.equal('status' in timeline.items[0], false, 'the copy of the session is not "being sent"')

  // A failure after the session took the message is the session's to tell: the row is not marked.
  timeline = reduceTimeline(timeline, { type: 'sendFailed', id: 'user-1', error: 'late', at: 12 })
  assert.equal('status' in timeline.items[0], false)
  assert.deepEqual(contents(timeline), ['user:hello', 'system:Error: late'])
})

test('a message that could not be handed over is marked, with the reason after it', () => {
  const timeline = told([
    { type: 'sending', id: 'user-1', content: 'hello', at: 10 },
    { type: 'sendFailed', id: 'user-1', error: 'the app is not answering', at: 11 },
    { type: 'sendFailed', id: 'user-unknown', error: 'another', at: 12 },
  ])
  assert.equal((timeline.items[0] as { status?: string }).status, 'failed')
  assert.deepEqual(contents(timeline), ['user:hello', 'system:Error: the app is not answering', 'system:Error: another'])
})

test('a message that never reached the agent is marked, also when the session\'s copy took its place', () => {
  const copy = { id: 'user-1', sessionId: 's', role: 'user', content: 'hello', timestamp: 11 }
  let timeline = told([
    { type: 'sending', id: 'user-1', content: 'hello', at: 10 },
    { type: 'message', message: copy },
    { type: 'notSent', id: 'user-1' },
  ])
  assert.equal((timeline.items[0] as { status?: string }).status, 'failed')
  assert.deepEqual(contents(timeline), ['user:hello'], 'no error row: the session tells its own errors')
  assert.equal(reduceTimeline(timeline, { type: 'notSent', id: 'user-1' }), timeline)
  assert.equal(reduceTimeline(timeline, { type: 'notSent', id: 'user-unknown' }), timeline)

  // The session tells the same of a message it dropped, by its copy marked as not sent.
  timeline = told([{ type: 'message', message: copy }, { type: 'message', message: { ...copy, status: 'failed' } }])
  assert.equal(timeline.items.length, 1)
  assert.equal((timeline.items[0] as { status?: string }).status, 'failed')
  // Only the user's own messages are marked.
  const answer = told([{ type: 'message', message: { ...copy, role: 'assistant' } }])
  assert.equal(reduceTimeline(answer, { type: 'notSent', id: 'user-1' }), answer)
})

test('the state of a session takes the place of everything, and what was missed is told after it', () => {
  const before = told([
    { type: 'message', message: user('old', 'from the conversation before') },
    { type: 'commands', commands: [{ name: 'plan' }] },
    { type: 'modeChange', mode: 'acceptEdits' },
  ])
  const state = {
    agent: { id: 'agy' },
    messages: [user('u1', 'hello'), tool('t1'), assistant('a1', 'working on it')],
    isStreaming: true,
    streamingText: 'and then',
    streamingThinking: '',
    permissionMode: 'default',
    pendingPermission: { toolUseId: 'p1', toolName: 'execute', options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] },
    meta: { runtimeStatus: 'waiting_for_api', sdkSessionId: 'conv-1', agentControlsRevision: 2 },
  }
  const missed: AgentEvent[] = [
    // Told before the state was read: it is in the state, and told again it changes nothing. The
    // words that are streamed now came after this message, so it does not end them.
    { type: 'message', message: assistant('a1', 'working on it') },
    { type: 'toolUse', toolCall: tool('t1') },
    // Streamed words would be added twice, so they are left to the state.
    { type: 'stream', data: { text: 'and then' } },
    // Told after the state was read.
    { type: 'toolResult', result: { id: 't1', status: 'completed', result: 'a.txt' }, at: 20 },
    { type: 'permissionRequest', data: { toolUseId: 'p1', toolName: 'execute' } },
    { type: 'permissionRequest', data: { toolUseId: 'p2', toolName: 'edit' } },
  ]
  const timeline = reduceTimeline(before, { type: 'snapshot', state, missed })
  assert.deepEqual(contents(timeline), ['user:hello', 'tool:t1:completed', 'assistant:working on it'])
  assert.equal(timeline.streamingText, 'and then')
  assert.equal(timeline.running, true)
  assert.equal(timeline.runtimeStatus, 'waiting_for_api')
  assert.equal(timeline.permissionMode, 'default')
  assert.deepEqual(timeline.permissions.map(item => item.toolUseId), ['p1', 'p2'])
  assert.equal(timeline.meta?.sdkSessionId, 'conv-1')
  assert.equal(timeline.meta?.controlsRevision, 2)
  assert.deepEqual(timeline.commands.map(command => command.name), ['plan'], 'the state does not say the commands, so they stay')
})

test('words that became a message after the state was read give way to that message', () => {
  const state = { messages: [user('u1', 'hello')], isStreaming: true, streamingText: 'and then', streamingThinking: 'hmm', meta: {} }
  const missed: AgentEvent[] = [{ type: 'message', message: assistant('a2', 'and then some', 'hmm') }]
  const timeline = reduceTimeline(EMPTY_TIMELINE, { type: 'snapshot', state, missed })
  assert.deepEqual(contents(timeline), ['user:hello', 'assistant:and then some'])
  assert.equal(timeline.streamingText, '')
  assert.equal(timeline.streamingThinking, '')
})

test('what was said before a session was let go of is not told to the conversation after it', () => {
  const missed: AgentEvent[] = [
    { type: 'message', message: user('old-1', 'said to the conversation that ended') },
    { type: 'reset' },
    { type: 'message', message: user('old-2', 'said between two resets') },
    { type: 'reset' },
    { type: 'message', message: user('new-1', 'said to the new conversation') },
  ]
  // The state was read after the session was let go of, so it is the new conversation's.
  const state = { messages: [user('new-0', 'the first words of the new conversation')], meta: {} }
  const timeline = reduceTimeline(EMPTY_TIMELINE, { type: 'snapshot', state, missed })
  assert.deepEqual(contents(timeline), ['user:the first words of the new conversation', 'user:said to the new conversation'])
})

test('an error that the state of a session tells is not told again after the rows that followed it', () => {
  const failure = { id: 'e1', sessionId: 's', role: 'system', content: 'Error: the agent stopped', timestamp: 5 }
  const state = { messages: [user('u1', 'first'), user('u2', 'second'), failure, assistant('a2', 'the answer to the second')], meta: {} }
  const missed: AgentEvent[] = [
    { type: 'message', message: failure },
    { type: 'error', error: 'the agent stopped', at: 6 },
    { type: 'message', message: assistant('a2', 'the answer to the second') },
    // The state does not tell this one, so it is told here.
    { type: 'error', error: 'the turn failed after it was accepted', at: 9 },
  ]
  const timeline = reduceTimeline(EMPTY_TIMELINE, { type: 'snapshot', state, missed })
  assert.deepEqual(contents(timeline), [
    'user:first', 'user:second', 'system:Error: the agent stopped', 'assistant:the answer to the second',
    'system:Error: the turn failed after it was accepted',
  ])
})

test('a state that says little leaves an idle, empty session with the mode it had', () => {
  const before = told([{ type: 'modeChange', mode: 'bypassPermissions' }, { type: 'stream', data: { text: 'x' } }])
  for (const state of [null, 'text', {}, { messages: 'none', meta: 3, pendingPermission: {} }]) {
    const timeline = reduceTimeline(before, { type: 'snapshot', state })
    assert.deepEqual(timeline.items, [])
    assert.equal(timeline.running, false)
    assert.equal(timeline.streamingText, '')
    assert.deepEqual(timeline.permissions, [])
    assert.equal(timeline.permissionMode, 'bypassPermissions')
  }
  // Either place may say that the session works.
  assert.equal(reduceTimeline(before, { type: 'snapshot', state: { meta: { isStreaming: true } } }).running, true)
  assert.equal(reduceTimeline(before, { type: 'snapshot', state: { isStreaming: true } }).running, true)
})

test('a tool row is read for its changes, its plan and its places', () => {
  const row = tool('t1', {
    toolName: 'plan',
    input: { entries: [{ content: 'Read the code', status: 'completed', priority: 'high' }, { content: 'Change it' }, 'not an entry'] },
    diffs: [
      { path: '/w/new.txt', newText: 'hello', truncated: true },
      { path: '/w/a.txt', oldText: '', newText: 'b' },
      { path: '', newText: 'no path' },
      { path: '/w/b.txt' },
    ],
    locations: [{ path: '/w/a.txt' }, { path: '/w/b.txt', line: 12 }, { line: 3 }, 'nowhere'],
  }) as unknown as AgentToolCall
  assert.deepEqual(planEntriesOf(row), [
    { content: 'Read the code', priority: 'high', status: 'completed' },
    { content: 'Change it', priority: 'medium', status: 'pending' },
  ])
  assert.deepEqual(diffsOf(row), [
    { path: '/w/new.txt', oldText: null, newText: 'hello', truncated: true },
    { path: '/w/a.txt', oldText: '', newText: 'b', truncated: false },
  ])
  assert.deepEqual(locationsOf(row), ['/w/a.txt', '/w/b.txt:12'])
  assert.deepEqual(planEntriesOf({ ...row, toolName: 'execute' }), [], 'only a plan has entries')
})

test('one line says what a tool row is about', () => {
  assert.equal(toolSummary({ title: '  Run the tests ', input: { command: 'pnpm test' } }), 'Run the tests')
  assert.equal(toolSummary({ title: '', input: { command: ' pnpm test ', description: 'tests' } }), 'pnpm test')
  assert.equal(toolSummary({ input: { description: 'Look around', path: '/w' } }), 'Look around')
  assert.equal(toolSummary({ input: { file_path: '/w/a.txt' } }), '/w/a.txt')
  assert.equal(toolSummary({ input: { command: 7 }, locations: [{ path: '/w/a.txt', line: 2 }] }), '/w/a.txt:2')
  assert.equal(toolSummary({ input: {} }), '')
})

test('the four switches of the timeline choose the rows', () => {
  const all = { user: true, assistant: true, tool: true, thinking: true }
  const only = (key: keyof typeof all) => ({ user: false, assistant: false, tool: false, thinking: false, [key]: true })
  const words = assistant('a1', 'answer') as never
  const thought = assistant('a2', '', 'hmm') as never
  const system = { id: 's1', sessionId: 's', role: 'system', content: 'note', timestamp: 1 } as never
  assert.equal(isShown(user('u1', 'x') as never, only('user')), true)
  assert.equal(isShown(user('u1', 'x') as never, only('tool')), false)
  assert.equal(isShown(tool('t1') as never, only('tool')), true)
  assert.equal(isShown(tool('t1') as never, only('assistant')), false)
  assert.equal(isShown(words, only('assistant')), true)
  assert.equal(isShown(words, only('thinking')), false, 'a message without thinking has nothing to show there')
  assert.equal(isShown(thought, only('thinking')), true)
  assert.equal(isShown(thought, only('assistant')), false, 'a message of thinking alone has no words to show')
  assert.equal(isShown(system, { user: false, assistant: false, tool: false, thinking: false }), true, 'what the session notes is always shown')
  assert.equal(isShown(words, all), true)
})

test('reconnect restores every pending prompt and reconciles changes received during the snapshot', () => {
  const edit = { toolUseId: 'e1', toolName: 'edit' }
  const command = { toolUseId: 'e2', toolName: 'execute' }
  const state = { permissionMode: 'default', pendingPermission: edit, pendingPermissions: [edit, command] }
  const result = told([{
    type: 'snapshot',
    state,
    missed: [
      { type: 'permissionRequest', data: command },
      { type: 'modeChange', mode: 'acceptEdits' },
      { type: 'permissionResolved', toolUseId: 'e1' },
    ],
  }])
  assert.equal(result.permissionMode, 'acceptEdits')
  assert.deepEqual(result.permissions.map(row => row.toolUseId), ['e2'])
})
