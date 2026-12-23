// A stand-in for the app behind the page. The page asks the app to run commands; here they are
// recorded and answered by the test, so what the page asks for can be checked without an app.
//
// Import this file before the modules under test: it puts the stand-in in place when it is
// loaded, and some of those modules look for the app when they are loaded themselves.

export interface Call {
  cmd: string
  args: Record<string, unknown>
}

type Answer = (args: Record<string, unknown>) => unknown

export interface Bridge {
  /** Every command the page asked for, in order. */
  calls: Call[]
  /** What a command answers from now on: a value, or a function that may throw to refuse. */
  answer(cmd: string, value: unknown): void
  /** The calls of these commands, in the order they were made. */
  of(...cmds: string[]): Call[]
  /** The names of the calls of these commands, in the order they were made. */
  order(...cmds: string[]): string[]
  forget(): void
}

function installBridge(): Bridge {
  const calls: Call[] = []
  const answers = new Map<string, Answer>()
  ;(globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        calls.push({ cmd, args })
        return answers.get(cmd)?.(args)
      },
    },
    batAppAPI: { debug: { isDebugMode: false } },
    location: { search: '' },
  }
  const of = (...cmds: string[]) => calls.filter(call => cmds.includes(call.cmd))
  return {
    calls,
    answer(cmd, value) {
      answers.set(cmd, typeof value === 'function' ? (value as Answer) : () => value)
    },
    of,
    order: (...cmds) => of(...cmds).map(call => call.cmd),
    forget() { calls.length = 0 },
  }
}

export const bridge = installBridge()

/** The calls of the app's own command for these agents with this operation. */
export function agentCalls(op: string): Call[] {
  return bridge.of('bac_agents').filter(call => call.args.op === op)
}
