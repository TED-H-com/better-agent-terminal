// How a terminal of these agents gets its session, seen in the commands the app is asked to run.

import assert from 'node:assert/strict'
import test from 'node:test'
import { bridge } from './bridge.ts' // first: it stands in for the app
import { handOverMessage, openAgentSession } from '../../../renderer/src/bac/agent-session.ts'
import { settingsStore } from '../../../renderer/src/stores/settings-store.ts'
import { workspaceStore } from '../../../renderer/src/stores/workspace-store.ts'

type Fields = Record<string, unknown>

const SESSION_COMMANDS = [
  'bac_agents', 'claude_get_session_state', 'claude_start_session', 'claude_stop_session',
  'claude_reset_session', 'worktree_create', 'worktree_rehydrate', 'worktree_remove',
]
const asked = () => bridge.order(...SESSION_COMMANDS)
const startOptions = () => bridge.of('claude_start_session').map(call => call.args.options as Fields)
const terminalOf = (id: string) => workspaceStore.getState().terminals.find(terminal => terminal.id === id)

const agy = { id: 'agy', name: 'Antigravity', presets: ['agy-agent', 'agy-agent-worktree'] }
const grok = { id: 'grok', name: 'Grok', presets: ['grok-agent', 'grok-agent-worktree'] }
const workspace = { workspaceId: 'ws', workspaceName: 'App' }

/** A host with one workspace, the terminal of the test, and at most one session for it. */
interface FakeHost {
  /** The state of the terminal's session; null while the host has none. */
  live: Fields | null
  /** What a start answers. An answer that is ok leaves a session behind. */
  start: (options: Fields) => unknown
}

function hostWith(terminal: Fields): FakeHost {
  ;(workspaceStore as unknown as { applySerializedData(data: string): void }).applySerializedData(JSON.stringify({
    workspaces: [{ id: 'ws', name: 'App', folderPath: '/work/app', createdAt: 1 }],
    activeWorkspaceId: 'ws',
    terminals: [{ workspaceId: 'ws', agentPreset: 'agy-agent', ...terminal }],
  }))
  const fake: FakeHost = {
    live: null,
    start: options => ({ ok: true, sdkSessionId: options.sdkSessionId ?? 'conversation-new' }),
  }
  bridge.forget()
  bridge.answer('workspace_save', true)
  bridge.answer('bac_agents', [agy, grok])
  bridge.answer('claude_get_session_state', () => fake.live)
  bridge.answer('claude_start_session', (args: Fields) => {
    const answer = fake.start(args.options as Fields) as Fields | null
    if (answer?.ok === true) fake.live = { agent: { id: 'agy' }, sdkSessionId: answer.sdkSessionId, messages: [] }
    return answer
  })
  bridge.answer('claude_stop_session', () => { fake.live = null; return { ok: true, existed: true } })
  bridge.answer('claude_reset_session', () => { fake.live = null; return true })
  bridge.answer('worktree_create', (args: Fields) => (
    { success: true, worktreePath: `/worktrees/${args.sessionId}`, branchName: `bat/${args.sessionId}` }
  ))
  bridge.answer('worktree_rehydrate', { success: true })
  bridge.answer('worktree_remove', { success: true })
  return fake
}

test('nothing is started on a host that does not offer the agent', async () => {
  const fake = hostWith({ id: 'a1', sdkSessionId: 'conversation-1' })
  fake.live = { agent: { id: 'agy' }, sdkSessionId: 'conversation-1' }
  const notOffered = { ok: false, agent: null, failure: { code: 'not_offered', message: '', signIn: '' } }

  bridge.answer('bac_agents', null)
  assert.deepEqual(await openAgentSession('a1'), notOffered)
  bridge.answer('bac_agents', [grok])
  assert.deepEqual(await openAgentSession('a1', 'new'), notOffered)
  assert.deepEqual(await openAgentSession('a1', 'restarted'), notOffered)

  assert.deepEqual(asked(), ['bac_agents', 'bac_agents', 'bac_agents'])
  assert.equal(terminalOf('a1')?.sdkSessionId, 'conversation-1')
})

