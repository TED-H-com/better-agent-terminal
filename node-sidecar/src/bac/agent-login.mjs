// Interactive authentication belongs to the host running the CLI. No credential files,
// arbitrary command arguments, terminal transcripts or provider diagnostics cross the bridge.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'

import { agentById, resolveAgent } from './agents.mjs'

const commands = {
  agy: { status: ['login', '--status'], start: ['login', '--no-browser'] },
  grok: { status: ['models'], start: ['login', '--device-auth'] },
}

const origins = {
  agy: ['https://accounts.google.com', 'https://antigravity.google', 'https://antigravity.google.com'],
  grok: ['https://accounts.x.ai', 'https://auth.x.ai', 'https://x.ai', 'https://grok.com', 'https://accounts.grok.com'],
}

export function authStatus(id, exit, output) {
  if (id === 'agy') {
    if (exit === 0) return 'signedIn'
    if (exit === 1) return 'signedOut'
  }
  // Grok has no login --status. "models" checks access without starting a model turn.
  // Some releases print the sign-in prompt with exit status zero.
  if (id === 'grok') {
    if (/not (?:authenticated|signed in|logged in)|authentication required|please (?:log|sign) in|run [`'"]?grok login/i.test(output)) return 'signedOut'
    if (exit === 0 && /available models:|default model:/i.test(output)) return 'signedIn'
  }
  return 'unknown'
}

// Only accept a complete, terminated URL. A split packet must not yield a truncated OAuth URL.
export function challenge(id, output) {
  const clean = stripVTControlCharacters(output)
  for (const match of clean.matchAll(/https:\/\/[^\s<>"']{1,8192}(?=[\s<>"'])/g)) {
    let link
    try { link = new URL(match[0]) } catch { continue }
    if (link.username || link.password || !origins[id]?.includes(link.origin)) continue
    if (id === 'agy') return { state: 'authorization', url: link.href }
    const withoutLinks = clean.replace(/https:\/\/\S+/g, '')
    const code = link.searchParams.get('user_code')
      ?? withoutLinks.match(/(?:code\s*:?\s+|^\s*)([A-Z\d]{3,6}-[A-Z\d]{3,6}|[A-Z\d]{6,12})(?=\s|$)/m)?.[1]
    if (code && /^[A-Z\d-]{6,16}$/i.test(code)) return { state: 'device', url: link.href, code }
  }
  return null
}

function launch(id, action) {
  const { path, env } = resolveAgent(agentById(id))
  if (!path || !isAbsolute(path) || /\.(cmd|bat)$/i.test(path)) return null
  return spawn(path, commands[id][action], {
    cwd: homedir(), stdio: 'pipe', shell: false, windowsHide: true,
    env: { ...process.env, ...env, NO_COLOR: '1' },
  })
}

// Every command is bounded even if the desktop disconnects. Keep one operation per provider,
// and allow only the initiator's opaque handle to fetch a challenge, answer it or cancel it.
export function createAgentLogins({ run = launch, statusMs = 15000, startMs = 30000, loginMs = 600000 } = {}) {
  const flows = new Map()
  const probes = new Map()

  function probe(id) {
    return new Promise((resolve) => {
      let child
      try { child = run(id, 'status') } catch { return resolve('unknown') }
      if (!child) return resolve('missing')
      child.stdin.on('error', () => {})
      child.stdin.end()
      let output = ''
      const read = (data) => { if (output.length < 65536) output += data.toString().slice(0, 65536) }
      child.stdout.on('data', read)
      child.stderr.on('data', read)
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('unknown') }, statusMs)
      child.once('error', () => { clearTimeout(timer); resolve('unknown') })
      child.once('close', (exit) => {
        clearTimeout(timer)
        resolve(authStatus(id, exit, stripVTControlCharacters(output)))
      })
    })
  }

  function status(id) {
    if (probes.has(id)) return probes.get(id)
    // A Grok leader can transiently report signed out during a refresh. Coalesce both
    // reads, including the gap between them. Never retry an interactive login.
    const result = probe(id).then(async state => {
      if (id !== 'grok' || state !== 'signedOut') return state
      await delay(500)
      return probe(id)
    }).finally(() => probes.delete(id))
    probes.set(id, result)
    return result
  }

  function start(id) {
    const active = flows.get(id)
    if ((active && !active.done) || probes.has(id)) return { state: 'busy' }
    let child
    try { child = run(id, 'start') } catch { return { state: 'failed' } }
    if (!child) return { state: 'missing' }
    const loginId = randomUUID()
    const flow = { loginId, child, result: { state: 'pending' }, done: false }
    flows.set(id, flow)
    let output = ''
    let submitted = false
    let timer = setTimeout(() => stop('failed'), startMs)
    function finish(state) {
      if (flow.done) return
      clearTimeout(timer)
      output = ''
      flow.result = { state }
      flow.done = true
      delete flow.child
      delete flow.submit
      delete flow.cancel
    }
    function stop(state) {
      if (flow.done) return
      child.kill('SIGKILL')
      finish(state)
    }
    flow.cancel = () => stop('cancelled')
    flow.submit = (code) => {
      if (flow.result.state !== 'authorization' || !child.stdin.writable) return { state: 'failed' }
      submitted = true
      flow.result = { state: 'pending' }
      child.stdin.end(code + '\n')
      return flow.result
    }
    function read(chunk) {
      if (flow.done || submitted || flow.result.state !== 'pending') return
      output += chunk
      if (output.length > 65536) return stop('failed')
      const prompt = challenge(id, output)
      if (!prompt) return
      output = ''
      flow.result = prompt
      clearTimeout(timer)
      timer = setTimeout(() => stop('expired'), loginMs)
    }
    child.stdout.setEncoding('utf8').on('data', read)
    child.stderr.setEncoding('utf8').on('data', read)
    child.stdin.on('error', () => stop('failed'))
    child.once('error', () => finish('failed'))
    child.once('close', async (exit) => {
      if (flow.done) return
      if (exit !== 0) return finish('failed')
      flow.result = { state: 'pending' }
      const checked = await status(id)
      finish(checked === 'signedIn' ? 'signedIn' : checked === 'signedOut' ? 'failed' : 'unknown')
    })
    return { state: 'pending', loginId }
  }

  return async function login({ agentId: id, action, loginId, code } = {}) {
    if (id !== 'agy' && id !== 'grok') return { state: 'unsupported' }
    if (action === 'status') {
      if (flows.get(id)?.done === false) return { state: 'busy' }
      return { state: await status(id) }
    }
    if (action === 'start') return start(id)
    const flow = flows.get(id)
    if (!flow || flow.loginId !== loginId) return { state: 'expired' }
    if (action === 'cancel') flow.cancel?.()
    if (action === 'submit') {
      if (id !== 'agy' || typeof code !== 'string' || !/^[!-~]{1,4096}$/.test(code)) return { state: 'failed' }
      return flow.submit?.(code) ?? { state: 'expired' }
    }
    if (action !== 'poll' && action !== 'cancel') return { state: 'failed' }
    return flow.result
  }
}
