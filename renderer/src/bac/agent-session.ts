// How a terminal of these agents gets its session: the one that is running on the host, the
// conversation the terminal had before, or a new one; and what came of a message handed to it. No
// React here, so the rules can be tested against the commands the app is asked to run.

import { host } from '../host-api'
import { settingsStore } from '../stores/settings-store'
import { workspaceStore } from '../stores/workspace-store'
import { modeOf, type AcpPermissionMode } from './agent-permissions'
import { isBacWorktreePreset } from './agent-presets'
import { offeredAgentFor, refreshOfferedAgents, type OfferedAgent } from './agents'

export { PERMISSION_MODES } from './agent-permissions'

/** Remote and local hosts acknowledge a successful change with true. */
export async function setSessionPermissionMode(sessionId: string, mode: AcpPermissionMode): Promise<boolean> {
  if (modeOf(mode) !== mode) return false
  return await host.claude.setPermissionMode(sessionId, mode) === true
}

/**
 * Why a session could not be opened. not_offered (the host of this window does not have the
 * agent), worktree_failed and start_failed are said here; the others are the host's own.
 */
export const FAILURE_CODES = [
  'not_offered', 'agent_not_found', 'sign_in_required', 'folder_not_found', 'model_not_offered',
  'worktree_failed', 'start_failed', 'agent_failed',
] as const

export interface SessionFailure {
  /** One of FAILURE_CODES, or a code of a newer host, which is shown as agent_failed. */
  code: string
  message: string
  /** What the user runs in a terminal to sign in, when that is what is missing. */
  signIn: string
  /** The agent's own words, when the host told the failure in other words. */
  detail?: string
}

export type OpenedSession =
  | {
    ok: true
    agent: OfferedAgent
    state: Record<string, unknown>
    /** The conversation that was asked for could not be loaded, so a new one runs in its place. */
    notLoaded: boolean
  }
  | { ok: false; agent: OfferedAgent | null; failure: SessionFailure }

/**
 * Which conversation the terminal is to show: 'kept' is the session that is running or, without
 * one, the conversation the terminal had; 'restarted' ends the agent's program first and loads
 * that conversation again; 'new' leaves it for a new one; an id loads that conversation.
 */
export type Conversation = 'kept' | 'restarted' | 'new' | { load: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (isRecord(error)) return text(error.message) || text(error.error) || JSON.stringify(error)
  return String(error)
}

const failed = (agent: OfferedAgent | null, code: string, message: string, signIn = '', detail = ''): OpenedSession =>
  ({ ok: false, agent, failure: { code, message, signIn, ...(detail ? { detail } : {}) } })

// A session of the host's that is one of these agents' says which agent it is. What the host
// answers for a terminal without a session of ours (nothing, or what it remembers of another
// agent's session) does not.
export async function liveState(terminalId: string): Promise<Record<string, unknown> | null> {
  const state: unknown = await Promise.resolve(host.claude.getSessionState(terminalId)).catch(() => null)
  return isRecord(state) && isRecord(state.agent) ? state : null
}

// The folder a session works in. A worktree preset works in a git worktree of its own: made
// once, before the first start, and from then on the terminal's folder. A worktree that cannot
// be made fails the start, so a session never runs in the shared folder by accident.
async function sessionFolder(terminalId: string): Promise<
  { cwd: string; worktree: { worktreePath: string; worktreeBranch?: string } | null } | { failure: string }
> {
  const state = workspaceStore.getState()
  const terminal = state.terminals.find(item => item.id === terminalId)
  const workspace = state.workspaces.find(item => item.id === terminal?.workspaceId)
  const cwd = terminal?.cwd || workspace?.folderPath || ''
  if (!terminal || !isBacWorktreePreset(terminal.agentPreset)) return { cwd, worktree: null }
  const repository = workspace?.folderPath || cwd
  if (terminal.worktreePath) {
    // The app forgets its worktrees when it is closed. Told about this one again, it can remove
    // it when the terminal is closed; whether the folder is still there is the host's to say.
    await Promise.resolve(host.worktree.rehydrate(terminalId, repository, terminal.worktreePath, terminal.worktreeBranch ?? '')).catch(() => {})
    return { cwd: terminal.worktreePath, worktree: { worktreePath: terminal.worktreePath, worktreeBranch: terminal.worktreeBranch } }
  }
  let made: unknown
  try {
    made = await host.worktree.create(terminalId, repository, settingsStore.getSettings().worktreePnpmInstallEnabled === true)
  } catch (error) {
    return { failure: messageOf(error) }
  }
  if (!isRecord(made) || made.success !== true || !text(made.worktreePath)) {
    return { failure: isRecord(made) ? text(made.error) : '' }
  }
  const worktreePath = text(made.worktreePath)
  const worktreeBranch = text(made.branchName) || undefined
  if (!workspaceStore.getState().terminals.some(item => item.id === terminalId)) {
    // The terminal was closed while its worktree was being made. Closing it could not remove
    // what it did not know of yet, and nothing was done in the worktree.
    await Promise.resolve(host.worktree.remove(terminalId, true)).catch(() => {})
    return { failure: 'The terminal was closed.' }
  }
  workspaceStore.updateTerminalCwd(terminalId, worktreePath)
  workspaceStore.setTerminalWorktreeInfo(terminalId, worktreePath, worktreeBranch)
  return { cwd: worktreePath, worktree: { worktreePath, worktreeBranch } }
}

