// Puts the agents that run in their own programs (./agents.mjs) behind the sidecar's agent session
// methods. A call for a session of one of them is answered by ./acp-runtime.mjs; every other call
// reaches the handler that was registered for the method, with the same parameters. It also adds
// the sidecar's own methods of the host's `bac:` channels, among them the turn of a prompt handed
// to Claude (./claude-turns.mjs).

import { handlers, registerHandler } from '../lib/protocol.mjs'
import * as runtime from './acp-runtime.mjs'
import { agentForPreset, configureAgent, listAgents } from './agents.mjs'
import { claudeTurn } from './claude-turns.mjs'
import { createAgentLogins } from './agent-login.mjs'

const owned = (params) => runtime.ownsSession(params?.sessionId)

// The starts that wait for the other runtime to let go of their session, by session id.
const arriving = new Map()

// A call for a session whose start waits for the other runtime is decided once that start has
// begun here: a stop that comes meanwhile, in the same read as the start, is the stop of that start.
function ownedOnceStarted(params) {
  const starting = arriving.get(params?.sessionId)
  if (!starting) return owned(params)
  const decide = () => owned(params)
  return starting.then(decide, decide)
}

// A session has one runtime. A start names the kind of agent by its preset and so decides which
// one has the session from then on; the other one lets go of it. The answer is a promise only
// when the other one has to let go first.
let stopElsewhere
function startsHere(params) {
  const sessionId = params?.sessionId
  if (agentForPreset(params?.options?.agentPreset)) {
    if (typeof sessionId === 'string' && sessionId && !owned(params)) {
      const here = stopElsewhere({ sessionId }).then(() => true)
      arriving.set(sessionId, here)
      const begun = () => { if (arriving.get(sessionId) === here) arriving.delete(sessionId) }
      here.then(begun, begun)
      return here
    }
    return true
  }
  if (owned(params)) runtime.release(sessionId)
  return false
}

// A resume without a preset stays with whoever has the session.
function resumesHere(params) {
  const preset = params?.options?.agentPreset
  return typeof preset === 'string' && preset ? startsHere(params) : ownedOnceStarted(params)
}

// [method, the answer for a session that is run here, which calls that is]
const ROUTES = [
  ['claude.startSession', runtime.start, startsHere],
  ['claude.resumeSession', runtime.resume, resumesHere],
  ['claude.clientResume', runtime.clientResume, resumesHere],
  ['claude.sendMessage', runtime.send],
  ['claude.interruptTurn', runtime.interrupt],
  ['claude.abortSession', runtime.abort],
  ['claude.stopSession', runtime.stop],
  ['claude.resetSession', runtime.reset],
  ['claude.reloadSession', runtime.reload],
  ['claude.restSession', runtime.rest],
  ['claude.wakeSession', runtime.wake],
  ['claude.isResting', runtime.isResting],
  ['claude.getSessionState', runtime.state],
  ['claude.getSessionMeta', runtime.meta],
  ['claude.getContextUsage', runtime.contextUsage],
  ['claude.setPermissionMode', runtime.setPermissionMode],
  ['claude.setModel', runtime.setModel],
  ['claude.setEffort', runtime.setEffort],
  ['claude.resolvePermission', runtime.resolvePermission],
  ['claude.getSupportedModels', runtime.supportedModels],
  ['claude.getSupportedCommands', runtime.supportedCommands],
  ['claude.cleanupWorktree', runtime.cleanupWorktree],
  // What these agents do not have is answered the way the other sessions answer "not available".
  ['claude.stopTask', () => ({ ok: false, error: 'no active query for session' })],
  ['claude.resolveAskUser', () => false],
  ['claude.setAutoContinue', () => false],
  ['claude.getAutoContinue', () => null],
  ['claude.setCodexSandboxMode', () => false],
  ['claude.setCodexApprovalPolicy', () => false],
  ['claude.getSupportedAgents', () => []],
  ['claude.getAccountInfo', () => null],
  ['claude.setFastMode', () => { throw new Error('Fast mode is not available for this agent.') }],
]

// The handler of one method. A call that is not for a session run here reaches the handler that
// was registered, in the same turn of the event loop and with that handler's own answer: the
// sidecar's callers rely on what a handler does before its first wait.
export function routed(here, elsewhere, isHere) {
  const answer = async (params) => here(params)
  return (params) => {
    const mine = isHere(params)
    if (typeof mine === 'boolean') return mine ? answer(params) : elsewhere(params)
    return mine.then((yes) => (yes ? answer(params) : elsewhere(params)))
  }
}

let installed = false

export function installAgentRuntime() {
  if (installed) return
  // A method that is no longer there means the sidecar changed under us: better not to start
  // than to leave sessions half served.
  const missing = ROUTES.map(([method]) => method).filter((method) => !handlers.has(method))
  if (missing.length) throw new Error(`agent runtime: the sidecar has no handler for ${missing.join(', ')}`)
  stopElsewhere = handlers.get('claude.stopSession')
  for (const [method, here, isHere = ownedOnceStarted] of ROUTES) handlers.set(method, routed(here, handlers.get(method), isHere))
  // The ":" keeps these methods to the app and to the host's own channels: a host turns the channel
  // of a remote client into a method name that never has one.
  registerHandler('bac:agents.list', async () => listAgents())
  registerHandler('bac:agents.login', createAgentLogins())
  registerHandler('bac:agents.configure', async (params) => configureAgent(params?.id, params?.settings))
  registerHandler('bac:agents.sessions', async (params) => runtime.listSessions(params))
  registerHandler('bac:agents.controls', async (params) => runtime.controls(params))
  registerHandler('bac:agents.setControl', async (params) => runtime.setControl(params))
  registerHandler('bac:claude.turn', async (params) => claudeTurn(params))
  installed = true
}
