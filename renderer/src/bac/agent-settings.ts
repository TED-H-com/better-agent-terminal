// The texts of the settings form for one agent, and what they stand for.

import type { AgentLaunchSettings, OfferedAgent } from './agents'

/**
 * The arguments a line of text stands for: separated by spaces, and a part in single or double
 * quotes is taken as it is, spaces included. null when a quote is not closed.
 */
export function splitArgs(line: string): string[] | null {
  const args: string[] = []
  let current: string | null = null
  let quote = ''
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = ''
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
      current ??= ''
    } else if (/\s/.test(char)) {
      if (current !== null) args.push(current)
      current = null
    } else {
      current = (current ?? '') + char
    }
  }
  if (quote) return null
  if (current !== null) args.push(current)
  return args
}

/** The line of text that stands for these arguments: splitArgs gives them back. */
export function joinArgs(args: readonly string[]): string {
  return args.map(arg => {
    if (arg !== '' && !/[\s"']/.test(arg)) return arg
    if (!arg.includes('"')) return `"${arg}"`
    if (!arg.includes("'")) return `'${arg}'`
    // Both kinds of quote: each stretch goes into the kind it does not have.
    return arg.split('"').map(part => `"${part}"`).join(`'"'`)
  }).join(' ')
}

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * The environment variables that lines of NAME=value stand for. Empty lines are skipped. A line
 * that is not NAME=value, or that names a variable a second time, is reported by its number.
 */
export function parseEnv(lines: string): { env: Record<string, string> } | { line: number } {
  const env = new Map<string, string>()
  let number = 0
  for (const raw of lines.split('\n')) {
    number += 1
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (!line.trim()) continue
    const at = line.indexOf('=')
    const name = at < 0 ? '' : line.slice(0, at).trim()
    if (!VARIABLE_NAME.test(name) || env.has(name)) return { line: number }
    env.set(name, line.slice(at + 1))
  }
  return { env: Object.fromEntries(env) }
}

export const envLines = (env: Record<string, string>): string =>
  Object.entries(env).map(([name, value]) => `${name}=${value}`).join('\n')

export interface AgentForm {
  command: string
  args: string
  env: string
}

export const formOf = (agent: OfferedAgent): AgentForm =>
  ({ command: agent.command, args: joinArgs(agent.args), env: envLines(agent.env) })

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index])

/**
 * What a filled-in form asks the host to store, or what is wrong with it. A field that says the
 * same as the agent's default is left out, so a form of defaults stores nothing.
 */
export function launchSettings(agent: OfferedAgent, form: AgentForm):
  { settings: AgentLaunchSettings } | { error: 'args' } | { error: 'env'; line: number } {
  const args = splitArgs(form.args)
  if (!args) return { error: 'args' }
  const parsed = parseEnv(form.env)
  if ('line' in parsed) return { error: 'env', line: parsed.line }
  const command = form.command.trim()
  return {
    settings: {
      ...(command && command !== agent.defaultCommand ? { command } : {}),
      ...(sameList(args, agent.defaultArgs) ? {} : { args }),
      ...(Object.keys(parsed.env).length ? { env: parsed.env } : {}),
    },
  }
}
