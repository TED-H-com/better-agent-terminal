// What the page knows of the agents a host offers, and what it asks the app about them.

import assert from 'node:assert/strict'
import test from 'node:test'
import { agentCalls, bridge } from './bridge.ts' // first: it stands in for the app
import * as agents from '../../../renderer/src/bac/agents.ts'

const agy = {
  id: 'agy', name: 'Antigravity', presets: ['agy-agent', 'agy-agent-worktree'],
  command: 'agy', args: ['acp'], defaultCommand: 'agy', defaultArgs: ['acp'], env: {},
  path: '/usr/bin/agy', available: true, custom: false, signIn: 'agy login', remote: false,
}
const grok = {
  id: 'grok', name: 'Grok', presets: ['grok-agent', 'grok-agent-worktree'],
  command: 'grok', args: ['agent', 'stdio'], defaultCommand: 'grok', defaultArgs: ['agent', 'stdio'], env: {},
  path: null, available: false, custom: false, signIn: 'grok login', remote: false,
}

test('nothing is known of the host before it was asked', () => {
  assert.deepEqual(agents.offeredAgents(), { known: false, agents: [] })
  assert.equal(agents.offeredAgentFor('agy-agent'), null)
})

test('the agents a host offers are read from its answer, whatever else the answer holds', async () => {
  bridge.answer('bac_agents', [
    agy,
    { ...grok, env: { XAI_API_KEY: 'k', COUNT: 3 }, custom: 'yes', available: 1 },
    { id: 'bare' },
    { name: 'no id' },
    'not an agent',
  ])
  let told = 0
  const stop = agents.subscribeOfferedAgents(() => { told += 1 })
  const found = await agents.refreshOfferedAgents()
  stop()

  assert.deepEqual(agentCalls('list').map(call => call.args), [{ op: 'list', params: null }])
  assert.equal(told, 1)
  assert.deepEqual(found.map(agent => agent.id), ['agy', 'grok', 'bare'])
  assert.deepEqual(found[0], agy)
  assert.deepEqual(found[1], { ...grok, env: { XAI_API_KEY: 'k' }, custom: false, available: false })
  assert.deepEqual(found[2], {
    id: 'bare', name: 'bare', presets: [], command: '', args: [], defaultCommand: '', defaultArgs: [], env: {},
    path: null, available: false, custom: false, signIn: '', remote: false,
  })
  assert.deepEqual(agents.offeredAgents(), { known: true, agents: found })
  assert.equal(agents.offeredAgentFor('grok-agent-worktree')?.id, 'grok')
  assert.equal(agents.offeredAgentFor('claude-code'), null)
  assert.equal(agents.offeredAgentFor(undefined), null)
  assert.equal(agents.offeredAgentFor('agy-agent', { known: true, agents: [] }), null, 'a list that is given is the one that is read')

  await agents.refreshOfferedAgents()
  assert.equal(told, 1, 'a listener that left is not told')
})

test('the agents of a remote host are marked as that host\'s, without how they are started', async () => {
  // What the app answers in a window of a remote host: what that host says, marked as remote.
  bridge.answer('bac_agents', [
    { id: 'agy', name: 'Antigravity', presets: ['agy-agent', 'agy-agent-worktree'], available: true, signIn: 'agy login', remote: true },
    { id: 'grok', name: 'Grok', presets: ['grok-agent'], available: false, signIn: '', remote: 'yes' },
  ])
  const found = await agents.refreshOfferedAgents()
  assert.deepEqual(found[0], {
    id: 'agy', name: 'Antigravity', presets: ['agy-agent', 'agy-agent-worktree'], command: '', args: [],
    defaultCommand: '', defaultArgs: [], env: {}, path: null, available: true, custom: false, signIn: 'agy login', remote: true,
  })
  assert.equal(found[1].remote, false, 'only a plain yes marks an agent as a remote host\'s')
  // Their session types are added like those of the agents of this computer.
  assert.deepEqual(
    await agents.withOfferedAgentPresets(['claude-code']),
    ['claude-code', 'agy-agent', 'agy-agent-worktree', 'grok-agent'],
  )
})

test('a host that is asked twice at once is asked once', async () => {
  bridge.forget()
  bridge.answer('bac_agents', [agy])
  const [first, second] = await Promise.all([agents.refreshOfferedAgents(), agents.refreshOfferedAgents()])
  assert.equal(first, second)
  assert.equal(agentCalls('list').length, 1)
  await agents.refreshOfferedAgents()
  assert.equal(agentCalls('list').length, 2, 'asked again later, it is asked again')
})

test('a host without these agents, and a host that cannot be asked, offer none', async () => {
  for (const answer of [null, undefined, {}, 'text', () => { throw new Error('the window is closing') }]) {
    bridge.answer('bac_agents', [agy])
    await agents.refreshOfferedAgents()
    bridge.answer('bac_agents', answer)
    assert.deepEqual(await agents.refreshOfferedAgents(), [])
    assert.deepEqual(agents.offeredAgents(), { known: true, agents: [] })
  }
})

