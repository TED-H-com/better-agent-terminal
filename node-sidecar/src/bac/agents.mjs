// The agents that are run through their own command line program over the Agent Client Protocol,
// and the user's settings for how each one is started (<data-dir>/bac/agents.json).

import { accessSync, constants as fsConstants, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, extname, isAbsolute, join } from 'node:path'

import { resolveDataDir } from '../lib/data-paths.mjs'
import { warn } from '../lib/logger.mjs'

const freeze = (agent) => Object.freeze({
  ...agent,
  args: Object.freeze(agent.args),
  presets: Object.freeze(agent.presets),
  homeDirs: Object.freeze(agent.homeDirs),
})

// `signIn` is what the user runs in a terminal when the agent answers that it is not signed in.
// `homeDirs` are the places under the home directory where the installer of the program puts it;
// a desktop app often starts without the shell's PATH.
export const AGENTS = Object.freeze([
  freeze({
    id: 'agy',
    name: 'Antigravity',
    command: 'agy',
    args: ['acp'],
    signIn: 'agy login',
    presets: ['agy-agent', 'agy-agent-worktree'],
    homeDirs: ['.local/bin'],
  }),
  freeze({
    id: 'grok',
    name: 'Grok',
    command: 'grok',
    args: ['agent', 'stdio'],
    signIn: 'grok login',
    presets: ['grok-agent', 'grok-agent-worktree'],
    homeDirs: ['.grok/bin', '.local/bin'],
  }),
])

export const agentById = (id) => AGENTS.find((agent) => agent.id === id) ?? null
export const agentForPreset = (preset) =>
  (typeof preset === 'string' && AGENTS.find((agent) => agent.presets.includes(preset))) || null

const SETTINGS_SCHEMA = 1
const MAX_COMMAND_CHARS = 4096
const MAX_ARGS = 32
const MAX_ENV = 64

const settingsPath = () => join(resolveDataDir(), 'bac', 'agents.json')

const isText = (value, max = MAX_COMMAND_CHARS) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0')

// One agent's settings, or the reason they are not acceptable. Absent fields keep the default.
function checkedSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'the settings of an agent must be an object' }
  const settings = {}
  if (value.command !== undefined && value.command !== null && value.command !== '') {
    if (!isText(value.command)) return { error: 'command must be a path or a program name' }
    settings.command = value.command
  }
  if (value.args !== undefined && value.args !== null) {
    if (!Array.isArray(value.args) || value.args.length > MAX_ARGS || !value.args.every((arg) => isText(arg))) {
      return { error: `args must be a list of at most ${MAX_ARGS} texts` }
    }
    settings.args = [...value.args]
  }
  if (value.env !== undefined && value.env !== null) {
    const entries = value.env && typeof value.env === 'object' && !Array.isArray(value.env) ? Object.entries(value.env) : null
    if (!entries || entries.length > MAX_ENV
        || !entries.every(([name, text]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof text === 'string' && !text.includes('\0'))) {
      return { error: `env must map at most ${MAX_ENV} variable names to texts` }
    }
    settings.env = Object.fromEntries(entries)
  }
  return { settings }
}

// Why the settings file that is there could not be read, as last told in the sidecar log.
let unreadable = null

function readSettings() {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(settingsPath(), 'utf8'))
    unreadable = null
  } catch (error) {
    // No file means the defaults. A file that is there but cannot be read or parsed (an edit by
    // hand, its permissions) also leaves the defaults; the person learns why from the log, once.
    const why = error?.code === 'ENOENT' ? null : (error?.message ?? String(error))
    if (why && why !== unreadable) warn(`[bac-agent] ${settingsPath()} not read, the defaults apply: ${why}`)
    unreadable = why
    return {}
  }
  const stored = parsed && typeof parsed === 'object' && parsed.schema === SETTINGS_SCHEMA && parsed.agents
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
  const result = {}
  for (const agent of AGENTS) {
    const checked = stored[agent.id] === undefined ? null : checkedSettings(stored[agent.id])
    if (checked?.settings) result[agent.id] = checked.settings
  }
  return result
}

