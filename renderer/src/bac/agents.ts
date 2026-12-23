// What the host of this window offers of the agents that run in their own programs, and the calls
// about them. All of these go through one command of the app, `bac_agents`. The sessions are
// started, sent to and stopped with the session calls that every agent uses (host.claude.*).

import { invoke } from '@tauri-apps/api/core'
import { host } from '../host-api'
import { isBacAgentPreset } from './agent-presets'
import { commandsOf, type AgentCommand } from './agent-timeline'

export interface OfferedAgent {
  id: string
  name: string
  presets: string[]
  command: string
  args: string[]
  defaultCommand: string
  defaultArgs: string[]
  /** The environment variables the user set for the agent's program. */
  env: Record<string, string>
  /** The program that would be started, or null when it is not installed where the host looks. */
  path: string | null
  available: boolean
  /** The user changed how this agent is started. */
  custom: boolean
  /** What the user runs in a terminal to sign in. */
  signIn: string
  /**
   * The agent is on a remote host. That host says that it has the agent and never how it starts
   * it, so the fields about that are empty, and they are set on the host itself.
   */
  remote: boolean
}

export interface AgentControlOption {
  value: string
  name: string
  description: string
}

/** One thing the agent lets the user choose for a session: its model, its mode, or another option. */
export interface AgentControl {
  id: string
  kind: string
  name: string
  description: string
  value: string | null
  options: AgentControlOption[]
}

export interface AgentControls {
  revision: number
  controls: AgentControl[]
  /** The commands the agent has published for this session. */
  commands: AgentCommand[]
  /** The agent takes images with a message. */
  images: boolean
}

export interface AgentConversation {
  sdkSessionId: string
  timestamp: number
  preview: string
}

type Operation = 'list' | 'configure' | 'sessions' | 'controls' | 'setControl' | 'updatePolicy'

const call = (op: Operation, params?: Record<string, unknown>): Promise<unknown> =>
  invoke<unknown>('bac_agents', { op, params: params ?? null })

