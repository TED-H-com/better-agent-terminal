// Which sessions the agents that run in their own programs answer for, how such an agent is set
// up, and what goes with a session: earlier conversations of its folder, its worktree.

import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'

import {
  agents, call, closeAll, eventsOf, eventually, fake, fakeAgentPath, mark, named, root, runtime, started, state, turn, withoutAgent,
} from './harness.mjs'
import { routed } from '../../../node-sidecar/src/bac/install.mjs'
import * as logger from '../../../node-sidecar/src/lib/logger.mjs'
import { handlers } from '../../../node-sidecar/src/lib/protocol.mjs'
import { ensureSession, sessions } from '../../../node-sidecar/src/lib/state.mjs'

after(closeAll)

test('sessions of the other agents are answered as before', async () => {
  const agent = fake()
  const sessionId = randomUUID()
  const other = ensureSession(sessionId)
  other.options = { cwd: agent.cwd }
  other.messages = [{ id: 'm1', sessionId, role: 'user', content: 'for the other agent', timestamp: 1 }]

  const current = await state(sessionId)
  assert.deepEqual(current.messages.map((message) => message.content), ['for the other agent'])
  assert.equal(current.agent, undefined)
  assert.equal(runtime.ownsSession(sessionId), false)
  assert.equal(await call('bac:agents.controls', { sessionId }), null)
  assert.equal(await call('claude.setPermissionMode', { sessionId, mode: 'acceptEdits' }), true)
  assert.equal(other.permissionMode, 'acceptEdits')
  assert.deepEqual(await call('claude.stopSession', { sessionId }), { ok: true, existed: true })
  assert.equal(sessions.has(sessionId), false)
  assert.deepEqual(agent.entries(), [])
})

test('a call that is not for a session run here reaches the other handler at once and unchanged', async () => {
  const calls = []
  const theirs = Promise.resolve('theirs')
  const elsewhere = (params) => { calls.push(['elsewhere', params]); return theirs }
  const here = (params) => { calls.push(['here', params]); return 'ours' }
  const params = { sessionId: 'any' }

  // The other handler has been called when the call returns, and its own answer comes back.
  assert.equal(routed(here, elsewhere, () => false)(params), theirs)
  assert.deepEqual(calls, [['elsewhere', params]])

  // What is answered here is a promise, whatever the answer is made of.
  assert.equal(await routed(here, elsewhere, () => true)(params), 'ours')
  await assert.rejects(routed(() => { throw new Error('not here') }, elsewhere, () => true)(params), /not here/)

  // A decision that has to wait decides the same way afterwards.
  assert.equal(await routed(here, elsewhere, async () => false)(params), 'theirs')
  assert.equal(await routed(here, elsewhere, async () => true)(params), 'ours')
  assert.deepEqual(calls.map(([side]) => side), ['elsewhere', 'here', 'elsewhere', 'here'])
})

test('the methods added for these agents and for Claude turns have names that no channel of a remote client is turned into', () => {
  // A host turns the channel of a remote client into the name of a method: every ":" becomes ".",
  // and a "-" joins the words around it. No channel is turned into a name with a ":" in it, and a
  // channel that starts with "bac:" is answered by the host itself.
  const added = [...handlers.keys()].filter((method) => /^bac/i.test(method)).sort()
  assert.deepEqual(added, ['bac:agents.configure', 'bac:agents.controls', 'bac:agents.list', 'bac:agents.login', 'bac:agents.sessions', 'bac:agents.setControl', 'bac:claude.turn'])
})

test('a session id belongs to the agent it was last started with', async () => {
  const agent = fake()
  const sessionId = randomUUID()
  ensureSession(sessionId).options = { cwd: agent.cwd }

  // Started with a preset of these agents, the session leaves the other agents' sessions ...
  const taken = await call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: agent.preset } })
  assert.equal(taken.ok, true)
  assert.equal(sessions.has(sessionId), false)
  assert.equal(runtime.ownsSession(sessionId), true)
  assert.equal((await turn(sessionId, 'say:here now')).end.result, 'here now')

  // ... and started with another agent's preset it leaves these, with its process.
  const given = await call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: 'claude-code' } })
  assert.equal(given.ok, true)
  assert.equal(runtime.ownsSession(sessionId), false)
  assert.equal(sessions.has(sessionId), true)
  assert.equal((await state(sessionId)).agent, undefined)
  await eventually(() => agent.exited(agent.pids()[0]), 'the process of the session that left ends')
  await call('claude.stopSession', { sessionId })

  // A conversation continued with a preset of these agents is theirs as well.
  ensureSession(sessionId).options = { cwd: agent.cwd }
  const resumed = await call('claude.resumeSession', {
    sessionId, sdkSessionId: taken.sdkSessionId, options: { cwd: agent.cwd, agentPreset: agent.preset },
  })
  assert.equal(resumed.sdkSessionId, taken.sdkSessionId)
  assert.equal(sessions.has(sessionId), false)
  assert.equal(runtime.ownsSession(sessionId), true)
})

