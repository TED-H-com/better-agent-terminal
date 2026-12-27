import assert from 'node:assert/strict'
import test from 'node:test'
import { bridge } from './bridge.ts'
import {
  bindPermissionScope, modeOf, permissionScope, permissionsForNewTerminal,
  readDefaultMode, saveDefaultMode,
} from '../../../renderer/src/bac/agent-permissions.ts'
import { setSessionPermissionMode } from '../../../renderer/src/bac/agent-session.ts'

test('permissions start with Ask and are opt-in per local profile, remote destination and agent', () => {
  const data = new Map<string, string>()
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    },
  })
  assert.equal(modeOf('auto'), 'default')
  assert.equal(modeOf('plan'), 'default')
  assert.equal(modeOf(null), 'default')
  assert.equal(saveDefaultMode(null, 'agy', 'bypassPermissions'), false)
  bindPermissionScope('profile-a', false, null, null)
  const local = permissionScope()
  assert.equal(readDefaultMode(local, 'agy'), 'default')
  assert.equal(saveDefaultMode(local, 'agy', 'bypassPermissions'), true)
  assert.deepEqual(permissionsForNewTerminal('agy-agent'), { permissionMode: 'bypassPermissions' })
  assert.deepEqual(permissionsForNewTerminal('agy-agent-worktree'), { permissionMode: 'bypassPermissions' })
  for (const preset of [undefined, 'grok-agent', 'claude-code', 'codex-agent', 'agy']) {
    assert.deepEqual(permissionsForNewTerminal(preset), {})
  }

  bindPermissionScope('profile-b', false, null, null)
  assert.deepEqual(permissionsForNewTerminal('agy-agent'), {})
  assert.equal(saveDefaultMode(local, 'agy', 'acceptEdits'), false, 'a stale form cannot change another profile')
  bindPermissionScope('profile-a', true, null, 'main')
  assert.equal(permissionScope(), null)
  bindPermissionScope('profile-a', true, 'test-a:9876', 'main')
  assert.deepEqual(permissionsForNewTerminal('agy-agent'), {})
  assert.equal(saveDefaultMode(permissionScope(), 'grok', 'dontAsk'), true)
  assert.deepEqual(permissionsForNewTerminal('grok-agent-worktree'), { permissionMode: 'dontAsk' })
  bindPermissionScope('profile-a', true, 'test-b:9876', 'main')
  assert.deepEqual(permissionsForNewTerminal('grok-agent-worktree'), {})
  bindPermissionScope('profile-a', true, 'test-a:9876', 'alternate')
  assert.deepEqual(permissionsForNewTerminal('grok-agent-worktree'), {})
  bindPermissionScope('profile-a', false, null, null)
  assert.equal(readDefaultMode(local, 'agy'), 'bypassPermissions')
  for (const key of data.keys()) data.set(key, 'unknown')
  assert.deepEqual(permissionsForNewTerminal('agy-agent'), {})
  assert.equal(saveDefaultMode(local, 'agy', 'default'), true)
  Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new Error('storage denied') } })
  assert.equal(readDefaultMode(local, 'agy'), 'default')
  assert.equal(saveDefaultMode(local, 'agy', 'bypassPermissions'), false)
})

test('the client requires an affirmative host response before changing a live mode', async () => {
  bridge.forget()
  for (const value of [null, false, {}, 'true']) {
    bridge.answer('claude_set_permission_mode', value)
    assert.equal(await setSessionPermissionMode('t', 'bypassPermissions'), false)
  }
  bridge.answer('claude_set_permission_mode', () => { throw new Error('disconnected') })
  await assert.rejects(setSessionPermissionMode('t', 'bypassPermissions'), /disconnected/)
  bridge.answer('claude_set_permission_mode', true)
  assert.equal(await setSessionPermissionMode('t', 'dontAsk'), true)
  assert.deepEqual(bridge.of('claude_set_permission_mode').slice(-1)[0]?.args, { sessionId: 't', mode: 'dontAsk' })
  assert.equal(bridge.of('workspace_save').length, 0)
})