test('a session that runs on the host is shown as it is, without a start', async () => {
  const fake = hostWith({ id: 'b1', sdkSessionId: 'conversation-1' })
  fake.live = { agent: { id: 'agy' }, sdkSessionId: 'conversation-1', messages: [{ id: 'm1' }] }

  const result = await openAgentSession('b1')

  assert.ok(result.ok)
  assert.equal(result.agent.id, 'agy')
  assert.deepEqual(result.state, fake.live)
  assert.equal(result.notLoaded, false)
  assert.deepEqual(asked(), ['bac_agents', 'claude_get_session_state'])
  assert.deepEqual(bridge.of('claude_get_session_state')[0].args, { sessionId: 'b1', agentPreset: 'agy-agent' })
})

test('what the host remembers of another kind of session is not taken for a session', async () => {
  const fake = hostWith({ id: 'c1' })
  fake.live = { sdkSessionId: 'of-another-agent', messages: [] }

  const result = await openAgentSession('c1')

  assert.ok(result.ok)
  assert.deepEqual(asked(), ['bac_agents', 'claude_get_session_state', 'claude_start_session', 'claude_get_session_state'])
  assert.deepEqual(bridge.of('claude_start_session')[0].args, {
    sessionId: 'c1',
    options: { cwd: '/work/app', agentPreset: 'agy-agent', permissionMode: 'default', ...workspace },
  })
  assert.deepEqual(result.state, { agent: { id: 'agy' }, sdkSessionId: 'conversation-new', messages: [] })
  assert.equal(result.notLoaded, false)
  assert.equal(terminalOf('c1')?.sdkSessionId, 'conversation-new')
})

test('a start asks for what the terminal keeps: its folder, conversation, model and mode', async () => {
  hostWith({ id: 'd1', cwd: '/work/app/web', sdkSessionId: 'conversation-4', model: 'large', permissionMode: 'acceptEdits' })
  await openAgentSession('d1')
  assert.deepEqual(startOptions(), [{
    cwd: '/work/app/web', agentPreset: 'agy-agent', permissionMode: 'acceptEdits', model: 'large',
    sdkSessionId: 'conversation-4', ...workspace,
  }])

  // A mode that these agents do not have is one that another agent's terminal left behind.
  hostWith({ id: 'd2', agentPreset: 'grok-agent', permissionMode: 'plan' })
  const result = await openAgentSession('d2')
  assert.equal(result.agent?.id, 'grok')
  assert.deepEqual(startOptions(), [{ cwd: '/work/app', agentPreset: 'grok-agent', permissionMode: 'default', ...workspace }])
})

test('a start that the host refuses says why, and the terminal keeps its conversation', async () => {
  const fake = hostWith({ id: 'e1', sdkSessionId: 'conversation-1' })
  const failureOf = async (start: () => unknown) => {
    fake.start = start
    const result = await openAgentSession('e1')
    assert.ok(!result.ok)
    assert.equal(result.agent?.id, 'agy')
    return result.failure
  }

  assert.deepEqual(
    await failureOf(() => ({ ok: false, code: 'sign_in_required', error: 'Not signed in.', signIn: 'agy login' })),
    { code: 'sign_in_required', message: 'Not signed in.', signIn: 'agy login' },
  )
  // The agent's own words come along when the host told the failure in its own.
  assert.deepEqual(
    await failureOf(() => ({ ok: false, code: 'sign_in_required', error: 'Not signed in.', signIn: 'agy login', detail: 'Authentication required' })),
    { code: 'sign_in_required', message: 'Not signed in.', signIn: 'agy login', detail: 'Authentication required' },
  )
  assert.deepEqual(await failureOf(() => ({ ok: false, error: 'It stopped.' })), { code: 'agent_failed', message: 'It stopped.', signIn: '' })
  assert.deepEqual(await failureOf(() => null), { code: 'agent_failed', message: '', signIn: '' })
  assert.deepEqual(await failureOf(() => { throw new Error('no answer') }), { code: 'start_failed', message: 'no answer', signIn: '' })
  assert.deepEqual(await failureOf(() => { throw { message: 'refused by the app' } }), { code: 'start_failed', message: 'refused by the app', signIn: '' })

  assert.equal(bridge.of('claude_start_session').length, 6)
  assert.equal(terminalOf('e1')?.sdkSessionId, 'conversation-1')
})

test('a session that was started but is not there is a failure', async () => {
  hostWith({ id: 'f1' })
  bridge.answer('claude_start_session', { ok: true, sdkSessionId: 'conversation-1' })

  const result = await openAgentSession('f1')

  assert.ok(!result.ok)
  assert.deepEqual(result.failure, { code: 'start_failed', message: 'The session was started, but the host does not show it.', signIn: '' })
})