test('a stop that comes while a start waits for the other agents to let go is the stop of that start', async () => {
  const agent = fake()
  const sessionId = randomUUID()
  // The sidecar answers the lines of one read in the same turn of the event loop: here the start
  // of a terminal and its stop, as when the terminal is closed right after it was opened.
  const starting = call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: agent.preset } })
  const stopping = call('claude.stopSession', { sessionId })
  const [start, stop] = await Promise.all([starting, stopping])

  // The start began here, so the stop ended it: its process is gone (the start answers only
  // after the process ended) and no session is left running.
  assert.deepEqual([start.ok, start.code], [false, 'agent_failed'], JSON.stringify(start))
  assert.deepEqual(stop, { ok: true, existed: true })
  assert.equal(runtime.__sessionsForTests().records.has(sessionId), false)
  assert.equal(await state(sessionId), null)

  // The terminal can still be started again.
  assert.equal((await call('claude.startSession', { sessionId, options: { cwd: agent.cwd, agentPreset: agent.preset } })).ok, true)
  assert.equal((await turn(sessionId, 'say:after the stop')).end.result, 'after the stop')
})

test('what these agents do not have is answered as not available', async () => {
  const agent = fake()
  const sessionId = await started(agent)

  assert.deepEqual(await call('claude.stopTask', { sessionId, taskId: 't' }), { ok: false, error: 'no active query for session' })
  assert.equal(await call('claude.resolveAskUser', { sessionId, toolUseId: 't', answers: {} }), false)
  assert.equal(await call('claude.setAutoContinue', { sessionId, enabled: true }), false)
  assert.equal(await call('claude.getAutoContinue', { sessionId }), null)
  assert.equal(await call('claude.setCodexSandboxMode', { sessionId, mode: 'read-only' }), false)
  assert.equal(await call('claude.setCodexApprovalPolicy', { sessionId, policy: 'never' }), false)
  assert.deepEqual(await call('claude.getSupportedAgents', { sessionId }), [])
  assert.equal(await call('claude.getAccountInfo', { sessionId }), null)
  await assert.rejects(call('claude.setFastMode', { sessionId, enabled: true }), { message: 'Fast mode is not available for this agent.' })
  assert.equal((await turn(sessionId, 'say:still fine')).end.result, 'still fine')
})

test('the earlier conversations of a folder are listed by the agent', async () => {
  const agent = fake()
  const elsewhere = join(agent.dir, 'elsewhere')
  mkdirSync(elsewhere)
  const first = await started(agent)
  await turn(first, 'the first question')
  const second = await started(agent)
  await turn(second, 'another question')
  const third = await started(agent, { cwd: elsewhere })
  await turn(third, 'asked elsewhere')
  const ids = await Promise.all([first, second].map(async (sessionId) => (await state(sessionId)).meta.sdkSessionId))

  const timestamp = Date.parse('2026-01-02T03:04:05Z')
  assert.deepEqual(await call('bac:agents.sessions', { cwd: agent.cwd, id: 'agy' }), [
    { sdkSessionId: ids[0], timestamp, preview: 'the first question', messageCount: 0 },
    { sdkSessionId: ids[1], timestamp, preview: 'another question', messageCount: 0 },
  ])
  assert.deepEqual((await call('bac:agents.sessions', { cwd: elsewhere, id: 'agy' })).map((item) => item.preview), ['asked elsewhere'])
  assert.deepEqual(await call('bac:agents.sessions', { cwd: join(agent.dir, 'not-here'), id: 'agy' }), [])
  assert.deepEqual(await call('bac:agents.sessions', { cwd: '', id: 'agy' }), [])
  // An agent that is not installed has nothing to list.
  assert.deepEqual(await call('bac:agents.sessions', { cwd: agent.cwd, id: 'grok' }), [])
  // Listing takes a process of its own and leaves the sessions' processes alone.
  await eventually(() => agent.pids().length === 5 && agent.pids().slice(3).every((pid) => agent.exited(pid)), 'the listing processes end')
  assert.equal((await turn(first, 'say:still here')).end.result, 'still here')
})

