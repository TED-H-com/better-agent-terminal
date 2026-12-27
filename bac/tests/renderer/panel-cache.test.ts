import assert from 'node:assert/strict'
import test from 'node:test'
import { PanelFilters, visitPanel, assistantVisible } from '../../../renderer/src/bac/panel-cache.ts'
import { classifyHiddenKind } from '../../../renderer/src/components/messageSkip.tsx'
import type { ClaudeMessage } from '../../../renderer/src/types/claude-agent.ts'

test('all sixteen filter combinations keep thinking and text independent', () => {
  const filter = new PanelFilters()
  for (let mask = 0; mask < 16; mask++) {
    const id = String(mask)
    const keys = Object.keys(filter.get(id)) as Array<keyof ReturnType<typeof filter.get>>
    keys.forEach((key, index) => {
      if (mask & (1 << index)) filter.toggle(id, key)
    })
    const f = filter.get(id)
    for (const [content, thinking] of [['', 'reason'], ['answer', 'reason'], ['answer', '']]) {
      const msg = { role: 'assistant', content, thinking } as ClaudeMessage
      const visible = Boolean((!(mask & 2) && content) || (!(mask & 8) && thinking))
      assert.equal(assistantVisible(msg, f.showAssistantMsg, f.showThinkingMsg), visible)
      assert.equal(classifyHiddenKind(msg, f) === null, visible)
    }
    assert.equal(classifyHiddenKind({role: 'user', content:'hi'} as ClaudeMessage, f) === null, !(mask & 1))
    assert.equal(f.showToolMsg, !(mask & 4))
  }
})

test('a pinned terminal cannot evict recent conversations or share per-session filters', () => {
  const live = new Set(['pty', 'pending', '1', '2', '3', '4'])
  const filters = new PanelFilters()
  let kept = new Set<string>()
  for (const id of [...live, '2', '3']) {
    kept = visitPanel(kept, id, live, new Set(['pty', 'pending']))
  }
  assert.equal(kept.size, 6)
  filters.toggle('2', 'showAssistantMsg')
  assert.equal(filters.get('2').showThinkingMsg, true)
  assert.equal(filters.get('3').showAssistantMsg, true)
  assert.equal(new PanelFilters().get('2').showAssistantMsg, true)
  kept = visitPanel(kept, '1', live, new Set(['pty', 'pending']), 2)
  assert.deepEqual([...kept], ['pty', 'pending', '3', '1'])
  assert.equal(filters.get('2').showAssistantMsg, false)
  live.delete('2')
  filters.prune(live)
  assert.equal(filters.get('2').showAssistantMsg, true)
  assert.equal(visitPanel(kept, undefined, new Set(), new Set()).size, 0)
})
