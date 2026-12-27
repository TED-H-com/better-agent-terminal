import assert from 'node:assert/strict'
import test from 'node:test'
import { projectOverview } from '../../../renderer/src/bac/workspace-overview.ts'
import { needsPairing, pairingInput, sameTarget } from '../../../renderer/src/bac/pairing.ts'
import type { TerminalInstance } from '../../../renderer/src/types/index.ts'

test('overview uses exact workspace identity and deduplicates worktrees', () => {
  const session = (id: string, extra: Partial<TerminalInstance> = {}) => ({
    id, title: id, type: 'terminal', workspaceId: 'project', cwd: '/shared', scrollbackBuffer: [], ...extra,
  } as TerminalInstance)
  const rows = [
    session('running', {isAgentRunning:true, worktreePath:'/work'}),
    session('other', {workspaceId:'another', isAgentRunning:true, hasPendingAction:true}),
    session('waiting', {isAgentRunning:true, hasPendingAction:true, worktreePath:'/work'}),
    session('idle'),
  ]
  const summary = projectOverview('project', rows)
  assert.deepEqual(summary.rows.map(row => row.id), ['waiting','running','idle'])
  assert.equal(summary.running, 1)
  assert.equal(summary.worktrees, 1)
  assert.equal(summary.attention, 1)
  assert.equal(projectOverview('empty', rows).rows.length, 0)
  assert.equal(rows[0].id, 'running')
})

test('pairing requires the selected remote, an unchanged pin and an empty slot', () => {
  const profile = { type:'remote', id:'local', name:'label', remoteHost:'example.test', remoteFingerprint:'AB:CD' }
  assert.equal(needsPairing(profile), true)
  assert.equal(needsPairing({...profile,remoteToken:'existing'}), false)
  assert.equal(needsPairing({...profile,type:'local'}), false)
  assert.equal(sameTarget(profile,{...profile,remoteHost:'other.test'}), false)
  assert.equal(sameTarget(profile,{...profile,remoteProfileId:'other'}), false)
  assert.equal(sameTarget(profile,{...profile,sshTarget:'other'}), false)
  assert.equal(pairingInput('   ', 'AB:CD'), null)
  assert.equal(pairingInput('wss://example.test?fp=EF&token=fixture','AB:CD'), null)
  assert.equal(pairingInput('wss://example.test?fp=ab:cd&token=fixture','AB:CD'), 'fixture')
  assert.equal(pairingInput('fixture', 'AB:CD'), 'fixture')
})

test('extensionless Suite imports resolve unambiguously on case-insensitive desktops', async () => {
  const { readdir } = await import('node:fs/promises')
  const paths = await readdir(new URL('../../../renderer/src/bac/', import.meta.url))
  const modules = paths.filter(p => /\.tsx?$/.test(p)).map(p => p.toLowerCase().replace(/\.tsx?$/, ''))
  assert.equal(new Set(modules).size, modules.length, 'component and helper names must have distinct stems')
})