test('a new conversation lets go of the running session first', async () => {
  const fake = hostWith({ id: 'g1', sdkSessionId: 'conversation-1' })
  fake.live = { agent: { id: 'agy' }, sdkSessionId: 'conversation-1' }

  const result = await openAgentSession('g1', 'new')

  assert.ok(result.ok)
  assert.deepEqual(asked(), ['bac_agents', 'claude_reset_session', 'claude_start_session', 'claude_get_session_state'])
  assert.deepEqual(bridge.of('claude_reset_session')[0].args, { sessionId: 'g1' })
  assert.deepEqual(startOptions(), [{ cwd: '/work/app', agentPreset: 'agy-agent', permissionMode: 'default', ...workspace }])
  assert.equal(terminalOf('g1')?.sdkSessionId, 'conversation-new')
})

test('a new conversation that could not be started is still what the terminal asks for next', async () => {
  const fake = hostWith({ id: 'g2', sdkSessionId: 'conversation-1' })
  fake.start = () => ({ ok: false, code: 'sign_in_required', error: 'Not signed in.', signIn: 'agy login' })
  assert.equal((await openAgentSession('g2', 'new')).ok, false)
  assert.equal(terminalOf('g2')?.sdkSessionId, undefined)

  fake.start = () => ({ ok: true, sdkSessionId: 'conversation-2' })
  assert.equal((await openAgentSession('g2')).ok, true)
  assert.equal('sdkSessionId' in startOptions()[1], false)
  assert.equal(terminalOf('g2')?.sdkSessionId, 'conversation-2')
})

test('a chosen conversation is loaded by the start, in place of the one that runs', async () => {
  const fake = hostWith({ id: 'h1', sdkSessionId: 'conversation-1' })
  fake.live = { agent: { id: 'agy' }, sdkSessionId: 'conversation-1' }

  const result = await openAgentSession('h1', { load: 'conversation-7' })

  assert.ok(result.ok)
  assert.deepEqual(asked(), ['bac_agents', 'claude_start_session', 'claude_get_session_state'])
  assert.equal(startOptions()[0].sdkSessionId, 'conversation-7')
  assert.equal(result.state.sdkSessionId, 'conversation-7')
  assert.equal(terminalOf('h1')?.sdkSessionId, 'conversation-7')
})

test('a restart ends the agent and loads the conversation of the terminal again', async () => {
  const fake = hostWith({ id: 'i1', sdkSessionId: 'conversation-1' })
  fake.live = { agent: { id: 'agy' }, sdkSessionId: 'conversation-1' }

  const result = await openAgentSession('i1', 'restarted')

  assert.ok(result.ok)
  assert.deepEqual(asked(), ['bac_agents', 'claude_stop_session', 'claude_start_session', 'claude_get_session_state'])
  assert.deepEqual(bridge.of('claude_stop_session')[0].args, { sessionId: 'i1' })
  assert.equal(startOptions()[0].sdkSessionId, 'conversation-1')
})

test('a restart or a new conversation whose running session could not be let go of says so', async () => {
  const fake = hostWith({ id: 'i2', sdkSessionId: 'conversation-1' })
  fake.live = { agent: { id: 'agy' }, sdkSessionId: 'conversation-1' }
  bridge.answer('claude_stop_session', () => { throw new Error('The host did not answer.') })
  bridge.answer('claude_reset_session', () => { throw new Error('The host went away.') })

  const restarted = await openAgentSession('i2', 'restarted')
  assert.ok(!restarted.ok)
  assert.deepEqual(restarted.failure, { code: 'start_failed', message: 'The host did not answer.', signIn: '' })
  assert.deepEqual(asked(), ['bac_agents', 'claude_stop_session'])

  bridge.forget()
  const fresh = await openAgentSession('i2', 'new')
  assert.ok(!fresh.ok)
  assert.deepEqual(fresh.failure, { code: 'start_failed', message: 'The host went away.', signIn: '' })
  assert.deepEqual(asked(), ['bac_agents', 'claude_reset_session'])
  // The terminal keeps the conversation that still runs.
  assert.equal(terminalOf('i2')?.sdkSessionId, 'conversation-1')
})

test('a conversation that could not be loaded is said to be replaced by a new one', async () => {
  const fake = hostWith({ id: 'j1', sdkSessionId: 'conversation-1' })
  fake.start = () => ({ ok: true, sdkSessionId: 'conversation-2', stale: true, requestedSdkSessionId: 'conversation-1' })

  const result = await openAgentSession('j1')

  assert.ok(result.ok)
  assert.equal(result.notLoaded, true)
  assert.equal(terminalOf('j1')?.sdkSessionId, 'conversation-2')
})