test('the presets of the agents a host offers are added to the session types it supports', async () => {
  bridge.answer('bac_agents', [agy, grok])
  assert.deepEqual(
    await agents.withOfferedAgentPresets(['claude-code', 'codex-agent']),
    ['claude-code', 'codex-agent', 'agy-agent', 'agy-agent-worktree', 'grok-agent', 'grok-agent-worktree'],
  )

  // A preset is named once, whoever named it first.
  assert.deepEqual(
    await agents.withOfferedAgentPresets(['agy-agent', 'claude-code']),
    ['claude-code', 'agy-agent', 'agy-agent-worktree', 'grok-agent', 'grok-agent-worktree'],
  )

  // An agent can only add presets of these agents: never another agent's, never an unknown one.
  bridge.answer('bac_agents', [{ ...agy, presets: ['agy-agent', 'claude-code', 'codex-agent', 'made-up'] }])
  assert.deepEqual(await agents.withOfferedAgentPresets(['claude-cli']), ['claude-cli', 'agy-agent'])
})

test('a host without these agents supports what it said, and nothing of theirs', async () => {
  bridge.answer('bac_agents', null)
  assert.deepEqual(await agents.withOfferedAgentPresets(['claude-code', 'codex-agent']), ['claude-code', 'codex-agent'])
  // A host whose own list wrongly names one of them still cannot start it.
  assert.deepEqual(await agents.withOfferedAgentPresets(['claude-code', 'grok-agent']), ['claude-code', 'grok-agent'])
})

test('what is not a list of session types is passed on, and the host is not asked', async () => {
  bridge.forget()
  assert.equal(await agents.withOfferedAgentPresets(null), null)
  assert.equal(await agents.withOfferedAgentPresets(undefined), undefined)
  assert.equal(bridge.of('bac_agents').length, 0)
})

test('storing how an agent is started sends the settings as they are and shows the answer', async () => {
  bridge.forget()
  const stored = { ...agy, command: '/opt/agy', custom: true, path: '/opt/agy' }
  bridge.answer('bac_agents', (args: Record<string, unknown>) => (args.op === 'configure' ? [stored, grok] : [agy, grok]))
  let told = 0
  const stop = agents.subscribeOfferedAgents(() => { told += 1 })
  const found = await agents.configureAgent('agy', { command: '/opt/agy' })
  stop()

  assert.deepEqual(bridge.of('bac_agents').map(call => call.args), [{ op: 'configure', params: { id: 'agy', settings: { command: '/opt/agy' } } }])
  assert.deepEqual(found, [stored, grok])
  assert.equal(agents.offeredAgentFor('agy-agent')?.command, '/opt/agy')
  assert.equal(told, 1)

  // No settings put every default back, and that is said to the host as no settings.
  bridge.forget()
  await agents.configureAgent('agy', {})
  assert.deepEqual(bridge.of('bac_agents')[0].args, { op: 'configure', params: { id: 'agy', settings: {} } })
})

test('settings the host refuses are reported, and what was known stays', async () => {
  bridge.answer('bac_agents', [agy])
  await agents.refreshOfferedAgents()
  bridge.answer('bac_agents', () => { throw new Error('the settings file cannot be written') })
  await assert.rejects(agents.configureAgent('agy', { command: '/x' }), /cannot be written/)
  assert.deepEqual(agents.offeredAgents().agents, [agy])
})

test('the earlier conversations of a folder are read from the answer', async () => {
  bridge.forget()
  bridge.answer('bac_agents', [
    { sdkSessionId: 'conv-2', timestamp: 2000, preview: 'Fix the parser', messageCount: 0 },
    { sdkSessionId: 'conv-1' },
    { sdkSessionId: '' },
    { timestamp: 5 },
    'not a conversation',
  ])
  assert.deepEqual(await agents.listAgentConversations('agy', '/work/app'), [
    { sdkSessionId: 'conv-2', timestamp: 2000, preview: 'Fix the parser' },
    { sdkSessionId: 'conv-1', timestamp: 0, preview: '' },
  ])
  assert.deepEqual(bridge.of('bac_agents').map(call => call.args), [{ op: 'sessions', params: { id: 'agy', cwd: '/work/app' } }])
  bridge.answer('bac_agents', null)
  assert.deepEqual(await agents.listAgentConversations('agy', '/work/app'), [])
})

