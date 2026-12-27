import { parseConnectionUrl } from '../utils/connection-url'

export interface PairingTarget {
  id: string
  name: string
  type: string
  remoteHost?: string
  remotePort?: number
  remoteFingerprint?: string
  remoteProfileId?: string
  sshTarget?: string
}

export function needsPairing(profile: PairingTarget & {remoteToken?: string}) {
  return profile.type === 'remote' && Boolean(profile.remoteHost && profile.remoteFingerprint) && !profile.remoteToken?.trim()
}

export function sameTarget(a: PairingTarget, b: PairingTarget): boolean {
  return a.id === b.id && a.type === 'remote' && b.type === 'remote'
    && a.remoteHost === b.remoteHost && a.remotePort === b.remotePort && a.sshTarget === b.sshTarget
    && a.remoteProfileId === b.remoteProfileId && Boolean(a.remoteFingerprint)
    && a.remoteFingerprint === b.remoteFingerprint
}

export function pairingInput(raw: string, pin: string) {
  const value = raw.trim()
  if (!value || /[\x00-\x20]/.test(value)) return null
  if (!value.includes('://')) return value
  if (!value.toLowerCase().startsWith('wss://')) return null
  const parsed = parseConnectionUrl(value)
  // Never replace a saved route or a pin from a pasted link.
  return parsed && parsed.fingerprint.toUpperCase() === pin.toUpperCase() ? parsed.token : null
}