test('a worktree terminal gets its worktree before its first start and works in it', async () => {
  hostWith({ id: 'k1', agentPreset: 'agy-agent-worktree' })

  const result = await openAgentSession('k1')

  assert.ok(result.ok)
  assert.deepEqual(asked(), ['bac_agents', 'claude_get_session_state', 'worktree_create', 'claude_start_session', 'claude_get_session_state'])
  assert.deepEqual(bridge.of('worktree_create')[0].args, { sessionId: 'k1', cwd: '/work/app' })
  assert.deepEqual(startOptions(), [{
    cwd: '/worktrees/k1', agentPreset: 'agy-agent-worktree', permissionMode: 'default',
    useWorktree: true, worktreePath: '/worktrees/k1', worktreeBranch: 'bat/k1', ...workspace,
  }])
  const kept = terminalOf('k1')
  assert.deepEqual([kept?.cwd, kept?.worktreePath, kept?.worktreeBranch], ['/worktrees/k1', '/worktrees/k1', 'bat/k1'])
})

test('the worktree gets its dependencies when the user asked for that', async () => {
  hostWith({ id: 'k2', agentPreset: 'grok-agent-worktree' })
  settingsStore.setWorktreePnpmInstallEnabled(true)
  try {
    await openAgentSession('k2')
  } finally {
    settingsStore.setWorktreePnpmInstallEnabled(false)
  }
  assert.deepEqual(bridge.of('worktree_create')[0].args, { sessionId: 'k2', cwd: '/work/app', installPnpm: true })
})

test('a terminal that has its worktree tells the app of it again and makes no other', async () => {
  hostWith({
    id: 'l1', agentPreset: 'agy-agent-worktree', cwd: '/worktrees/l1', worktreePath: '/worktrees/l1',
    worktreeBranch: 'bat/l1', sdkSessionId: 'conversation-1',
  })
  // What the app says of the worktree does not decide whether the session starts.
  bridge.answer('worktree_rehydrate', () => { throw new Error('not a worktree of this app') })

  const result = await openAgentSession('l1')

  assert.ok(result.ok)
  assert.deepEqual(asked(), ['bac_agents', 'claude_get_session_state', 'worktree_rehydrate', 'claude_start_session', 'claude_get_session_state'])
  assert.deepEqual(bridge.of('worktree_rehydrate')[0].args, {
    sessionId: 'l1', cwd: '/work/app', worktreePath: '/worktrees/l1', branchName: 'bat/l1',
  })
  assert.deepEqual(startOptions(), [{
    cwd: '/worktrees/l1', agentPreset: 'agy-agent-worktree', permissionMode: 'default', sdkSessionId: 'conversation-1',
    useWorktree: true, worktreePath: '/worktrees/l1', worktreeBranch: 'bat/l1', ...workspace,
  }])
})

test('a worktree that cannot be made fails the start: no session runs in the shared folder', async () => {
  hostWith({ id: 'm1', agentPreset: 'agy-agent-worktree' })
  const failureOf = async (answer: unknown) => {
    bridge.answer('worktree_create', answer)
    const result = await openAgentSession('m1')
    assert.ok(!result.ok)
    assert.equal(result.agent?.id, 'agy')
    return result.failure
  }

  assert.deepEqual(await failureOf({ success: false, error: 'Not a git repository.' }), { code: 'worktree_failed', message: 'Not a git repository.', signIn: '' })
  assert.deepEqual(await failureOf({ success: true }), { code: 'worktree_failed', message: '', signIn: '' })
  assert.deepEqual(await failureOf(null), { code: 'worktree_failed', message: '', signIn: '' })
  assert.deepEqual(await failureOf(() => { throw new Error('git is missing') }), { code: 'worktree_failed', message: 'git is missing', signIn: '' })

  assert.equal(bridge.of('claude_start_session').length, 0)
  assert.deepEqual([terminalOf('m1')?.cwd, terminalOf('m1')?.worktreePath], ['/work/app', undefined])
})

test('two openings of a terminal at once make one worktree and one session', async () => {
  hostWith({ id: 'n1', agentPreset: 'agy-agent-worktree' })

  const [first, second] = await Promise.all([openAgentSession('n1'), openAgentSession('n1')])

  assert.ok(first.ok && second.ok)
  assert.deepEqual(second.state, first.state)
  assert.equal(bridge.of('worktree_create').length, 1)
  assert.equal(bridge.of('claude_start_session').length, 1)
})

