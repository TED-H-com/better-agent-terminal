import type { TerminalInstance } from '../types'

export function sessionState(row: TerminalInstance) {
  if (row.hasPendingAction) return 'waiting'
  if (row.runtimeError) return 'error'
  if (row.isAgentRunning) return 'running'
  return 'idle'
}

const priority = { waiting: 0, error: 1, running: 2, idle: 3 }

export function projectOverview(workspaceId: string, all: readonly TerminalInstance[]) {
  const rows = all.filter(row => row.workspaceId === workspaceId).sort((a, b) =>
    priority[sessionState(a)] - priority[sessionState(b)] || (b.lastActivityTime ?? 0) - (a.lastActivityTime ?? 0))
  return {
    rows,
    running: rows.filter(row => sessionState(row) === 'running').length,
    attention: rows.filter(row => row.hasPendingAction || row.runtimeError).length,
    worktrees: new Set(rows.map(row => row.worktreePath).filter(Boolean)).size,
  }
}