test('how an agent is started can be set, is kept in the data directory and can be put back', async () => {
  const agent = fake()
  // From here on the agent is found the way the app finds it: by its settings.
  agents.__setAgentLauncherForTests('agy', null)
  const file = join(process.env.BAT_SIDECAR_DATA_DIR, 'bac', 'agents.json')
  try {
    const settings = { command: process.execPath, args: [fakeAgentPath], env: agent.launcher.env }
    const listed = await call('bac:agents.configure', { id: 'agy', settings })
    assert.deepEqual(listed.find((item) => item.id === 'agy'), {
      id: 'agy',
      name: 'Antigravity',
      presets: ['agy-agent', 'agy-agent-worktree'],
      command: process.execPath,
      args: [fakeAgentPath],
      defaultCommand: 'agy',
      defaultArgs: ['acp'],
      env: agent.launcher.env,
      path: process.execPath,
      available: true,
      custom: true,
      signIn: 'agy login',
    })
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { schema: 1, agents: { agy: settings } })
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(await call('bac:agents.list'), listed)

    const sessionId = await started(agent)
    assert.equal((await turn(sessionId, 'say:set up')).end.result, 'set up')
    assert.equal(agent.received('session/prompt').length, 1)
    await call('claude.stopSession', { sessionId })

    for (const [bad, reason] of [
      [{ command: 7 }, /command must be a path or a program name/],
      [{ args: 'acp' }, /args must be a list/],
      [{ args: Array(33).fill('x') }, /args must be a list/],
      [{ env: { 'NOT-A-NAME': 'x' } }, /env must map/],
      [['agy'], /must be an object/],
    ]) {
      await assert.rejects(call('bac:agents.configure', { id: 'agy', settings: bad }), reason)
    }
    await assert.rejects(call('bac:agents.configure', { id: 'someone-else', settings }), /unknown agent: someone-else/)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { schema: 1, agents: { agy: settings } })

    const back = (await call('bac:agents.configure', { id: 'agy', settings: {} })).find((item) => item.id === 'agy')
    assert.deepEqual([back.command, back.args, back.env, back.custom], ['agy', ['acp'], {}, false])
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { schema: 1, agents: {} })

    // A settings file this version did not write is not used.
    writeFileSync(file, JSON.stringify({ schema: 2, agents: { agy: settings } }))
    assert.equal((await call('bac:agents.list')).find((item) => item.id === 'agy').custom, false)
    writeFileSync(file, 'not json')
    assert.equal((await call('bac:agents.list')).find((item) => item.id === 'agy').custom, false)
  } finally {
    withoutAgent('agy')
  }
})

test('on Windows a program is a file with an extension of PATHEXT, not the file of the same name without one', () => {
  const dir = join(root, 'programs-of-windows')
  mkdirSync(dir, { recursive: true })
  // What npm installs for a program: a shell script for Git Bash, the .cmd and a PowerShell script.
  for (const name of ['agy', 'agy.cmd', 'agy.ps1', 'gemini', 'gemini.cmd', 'gemini.exe']) writeFileSync(join(dir, name), '', { mode: 0o644 })
  const env = { PATH: dir, PATHEXT: '.com;.exe;.bat;.cmd' }
  const find = (command, platform = 'win32') => agents.findProgram(command, [], env, platform)
  assert.equal(find('agy'), join(dir, 'agy.cmd'))
  assert.equal(find(join(dir, 'agy')), join(dir, 'agy.cmd'))
  assert.equal(find('gemini'), join(dir, 'gemini.exe')) // the extensions are tried in their order
  // A name that already ends in one of them is taken as it is.
  assert.equal(find('agy.cmd'), join(dir, 'agy.cmd'))
  assert.equal(find(join(dir, 'gemini.cmd')), join(dir, 'gemini.cmd'))
  assert.equal(find('agy.ps1'), null)

  // Elsewhere nothing is added to the name, and the file must be one that may be run.
  if (process.platform !== 'win32') {
    assert.equal(find('agy', 'linux'), null)
    chmodSync(join(dir, 'agy'), 0o755)
    assert.equal(find('agy', 'linux'), join(dir, 'agy'))
  }
})