test('a terminal that was closed while its worktree was made gets no session and leaves no worktree', async () => {
  hostWith({ id: 'p1', agentPreset: 'agy-agent-worktree' })
  bridge.answer('worktree_create', () => {
    workspaceStore.removeTerminal('p1')
    return { success: true, worktreePath: '/worktrees/p1', branchName: 'bat/p1' }
  })

  const result = await openAgentSession('p1')

  assert.ok(!result.ok)
  assert.deepEqual(result.failure, { code: 'worktree_failed', message: 'The terminal was closed.', signIn: '' })
  assert.deepEqual(asked(), ['bac_agents', 'claude_get_session_state', 'worktree_create', 'worktree_remove'])
  assert.deepEqual(bridge.of('worktree_remove')[0].args, { sessionId: 'p1', deleteBranch: true })
})

test('a terminal that was closed while the host was asked gets no session', async () => {
  hostWith({ id: 'p2' })
  bridge.answer('claude_get_session_state', () => {
    workspaceStore.removeTerminal('p2')
    return null
  })

  const result = await openAgentSession('p2')

  assert.ok(!result.ok)
  assert.deepEqual(result.failure, { code: 'start_failed', message: 'The terminal was closed.', signIn: '' })
  assert.equal(bridge.of('claude_start_session').length, 0)
})

test('an opening tells of what went wrong in place of throwing, and the next one works', async () => {
  hostWith({ id: 'o1' })
  const read = workspaceStore.getState
  workspaceStore.getState = () => { throw new Error('the store broke') }
  let result
  try {
    result = await openAgentSession('o1')
  } finally {
    workspaceStore.getState = read
  }

  assert.deepEqual(result, { ok: false, agent: null, failure: { code: 'start_failed', message: 'the store broke', signIn: '' } })
  assert.equal((await openAgentSession('o1')).ok, true)
})

test('a message is handed over with its id, and the answer of the host says whether it reached the agent', async () => {
  hostWith({ id: 'm1' })
  const handed = (answer: unknown) => {
    bridge.answer('claude_send_message', answer)
    return handOverMessage('m1', 'hello', [], 'user-1')
  }

  assert.deepEqual(await handed({ ok: true, accepted: true, queued: false }), { kind: 'sent' })
  const [call] = bridge.of('claude_send_message')
  assert.deepEqual([call.args.sessionId, call.args.prompt, call.args.clientMessageId], ['m1', 'hello', 'user-1'])
  assert.deepEqual(await handed({ ok: true, accepted: true, queued: true }), { kind: 'sent' })
  // Dropped while it waited behind a turn, its session stopped, or refused before the agent had it.
  assert.deepEqual(await handed({ ok: false, cancelled: true }), { kind: 'notSent' })
  assert.deepEqual(await handed({ ok: false, error: 'session stopped' }), { kind: 'notSent' })
  assert.deepEqual(await handed({ ok: false, error: 'Antigravity does not take images.', code: 'agent_failed' }), { kind: 'notSent' })
  assert.deepEqual(await handed(() => { throw new Error('the app is not answering') }), { kind: 'failed', error: 'the app is not answering' })
})

test('a message that waits behind a turn longer than the host waits for an answer is still waiting', async () => {
  hostWith({ id: 'm2' })
  const handed = (error: string, queued: boolean) => {
    bridge.answer('claude_send_message', () => { throw new Error(error) })
    return handOverMessage('m2', 'later', [], 'user-2', { queued })
  }

  // The session has it and runs it after the turn, or tells the windows that it dropped it: the
  // words are not put back into the box, where sending them again would run them twice.
  assert.deepEqual(await handed('sidecar: timeout waiting for claude.sendMessage', true), { kind: 'waiting' })
  assert.deepEqual(await handed('Remote invoke timeout: agent:send-message', true), { kind: 'waiting' })
  // Without a turn before it the message would have been answered long before.
  assert.deepEqual(await handed('sidecar: timeout waiting for claude.sendMessage', false),
    { kind: 'failed', error: 'sidecar: timeout waiting for claude.sendMessage' })
  assert.deepEqual(await handed('sidecar: channel closed for claude.sendMessage', true),
    { kind: 'failed', error: 'sidecar: channel closed for claude.sendMessage' })
})
