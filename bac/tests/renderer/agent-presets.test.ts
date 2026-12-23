// The presets of these agents as the rest of the app sees them.

import assert from 'node:assert/strict'
import test from 'node:test'
import './bridge.ts' // first: it stands in for the app
import { BAC_AGENT_PRESETS, isBacAgentPreset, isBacWorktreePreset } from '../../../renderer/src/bac/agent-presets.ts'
import { sdkSessionRuntimeFamily, workspaceStore } from '../../../renderer/src/stores/workspace-store.ts'
import { AGENT_PRESETS, getAgentPreset } from '../../../renderer/src/types/agent-presets.ts'
import { groupAgentPresetsForMenu } from '../../../renderer/src/utils/agent-preset-menu.ts'

const OWN = ['agy-agent', 'agy-agent-worktree', 'grok-agent', 'grok-agent-worktree']

test('the presets are in the list of the app, each id once, before the plain terminal', () => {
  assert.deepEqual(BAC_AGENT_PRESETS.map(preset => preset.id), OWN)
  const ids = AGENT_PRESETS.map(preset => preset.id as string)
  // An id that the app's own list also has would make two presets answer to one name.
  assert.deepEqual(ids.filter((id, index) => ids.indexOf(id) !== index), [])
  for (const preset of BAC_AGENT_PRESETS) {
    assert.ok(ids.includes(preset.id), preset.id)
    assert.ok(ids.indexOf(preset.id) < ids.indexOf('none'), preset.id)
    assert.deepEqual(getAgentPreset(preset.id), preset)
  }
})

test('a preset is told from the presets of the other agents', () => {
  for (const id of OWN) assert.equal(isBacAgentPreset(id), true, id)
  for (const other of ['claude-code', 'claude-code-worktree', 'codex-agent', 'none', 'agy', 'grok-agent ', '', null, undefined]) {
    assert.equal(isBacAgentPreset(other), false, String(other))
    assert.equal(isBacWorktreePreset(other), false, String(other))
  }
  assert.deepEqual(OWN.filter(id => isBacWorktreePreset(id)), ['agy-agent-worktree', 'grok-agent-worktree'])
})

test('a saved terminal and a saved default keep the preset, and the terminal gets its name', () => {
  ;(workspaceStore as unknown as { applySerializedData(data: string): void }).applySerializedData(JSON.stringify({
    workspaces: [{ id: 'ws', name: 'App', folderPath: '/work/app', createdAt: 1, defaultAgent: 'agy-agent' }],
    activeWorkspaceId: 'ws',
    terminals: OWN.map(id => ({ id: `terminal-${id}`, workspaceId: 'ws', agentPreset: id, title: 'An older title' })),
  }))
  const state = workspaceStore.getState()
  assert.equal(state.workspaces[0].defaultAgent, 'agy-agent')
  assert.deepEqual(state.terminals.map(terminal => terminal.agentPreset), OWN)
  assert.deepEqual(state.terminals.map(terminal => terminal.title), BAC_AGENT_PRESETS.map(preset => preset.name))
})

test('the menus list them with the agents, the worktree ones under the worktrees', () => {
  const groups = groupAgentPresetsForMenu(AGENT_PRESETS)
  const own = (presets: { id: string }[]) => presets.map(preset => preset.id).filter(id => OWN.includes(id)).sort()
  assert.deepEqual(own(groups.standardAgents), ['agy-agent', 'grok-agent'])
  assert.deepEqual(own(groups.worktreeAgents), ['agy-agent-worktree', 'grok-agent-worktree'])
  assert.deepEqual(own([...groups.standardCli, ...groups.worktreeCli]), [])
})

test('their sessions are not taken for sessions of the agents the app runs itself', () => {
  for (const id of OWN) assert.equal(sdkSessionRuntimeFamily(id as Parameters<typeof sdkSessionRuntimeFamily>[0]), null, id)
})