test('settings that are there but cannot be read are told in the sidecar log, and the defaults apply', async () => {
  agents.__setAgentLauncherForTests('agy', null)
  const file = join(process.env.BAT_SIDECAR_DATA_DIR, 'bac', 'agents.json')
  const log = join(root, 'sidecar-log', 'sidecar.log')
  logger.__setLogPathOverrideForTests(log)
  logger.initLogger()
  const told = () => readFileSync(log, 'utf8').split('\n').filter((line) => line.includes(file))
  const agy = async () => (await call('bac:agents.list')).find((item) => item.id === 'agy')
  try {
    // No settings file is the usual case: nothing to tell.
    rmSync(file, { force: true, recursive: true })
    assert.equal((await agy()).custom, false)
    assert.deepEqual(told(), [])

    // A hand edit with a typo.
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, '{"schema": 1, "agents": {"agy": {"command": "agy-mine"},}}')
    const shown = await agy()
    assert.deepEqual([shown.command, shown.custom], ['agy', false])
    assert.equal(told().length, 1)
    assert.match(told()[0], / WARN .*JSON/)
    await agy()
    assert.equal(told().length, 1, 'the same cause is told once')

    // Settings that can be read again end it; a file that cannot be read at all is told too.
    writeFileSync(file, JSON.stringify({ schema: 1, agents: {} }))
    await agy()
    rmSync(file)
    mkdirSync(file)
    assert.equal((await agy()).custom, false)
    assert.equal(told().length, 2)
    assert.match(told()[1], / WARN .*EISDIR/)
  } finally {
    logger.__setLogPathOverrideForTests(null)
    rmSync(file, { force: true, recursive: true })
    withoutAgent('agy')
  }
})

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString()

test('a session in a worktree runs the agent there and gets its folder back when the worktree goes', async () => {
  const agent = fake()
  const branch = 'bat/worktree-0a1b2c3d'
  const worktreePath = join(agent.cwd, '.bat-worktrees', '0a1b2c3d')
  git(agent.cwd, '-c', 'init.defaultBranch=main', 'init', '-q')
  git(agent.cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'first')
  git(agent.cwd, 'worktree', 'add', '-q', worktreePath, '-b', branch)

  const from = mark()
  const sessionId = await started(agent, { agentPreset: 'agy-agent-worktree', useWorktree: true, worktreePath, worktreeBranch: branch })
  const [info] = named(eventsOf(sessionId, from), 'claude:worktree-info')
  assert.deepEqual([info.payload.branchName, info.payload.worktreePath, info.payload.gitRoot], [branch, worktreePath, agent.cwd])
  assert.equal(agent.received('session/new')[0].params.cwd, worktreePath)
  assert.equal((await state(sessionId)).meta.cwd, worktreePath)
  await turn(sessionId, 'say:in the worktree')
  const { sdkSessionId } = (await state(sessionId)).meta

  const cleaned = mark()
  assert.equal(await call('claude.cleanupWorktree', { sessionId }), true)
  assert.equal(existsSync(worktreePath), false)
  assert.equal(git(agent.cwd, 'branch', '--list', branch).trim(), '')
  assert.deepEqual(named(eventsOf(sessionId, cleaned), 'claude:worktree-info'), [{ sessionId, payload: null }])
  assert.equal((await state(sessionId)).meta.cwd, agent.cwd)
  // The agent's process was in the folder that went; the next message loads the conversation in the session's own folder.
  await eventually(() => agent.exited(agent.pids()[0]), 'the process in the worktree ends')
  assert.equal((await turn(sessionId, 'say:back')).end.sdkSessionId, sdkSessionId)
  assert.deepEqual(agent.received('session/load').map((frame) => frame.params.cwd), [agent.cwd])
})

test('a worktree that is not on this machine fails the start, and one that was never made is not expected', async () => {
  const agent = fake()
  const worktreePath = join(agent.cwd, '.bat-worktrees', 'ffffffff')
  const sessionId = randomUUID()
  const options = { cwd: agent.cwd, agentPreset: 'agy-agent-worktree', useWorktree: true }

  assert.deepEqual(await call('claude.startSession', { sessionId, options: { ...options, worktreePath } }), {
    ok: false,
    error: `worktree session ${sessionId}: worktree folder not found on this machine: ${worktreePath}`,
    code: 'folder_not_found',
  })
  assert.equal(runtime.ownsSession(sessionId), false)
  assert.deepEqual(agent.entries(), [])

  const from = mark()
  assert.equal((await call('claude.startSession', { sessionId, options })).ok, true)
  assert.deepEqual(named(eventsOf(sessionId, from), 'claude:worktree-info'), [])
  assert.equal((await state(sessionId)).meta.cwd, agent.cwd)
})