export async function updatesWithheld(): Promise<boolean> {
  return (await call('updatePolicy')) !== null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

function agentsOf(value: unknown): OfferedAgent[] {
  if (!Array.isArray(value)) return []
  const agents: OfferedAgent[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id) continue
    agents.push({
      id: item.id,
      name: typeof item.name === 'string' && item.name ? item.name : item.id,
      presets: texts(item.presets),
      command: typeof item.command === 'string' ? item.command : '',
      args: texts(item.args),
      defaultCommand: typeof item.defaultCommand === 'string' ? item.defaultCommand : '',
      defaultArgs: texts(item.defaultArgs),
      env: Object.fromEntries(Object.entries(isRecord(item.env) ? item.env : {})
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
      path: typeof item.path === 'string' && item.path ? item.path : null,
      available: item.available === true,
      custom: item.custom === true,
      signIn: typeof item.signIn === 'string' ? item.signIn : '',
      remote: item.remote === true,
    })
  }
  return agents
}

function controlsOf(value: unknown): AgentControls | null {
  if (!isRecord(value)) return null
  const controls: AgentControl[] = []
  for (const item of Array.isArray(value.controls) ? value.controls : []) {
    if (!isRecord(item) || typeof item.id !== 'string') continue
    const options: AgentControlOption[] = []
    for (const option of Array.isArray(item.options) ? item.options : []) {
      if (!isRecord(option) || typeof option.value !== 'string') continue
      options.push({
        value: option.value,
        name: typeof option.name === 'string' && option.name ? option.name : option.value,
        description: typeof option.description === 'string' ? option.description : '',
      })
    }
    if (!options.length) continue
    controls.push({
      id: item.id,
      kind: typeof item.kind === 'string' ? item.kind : 'other',
      name: typeof item.name === 'string' && item.name ? item.name : item.id,
      description: typeof item.description === 'string' ? item.description : '',
      value: typeof item.value === 'string' ? item.value : null,
      options,
    })
  }
  return {
    revision: typeof value.revision === 'number' ? value.revision : 0,
    controls,
    commands: commandsOf(value.commands),
    images: value.images === true,
  }
}

// --- what the host offers ----------------------------------------------------------------------

export interface OfferedAgents {
  /** The host answered. Until then nothing is known, which is not the same as "offers none". */
  known: boolean
  agents: OfferedAgent[]
}

let offered: OfferedAgents = { known: false, agents: [] }
let asking: Promise<OfferedAgent[]> | null = null
const listeners = new Set<() => void>()

function setOffered(agents: OfferedAgent[]): OfferedAgent[] {
  offered = { known: true, agents }
  for (const listener of [...listeners]) listener()
  return agents
}

export const offeredAgents = (): OfferedAgents => offered

export function subscribeOfferedAgents(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * Asks the host again. A host that does not have these agents (an upstream host, an older one, or
 * a host that this window reaches through another host) answers with no list, and a host that
 * cannot be asked counts the same: none are offered.
 */
export function refreshOfferedAgents(): Promise<OfferedAgent[]> {
  if (asking) return asking
  const request = call('list').then(agentsOf, () => []).then(setOffered)
  asking = request
  void request.finally(() => { if (asking === request) asking = null })
  return request
}

export const offeredAgentFor = (preset: string | null | undefined, from: OfferedAgents = offered): OfferedAgent | null =>
  (typeof preset === 'string' && from.agents.find(agent => agent.presets.includes(preset))) || null

/**
 * The session types a host supports, with the presets of the agents it offers added. The host's
 * own list never names them, and a host without these agents would start such a preset as another
 * agent's session, so only this answer makes them startable. What is not a list (the host could
 * not be asked) is passed on as it is.
 */
export async function withOfferedAgentPresets<T>(supported: T): Promise<T> {
  if (!Array.isArray(supported)) return supported
  const agents = await refreshOfferedAgents()
  const presets = agents.flatMap(agent => agent.presets).filter(isBacAgentPreset)
  return [...supported.filter(item => !presets.includes(item)), ...presets] as T
}

export interface AgentLaunchSettings {
  command?: string
  args?: string[]
  env?: Record<string, string>
}

/**
 * Stores how an agent is started on the host, in place of what was stored for it. Whatever is
 * left out goes back to the agent's default, so no settings at all put every default back.
 */
export async function configureAgent(id: string, settings: AgentLaunchSettings): Promise<OfferedAgent[]> {
  return setOffered(agentsOf(await call('configure', { id, settings })))
}

// --- calls about one session or folder ---------------------------------------------------------

export async function listAgentConversations(id: string, cwd: string): Promise<AgentConversation[]> {
  const found = await call('sessions', { id, cwd })
  const conversations: AgentConversation[] = []
  for (const item of Array.isArray(found) ? found : []) {
    if (!isRecord(item) || typeof item.sdkSessionId !== 'string' || !item.sdkSessionId) continue
    conversations.push({
      sdkSessionId: item.sdkSessionId,
      timestamp: typeof item.timestamp === 'number' ? item.timestamp : 0,
      preview: typeof item.preview === 'string' ? item.preview : '',
    })
  }
  return conversations
}

export const agentControls = async (sessionId: string): Promise<AgentControls | null> =>
  controlsOf(await call('controls', { sessionId }))

export const setAgentControl = async (sessionId: string, id: string, value: string): Promise<AgentControls | null> =>
  controlsOf(await call('setControl', { sessionId, id, value }))

// --- the terminal's lifecycle, called from the workspace ---------------------------------------

type AgentTerminal = { id: string; agentPreset?: string } | null | undefined

/**
 * Closing a terminal of these agents ends its session. The rest of closing stays the workspace's:
 * it removes the terminal and, when asked to, its worktree.
 */
export function stopBacAgentTerminal(terminal: AgentTerminal): void {
  if (!terminal || !isBacAgentPreset(terminal.agentPreset)) return
  void Promise.resolve(host.claude.stopSession(terminal.id)).catch(() => {})
}

const restarters = new Map<string, () => void>()

/** The panel of a terminal says how that terminal is restarted while the panel is shown. */
export function onBacAgentRestart(terminalId: string, restart: () => void): () => void {
  restarters.set(terminalId, restart)
  return () => { if (restarters.get(terminalId) === restart) restarters.delete(terminalId) }
}

/**
 * Restarts a terminal of these agents and says whether it was one. The panel knows the
 * conversation and the worktree, so it does the restart; without a panel the session is ended and
 * the conversation is loaded again when the terminal is next shown.
 */
export function restartBacAgentTerminal(terminal: AgentTerminal): boolean {
  if (!terminal || !isBacAgentPreset(terminal.agentPreset)) return false
  const restart = restarters.get(terminal.id)
  if (restart) restart()
  else stopBacAgentTerminal(terminal)
  return true
}
