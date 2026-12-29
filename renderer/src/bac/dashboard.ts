import { invoke } from '@tauri-apps/api/core'
import { host } from '../host-api'
import { settingsStore } from '../stores/settings-store'

export type DashboardOp = 'status' | 'choose' | 'open' | 'start' | 'stop' | 'share' | 'unshare'

const runtimes = {
  unset: 'dashboard.unset',
  invalid: 'dashboard.invalid',
  outdated: 'dashboard.outdated',
  ready: 'dashboard.ready',
} as const

const states = {
  unknown: 'dashboard.unknown',
  running: 'dashboard.running',
  stopped: 'dashboard.stopped',
  stopping: 'dashboard.stopping',
  recovery: 'dashboard.recovery',
} as const

const notices = {
  pickInvalid: 'dashboard.pickInvalid',
  pickOutdated: 'dashboard.pickOutdated',
  busy: 'dashboard.busy',
  refused: 'dashboard.refused',
  stillStopping: 'dashboard.stillStopping',
  newerData: 'dashboard.newerData',
  failed: 'dashboard.failed',
  inProgress: 'dashboard.inProgress',
} as const

// Given by the page itself when it refuses to go on with the sharing; a reply of
// the app never carries them.
const refusals = {
  shareTailscale: 'dashboard.shareTailscale',
  shareNotStarted: 'dashboard.shareNotStarted',
} as const

const sharings = {
  off: 'dashboard.sharingOff',
  shared: 'dashboard.sharingShared',
  serverStopped: 'dashboard.sharingServerStopped',
  notLoopback: 'dashboard.sharingNotLoopback',
  failed: 'dashboard.sharingFailed',
  unsupported: 'dashboard.sharingUnsupported',
} as const

export interface DashboardReply {
  runtime: keyof typeof runtimes
  version: string | null
  program: string | null
  central: keyof typeof states
  window: boolean
  notice: keyof typeof notices | keyof typeof refusals | null
  sharing: keyof typeof sharings
}

function known(values: object, key: unknown): boolean {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(values, key)
}

function valid(value: unknown): value is DashboardReply {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 7) return false
  const { runtime, version, program, central, window, notice, sharing } = value as Partial<DashboardReply>
  if (!known(runtimes, runtime) || !known(states, central) || typeof window !== 'boolean') return false
  if (!known(sharings, sharing)) return false
  if (notice !== null && !known(notices, notice)) return false
  if (version !== null && (typeof version !== 'string' || !/^[a-z0-9.+_-]{1,128}$/i.test(version))) return false
  if (program !== null && (typeof program !== 'string' || !/^(?:\/|[a-z]:[\\/]|\\\\)./i.test(program) || program.includes('\0'))) return false
  if (runtime === 'ready' && (!version || !program)) return false
  if (runtime === 'unset' && (program || version || central !== 'unknown')) return false
  if (central === 'running' && (runtime !== 'ready' || notice === 'failed')) return false
  return true
}

// Always ask the local desktop, including in a window connected to a remote host.
export async function dashboard(op: DashboardOp): Promise<DashboardReply> {
  try {
    const result = await invoke<unknown>('bac_dashboard', { op })
    if (valid(result)) return result
  } catch {
    // Never display an exception from the native boundary.
  }
  return { runtime: 'invalid', version: null, program: null, central: 'unknown', window: false, notice: 'failed', sharing: 'failed' }
}

// An explicit workspace click is the sole scoped navigation. The native
// window verifies its connection. A rejected selection never opens the fleet.
export async function openWorkspaceMap(workspaceId: string, remoteProfileId: string | null): Promise<boolean> {
  if (!workspaceId || remoteProfileId === '') return false
  try {
    const reply = await invoke<unknown>('bac_dashboard', { op: 'workMap', workspaceId, remoteProfileId })
    return valid(reply) && reply.window && reply.notice === null
  } catch {
    return false
  }
}

// Runs only after the person has confirmed in the dialog. A stopped server is
// started the way the Settings panel starts it, with the saved port and interface
// and its defaults; a running one is never restarted. Then the app writes the
// files, and only when it answers that they are shared does upstream's own setting
// start the server with the application from now on.
export async function allowSharing(): Promise<DashboardReply> {
  let running = false
  try {
    running = (await host.remote.serverStatus() as { running?: unknown } | null)?.running === true
  } catch {
    // Started like a stopped server; a failed start ends below.
  }
  if (!running) {
    const settings = settingsStore.getSettings()
    const bindInterface = settings.remoteServerBindInterface || 'localhost'
    // The page cannot know whether a Tailscale address exists. Without one the
    // server would listen on the loopback address, but with one it would listen on
    // the tailnet and nothing could be shared, so nothing is started at all.
    if (bindInterface === 'tailscale') return refused('shareTailscale')
    let started = false
    try {
      const result = await host.remote.startServer({ port: settings.remoteServerPort || 9876, bindInterface })
      started = typeof result === 'object' && result !== null && !('error' in result)
    } catch {
      // The reason is not shown.
    }
    if (!started) return refused('shareNotStarted')
  }
  const reply = await dashboard('share')
  if (reply.sharing === 'shared') settingsStore.setRemoteServerAutoStart(true)
  return reply
}

// The sharing as the app sees it, with the reason the page did not go on.
async function refused(notice: keyof typeof refusals): Promise<DashboardReply> {
  return { ...await dashboard('status'), notice }
}

// Removes the two files; the server keeps running and no setting changes.
export function stopSharing(): Promise<DashboardReply> {
  return dashboard('unshare')
}

export function presentation(reply: DashboardReply) {
  const available = reply.runtime === 'ready' && reply.central !== 'stopping'
  return {
    runtime: runtimes[reply.runtime],
    central: states[reply.central],
    notice: reply.notice && { ...notices, ...refusals }[reply.notice],
    open: reply.window ? 'dashboard.focus' : 'dashboard.open',
    canOpen: reply.window || (available && reply.central !== 'stopped'),
    canStart: reply.runtime === 'ready',
    canStop: available && reply.central !== 'stopped',
    sharing: sharings[reply.sharing],
    // Where sharing is not available on this system, neither is offered.
    canShare: reply.sharing !== 'shared' && reply.sharing !== 'unsupported',
    canUnshare: reply.sharing !== 'off' && reply.sharing !== 'unsupported',
  } as const
}