function isRunnable(path, platform) {
  try {
    if (!statSync(path).isFile()) return false
    if (platform !== 'win32') accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

// The files Windows starts for a name: the name itself when it ends in one of the extensions in
// PATHEXT, otherwise the name with each of them in turn. A file without such an extension is not
// a program there; npm, for one, puts a shell script of the same name next to the .cmd it installs.
function windowsCandidates(base, env) {
  const extensions = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((item) => item.trim()).filter(Boolean)
  const own = extname(base).toLowerCase()
  if (own && extensions.some((extension) => extension.toLowerCase() === own)) return [base]
  return extensions.map((extension) => base + extension)
}

// The file a command stands for: itself when it is a path, otherwise the first match on PATH and
// then in the given directories under the home directory. null when there is none.
export function findProgram(command, homeDirs = [], env = process.env, platform = process.platform) {
  const candidates = platform === 'win32' ? (base) => windowsCandidates(base, env) : (base) => [base]
  const runnable = (path) => isRunnable(path, platform)
  if (isAbsolute(command) || /[\\/]/.test(command)) {
    return candidates(command).find(runnable) ?? null
  }
  const home = homedir()
  const dirs = [
    ...(env.PATH ?? '').split(delimiter).filter(Boolean),
    ...homeDirs.map((dir) => join(home, dir)),
  ]
  for (const dir of dirs) {
    const found = candidates(join(dir, command)).find(runnable)
    if (found) return found
  }
  return null
}

let launchersForTests = new Map()
// Tests start a scripted agent instead of the real program: { command, args, env } or null to undo.
export function __setAgentLauncherForTests(id, launcher) {
  if (launcher) launchersForTests.set(id, launcher)
  else launchersForTests.delete(id)
}

// How to start an agent now: { agent, command, args, env, path, custom }. `path` is null when the
// program is not installed where we look for it.
export function resolveAgent(agent) {
  const forTests = launchersForTests.get(agent.id)
  if (forTests) {
    const path = findProgram(forTests.command, [])
    return { agent, command: forTests.command, args: forTests.args ?? [], env: forTests.env ?? {}, path, custom: false }
  }
  const settings = readSettings()[agent.id] ?? {}
  const command = settings.command ?? agent.command
  return {
    agent,
    command,
    args: settings.args ?? [...agent.args],
    env: settings.env ?? {},
    path: findProgram(command, agent.homeDirs),
    custom: Boolean(settings.command || settings.args || settings.env),
  }
}

export function listAgents() {
  return AGENTS.map((agent) => {
    const resolved = resolveAgent(agent)
    return {
      id: agent.id,
      name: agent.name,
      presets: [...agent.presets],
      command: resolved.command,
      args: resolved.args,
      defaultCommand: agent.command,
      defaultArgs: [...agent.args],
      // The settings screen shows and sends back everything that is stored, so nothing is lost
      // when only one field is changed there.
      env: { ...resolved.env },
      path: resolved.path,
      available: resolved.path !== null,
      custom: resolved.custom,
      signIn: agent.signIn,
    }
  })
}

// Stores how one agent is started. An empty command and absent args put the defaults back.
export function configureAgent(id, value) {
  const agent = agentById(id)
  if (!agent) throw new Error(`unknown agent: ${String(id)}`)
  const checked = checkedSettings(value ?? {})
  if (checked.error) throw new Error(checked.error)
  const all = readSettings()
  if (Object.keys(checked.settings).length) all[agent.id] = checked.settings
  else delete all[agent.id]
  const path = settingsPath()
  // The application's own folder also holds what the app starts and shares: private to this account.
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ schema: SETTINGS_SCHEMA, agents: all }, null, 2) + '\n', { mode: 0o600 })
  renameSync(temporary, path)
  return listAgents()
}