async function open(terminalId: string, conversation: Conversation): Promise<OpenedSession> {
  const preset = workspaceStore.getState().terminals.find(item => item.id === terminalId)?.agentPreset
  // A host that does not have the agent would start this preset as another agent's session, so
  // nothing is started before the host has said that it offers it.
  const agent = offeredAgentFor(preset, { known: true, agents: await refreshOfferedAgents() })
  if (!agent) return failed(null, 'not_offered', '')

  if (conversation === 'kept') {
    const state = await liveState(terminalId)
    if (state) return { ok: true, agent, state, notLoaded: false }
  } else if (conversation === 'restarted' || conversation === 'new') {
    // A start for a session that is running is "looking at it again", so it is let go of first.
    // When that fails the session still runs, and a start would only show it again.
    try {
      if (conversation === 'restarted') await host.claude.stopSession(terminalId)
      else await host.claude.resetSession(terminalId)
    } catch (error) {
      return failed(agent, 'start_failed', messageOf(error))
    }
    if (conversation === 'new') workspaceStore.setTerminalSdkSessionId(terminalId, undefined)
  }

  const folder = await sessionFolder(terminalId)
  if ('failure' in folder) return failed(agent, 'worktree_failed', folder.failure)
  // Read after the worktree step, which may have taken a while.
  const terminal = workspaceStore.getState().terminals.find(item => item.id === terminalId)
  if (!terminal) return failed(agent, 'start_failed', 'The terminal was closed.')
  const load = isRecord(conversation) ? conversation.load : conversation === 'new' ? undefined : terminal.sdkSessionId
  const permissionMode = modeOf(terminal.permissionMode)

  let started: unknown
  try {
    started = await host.claude.startSession(terminalId, {
      cwd: folder.cwd,
      agentPreset: terminal.agentPreset,
      permissionMode,
      ...(terminal.model ? { model: terminal.model } : {}),
      // The conversation is loaded by the start itself: a long one takes longer than the host
      // waits for a resume.
      ...(load ? { sdkSessionId: load } : {}),
      ...(folder.worktree ? { useWorktree: true, ...folder.worktree } : {}),
    })
  } catch (error) {
    return failed(agent, 'start_failed', messageOf(error))
  }
  if (!isRecord(started) || started.ok !== true) {
    const refused = isRecord(started) ? started : {}
    return failed(agent, text(refused.code) || 'agent_failed', text(refused.error), text(refused.signIn), text(refused.detail))
  }
  // The conversation that runs now: the one asked for, or a new one when that could not be loaded.
  workspaceStore.setTerminalSdkSessionId(terminalId, text(started.sdkSessionId) || undefined)
  const state = await liveState(terminalId)
  return state
    ? { ok: true, agent, state, notLoaded: started.stale === true }
    : failed(agent, 'start_failed', 'The session was started, but the host does not show it.')
}

const opening = new Map<string, Promise<unknown>>()

/**
 * Opens the session of a terminal and says what came of it; it does not throw. One at a time for
 * a terminal: a second opening waits for the first and then looks at what that left, so a
 * worktree is not made twice and a conversation is not started twice.
 */
export function openAgentSession(terminalId: string, conversation: Conversation = 'kept'): Promise<OpenedSession> {
  const before = opening.get(terminalId) ?? Promise.resolve()
  const next = before.then(() => open(terminalId, conversation).catch(error => failed(null, 'start_failed', messageOf(error))))
  opening.set(terminalId, next)
  void next.then(() => { if (opening.get(terminalId) === next) opening.delete(terminalId) })
  return next
}

/**
 * What came of a message handed to the host: the agent has it ('sent'); it still waits behind the
 * running turn, after the host stopped waiting for the answer ('waiting'); the host answered that
 * it never reached the agent ('notSent'); or the host could not be asked ('failed').
 */
export type HandOver = { kind: 'sent' } | { kind: 'waiting' } | { kind: 'notSent' } | { kind: 'failed'; error: string }

// What the host says when it stopped waiting for the answer: this computer's, or that of the
// connection to a remote host. Both wait five minutes.
const HOST_STOPPED_WAITING = /^(?:sidecar: timeout waiting for |Remote invoke timeout: )/

/**
 * Hands a message to the host. `queued`: a turn is running, so the message waits for it, and the
 * host answers only once the agent has the message.
 */
export async function handOverMessage(
  terminalId: string, words: string, images: string[], id: string, { queued = false }: { queued?: boolean } = {},
): Promise<HandOver> {
  let answer: unknown
  try {
    answer = await host.claude.sendMessage(terminalId, words, images.length ? images : undefined, undefined, { id })
  } catch (error) {
    const message = messageOf(error)
    // Behind a turn longer than the host waits, a message is still in the session's hands: it runs
    // after that turn, or the session tells the windows that it dropped it. Sent again, it would
    // run twice.
    if (queued && HOST_STOPPED_WAITING.test(message)) return { kind: 'waiting' }
    return { kind: 'failed', error: message }
  }
  // The host answers "not ok" only for a message the agent never got: dropped while it waited
  // behind a turn, its session stopped, or refused before it was handed over.
  return isRecord(answer) && answer.ok === false ? { kind: 'notSent' } : { kind: 'sent' }
}
