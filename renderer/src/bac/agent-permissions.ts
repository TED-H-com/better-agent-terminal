// BAT answers ACP session/request_permission. Agent-native modes (for example a
// planning mode) are separate and remain under the agent's own controls.
import { isBacAgentPreset } from './agent-presets'

export const PERMISSION_MODES = ['default', 'acceptEdits', 'dontAsk', 'bypassPermissions'] as const
export type AcpPermissionMode = typeof PERMISSION_MODES[number]

export const modeOf = (value: unknown): AcpPermissionMode =>
  PERMISSION_MODES.find(mode => mode === value) ?? 'default'

// Each webview has its own active profile but shares local storage with other
// windows. A remote profile must match both the local alias and its destination.
// A missing binding must never fall back to another profile's permissions.
let scope: string | null = null
const listeners = new Set<() => void>()
export const permissionScope = () => scope
export const subscribePermissionScope = (notify: () => void) => {
  listeners.add(notify)
  return () => { listeners.delete(notify) }
}

export function bindPermissionScope(
  profile: string | null, remote: boolean, origin: string | null, hostProfile: string | null,
): void {
  const next = !profile || (remote && (!origin || !hostProfile))
    ? null
    : JSON.stringify(remote ? [profile, origin, hostProfile] : [profile])
  if (scope === next) return
  scope = next
  for (const notify of listeners) notify()
}

const preferenceKey = (binding: string, agent: string) => `bat:acp:permission:v1:${binding}:${agent}`

export function readDefaultMode(binding: string | null, agent: string): AcpPermissionMode {
  if (!binding || binding !== scope) return 'default'
  try {
    return modeOf(window.localStorage.getItem(preferenceKey(binding, agent)))
  } catch {
    return 'default'
  }
}

export function saveDefaultMode(binding: string | null, agent: string, mode: AcpPermissionMode): boolean {
  if (!binding || binding !== scope || mode !== modeOf(mode)) return false
  try {
    const key = preferenceKey(binding, agent)
    if (mode === 'default') window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, mode)
    return readDefaultMode(binding, agent) === mode
  } catch {
    return false
  }
}

// Applied exactly once when creating a terminal. A restored terminal, including
// a legacy one with no recorded mode, never inherits a new permissive default.
export function permissionsForNewTerminal(preset: string | undefined): { permissionMode?: AcpPermissionMode } {
  if (!preset || !isBacAgentPreset(preset)) return {}
  const mode = readDefaultMode(scope, preset.split('-')[0])
  return mode === 'default' ? {} : { permissionMode: mode }
}
