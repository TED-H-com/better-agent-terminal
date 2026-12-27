import { touchBoundedLru } from '../utils/bounded-lru'
import type { MessageFilterFlags } from '../components/messageSkip'

// Pinned PTYs, running jobs and prompts do not compete with recent conversations.
// Retain only visited panels. Mounting every inactive agent would open sessions.
export function visitPanel(
  previous: Set<string>, active: string | undefined, live: Set<string>, pinned: Set<string>, idleLimit = 8,
): Set<string> {
  const surviving = [...previous].filter(id => live.has(id))
  const kept = surviving.length === previous.size ? previous : new Set(surviving)
  if (!active || !live.has(active)) return kept
  const pinnedCount = [...kept].filter(id => pinned.has(id)).length
    + Number(pinned.has(active) && !kept.has(active))
  return touchBoundedLru(kept, active, idleLimit + pinnedCount, pinned)
}

// Scoped to a single WorkspaceView. Never send presentation state to a host.
export class PanelFilters {
  private readonly values = new Map<string, MessageFilterFlags>()
  get(id: string): MessageFilterFlags {
    return this.values.get(id) ?? {
      showUserMsg: true, showAssistantMsg: true, showToolMsg: true, showThinkingMsg: true,
    }
  }
  toggle(id: string, key: keyof MessageFilterFlags): MessageFilterFlags {
    const prior = this.get(id)
    const next = { ...prior, [key]: !prior[key] }
    this.values.set(id, next)
    return next
  }
  prune(live: Set<string>) {
    for (const id of this.values.keys()) if (!live.has(id)) this.values.delete(id)
  }
}

export function assistantVisible(
  message: { content?: string; thinking?: string }, showText: boolean, showThinking: boolean,
): boolean {
  return Boolean((showText && message.content) || (showThinking && message.thinking))
}
