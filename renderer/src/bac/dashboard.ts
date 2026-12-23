import { invoke } from '@tauri-apps/api/core'

export type DashboardOp = 'status' | 'choose' | 'open' | 'start' | 'stop'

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

export interface DashboardReply {
  runtime: keyof typeof runtimes
  version: string | null
  program: string | null
  central: keyof typeof states
  window: boolean
  notice: keyof typeof notices | null
}

function known(values: object, key: unknown): boolean {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(values, key)
}

function valid(value: unknown): value is DashboardReply {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 6) return false
  const { runtime, version, program, central, window, notice } = value as Partial<DashboardReply>
  if (!known(runtimes, runtime) || !known(states, central) || typeof window !== 'boolean') return false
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
  return { runtime: 'invalid', version: null, program: null, central: 'unknown', window: false, notice: 'failed' }
}

export function presentation(reply: DashboardReply) {
  const available = reply.runtime === 'ready' && reply.central !== 'stopping'
  return {
    runtime: runtimes[reply.runtime],
    central: states[reply.central],
    notice: reply.notice && notices[reply.notice],
    open: reply.window ? 'dashboard.focus' : 'dashboard.open',
    canOpen: reply.window || (available && reply.central !== 'stopped'),
    canStart: reply.runtime === 'ready',
    canStop: available && reply.central !== 'stopped',
  } as const
}