test('what a session lets the user choose is read from the answer', async () => {
  bridge.forget()
  bridge.answer('bac_agents', {
    agent: { id: 'agy' },
    revision: 3,
    images: true,
    commands: [{ name: '/plan', description: 'Plan first' }, { description: 'no name' }],
    controls: [
      { id: 'model', kind: 'model', name: 'Model', description: 'The model', value: 'm-2', options: [
        { value: 'm-1', name: 'Model one', description: 'small' },
        { value: 'm-2' },
        { name: 'no value' },
      ] },
      { id: 'mode', value: 7, options: [{ value: 'ask' }] },
      { id: 'empty', kind: 'other', options: [] },
      { kind: 'model', options: [{ value: 'x' }] },
    ],
  })
  const found = await agents.agentControls('term-1')
  assert.deepEqual(bridge.of('bac_agents').map(call => call.args), [{ op: 'controls', params: { sessionId: 'term-1' } }])
  assert.deepEqual(found, {
    revision: 3,
    images: true,
    commands: [{ name: 'plan', description: 'Plan first', argumentHint: '' }],
    controls: [
      { id: 'model', kind: 'model', name: 'Model', description: 'The model', value: 'm-2', options: [
        { value: 'm-1', name: 'Model one', description: 'small' },
        { value: 'm-2', name: 'm-2', description: '' },
      ] },
      { id: 'mode', kind: 'other', name: 'mode', description: '', value: null, options: [{ value: 'ask', name: 'ask', description: '' }] },
    ],
  })

  // A host that does not know the session answers with nothing.
  bridge.answer('bac_agents', null)
  assert.equal(await agents.agentControls('term-1'), null)
  // Only a plain yes means that images are taken.
  bridge.answer('bac_agents', { images: 'yes' })
  assert.deepEqual(await agents.agentControls('term-1'), { revision: 0, images: false, commands: [], controls: [] })
})

test('a choice is sent with the session and the setting, and the answer is what is offered then', async () => {
  bridge.forget()
  bridge.answer('bac_agents', { revision: 4, controls: [{ id: 'model', kind: 'model', value: 'm-1', options: [{ value: 'm-1' }] }] })
  const found = await agents.setAgentControl('term-1', 'model', 'm-1')
  assert.deepEqual(bridge.of('bac_agents').map(call => call.args), [{ op: 'setControl', params: { sessionId: 'term-1', id: 'model', value: 'm-1' } }])
  assert.equal(found?.revision, 4)
  assert.equal(found?.controls[0].value, 'm-1')

  bridge.answer('bac_agents', () => { throw new Error('the agent does not offer m-9') })
  await assert.rejects(agents.setAgentControl('term-1', 'model', 'm-9'), /does not offer m-9/)
})

test('closing a terminal of these agents ends its session, and no other terminal\'s', async () => {
  bridge.forget()
  agents.stopBacAgentTerminal({ id: 'term-grok', agentPreset: 'grok-agent-worktree' })
  agents.stopBacAgentTerminal({ id: 'term-claude', agentPreset: 'claude-code' })
  agents.stopBacAgentTerminal({ id: 'term-plain' })
  agents.stopBacAgentTerminal(undefined)
  agents.stopBacAgentTerminal(null)
  assert.deepEqual(bridge.of('claude_stop_session').map(call => call.args), [{ sessionId: 'term-grok' }])

  // A host that refuses is not the closing's concern: the terminal is closed all the same.
  bridge.answer('claude_stop_session', () => { throw new Error('no such session') })
  agents.stopBacAgentTerminal({ id: 'term-agy', agentPreset: 'agy-agent' })
  await new Promise(resolve => setTimeout(resolve, 10))
  bridge.answer('claude_stop_session', undefined)
})

test('a terminal of these agents is restarted by its panel, and without a panel its session is ended', () => {
  bridge.forget()
  const terminal = { id: 'term-1', agentPreset: 'agy-agent' }
  let restarted = 0
  const leave = agents.onBacAgentRestart('term-1', () => { restarted += 1 })

  assert.equal(agents.restartBacAgentTerminal(terminal), true)
  assert.equal(restarted, 1)
  assert.equal(bridge.of('claude_stop_session').length, 0, 'the panel does the restart, so nothing is ended behind it')

  // A terminal of another agent is not ours to restart, whoever listens.
  assert.equal(agents.restartBacAgentTerminal({ id: 'term-1', agentPreset: 'codex-agent' }), false)
  assert.equal(agents.restartBacAgentTerminal({ id: 'term-1' }), false)
  assert.equal(agents.restartBacAgentTerminal(null), false)
  assert.equal(restarted, 1)

  // A panel that was replaced by a newer one does not take the newer one's place when it leaves.
  let again = 0
  const leaveNewer = agents.onBacAgentRestart('term-1', () => { again += 1 })
  leave()
  assert.equal(agents.restartBacAgentTerminal(terminal), true)
  assert.deepEqual([restarted, again], [1, 1])

  leaveNewer()
  assert.equal(agents.restartBacAgentTerminal(terminal), true)
  assert.deepEqual([restarted, again], [1, 1])
  assert.deepEqual(bridge.of('claude_stop_session').map(call => call.args), [{ sessionId: 'term-1' }])
})
