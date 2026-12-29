// The screens of the Antigravity and Grok agents from end to end: the built page in a browser,
// the sidecar's own runtime behind it, and the scripted agent of ../sidecar in place of the real
// programs. It starts no installed agent and needs no account.
//
// Only the app's native layer is stood in for. `app()` below repeats by hand which sidecar method
// that layer calls for a command (src-tauri/src/commands/claude.rs and
// src-tauri/src/bac/commands_agents.rs), so a change there has to be repeated here.
//
// The app does not depend on a browser driver, so this is run by hand and is not part of CI. It
// needs the built page (pnpm run compile) and a Playwright package with its Chromium from
// elsewhere:
//
//   BAC_PLAYWRIGHT=/path/to/node_modules/playwright node bac/tests/browser/agent-screens.mjs [LANGUAGE] [SCREENSHOT_DIR]
//
// LANGUAGE is one of the app's languages, en when left out. The exit status is 0 when every step
// passed and the page logged no error, 1 when not, and 2 when the check could not be run.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../..')
const [language = 'en', shotDir = ''] = process.argv.slice(2)

let scratch = ''
function cannotRun(why) {
  console.error(`not run: ${why}`)
  if (scratch) rmSync(scratch, { recursive: true, force: true })
  process.exit(2)
}

const pageRoot = join(repo, 'dist-tauri')
if (!existsSync(join(pageRoot, 'index.html'))) cannotRun('the page is not built; run "pnpm run compile" first')
const localeFile = join(repo, 'renderer/src/bac/locales', `${language}.json`)
if (!existsSync(localeFile)) cannotRun(`"${language}" is not a language of the app`)
const texts = JSON.parse(readFileSync(localeFile, 'utf8'))
const { settings } = JSON.parse(readFileSync(join(repo, 'renderer/src/locales', `${language}.json`), 'utf8'))
const given = process.env.BAC_PLAYWRIGHT
if (!given) cannotRun('set BAC_PLAYWRIGHT to a Playwright package: its folder, or its index.mjs')
const driver = resolve(/\.m?js$/.test(given) ? given : join(given, 'index.mjs'))
const { chromium } = await import(pathToFileURL(driver).href)
  .catch((error) => cannotRun(`Playwright could not be loaded from ${driver}: ${error.message}`))
// The browser is found under the real home directory, so before the next step.
const browserPath = chromium.executablePath()

// The sidecar looks for an agent's program on PATH and under the home directory. From here on
// neither leads to a program that is installed on this computer, so this run cannot start one.
scratch = mkdtempSync(join(tmpdir(), 'bac-browser-'))
for (const dir of ['home', 'no-programs']) mkdirSync(join(scratch, dir))
process.env.HOME = process.env.USERPROFILE = join(scratch, 'home')
process.env.PATH = join(scratch, 'no-programs')

const rig = await import('../sidecar/harness.mjs')
const sidecar = await import('../../../node-sidecar/src/server.mjs')

// --- the agents -------------------------------------------------------------------------------
const agy = rig.fake({}, 'agy')
// Grok is looked for the way the app looks for it, so that the settings can be seen to change
// where it is found.
rig.agents.__setAgentLauncherForTests('grok', null)
const grokFound = (await rig.call('bac:agents.list', {})).find((agent) => agent.id === 'grok')
if (!grokFound || grokFound.available !== false || grokFound.path) {
  await rig.closeAll()
  cannotRun(`a Grok program was found (${grokFound?.path}), and this check starts no installed agent`)
}
const grokStore = join(agy.dir, 'grok-store.json')
const grokLog = join(agy.dir, 'grok-received.jsonl')
const grokEntries = () => (existsSync(grokLog)
  ? readFileSync(grokLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  : [])

// --- the app's native layer, stood in for -----------------------------------------------------
const saved = {
  workspace: JSON.stringify({
    workspaces: [{ id: 'ws', name: 'App', folderPath: agy.cwd, createdAt: 1 }],
    activeWorkspaceId: 'ws',
    activeTerminalId: 't-agy',
    terminals: [
      { id: 't-agy', workspaceId: 'ws', type: 'terminal', agentPreset: 'agy-agent', title: 'Antigravity Agent', cwd: agy.cwd },
      { id: 't-grok', workspaceId: 'ws', type: 'terminal', agentPreset: 'grok-agent', title: 'Grok Agent', cwd: agy.cwd },
    ],
  }),
}
const terminalsSaved = () => JSON.parse(saved.workspace).terminals
const terminalSaved = (id) => terminalsSaved().find((terminal) => terminal.id === id)
// Whether the host of the window offers the agents. A host that does not (the upstream app, or
// an older one) is answered for as the app does: the list is not there, and the rest is refused.
let offered = true
// The desktop answers this locally, even in a window of a remote host.
const withheld = () => 'this build is not an official release of the upstream application'
let updatePolicy = withheld
// Whether the window is one of a remote host. The app then asks that host, which says what it
// offers and never how an agent is started, and does not take how one is to be started.
let remote = false
async function askRemoteHost(op, params) {
  if (op === 'configure') throw new Error('An agent of a remote host is set up on that host.')
  const answer = await rig.call(`bac:agents.${op}`, params)
  if (op !== 'list') return answer
  return answer.map(({ id, name, presets, available, signIn }) => ({ id, name, presets, available, signIn, remote: true }))
}
const dashboard = { runtime: 'unset', version: null, program: null, central: 'unknown', window: false, notice: null, sharing: 'off' }
let handoffs = 0
let pickNotice = null
function localDashboard(op) {
  if (op === 'choose' && pickNotice) return { ...dashboard, notice: pickNotice }
  if (op === 'choose') Object.assign(dashboard, {
    runtime: 'ready', program: join(scratch, 'batc'), version: '0.2.21',
  })
  if ((op === 'open' || op === 'workMap') && dashboard.runtime === 'ready' && !dashboard.window) {
    handoffs++
    dashboard.central = 'running'
    dashboard.window = true
  }
  return { ...dashboard, notice: op === 'stop' ? 'refused' : null }
}

// No provider contact. The separate login tests cover the CLI process and the host wire.
let accountTarget = false
const signedIn = new Set()
function accountAction({ agentId, action, loginId, code }) {
  if (action === 'status') return { state: signedIn.has(agentId) ? 'signedIn' : 'signedOut' }
  if (action === 'start') return { state: 'pending', loginId: agentId + '-one' }
  if (loginId !== agentId + '-one') throw new Error('wrong sign-in handle')
  if (action === 'cancel') return { state: 'cancelled' }
  if (agentId === 'grok') return { state: 'device', code: 'TEST-CODE', url: 'https://accounts.x.ai/device' }
  if (action === 'submit' && code === 'fixture') {
    signedIn.add('agy')
    return { state: 'signedIn' }
  }
  return { state: 'authorization', url: 'https://accounts.google.com/o/oauth2/auth' }
}

const calls = []
const session = (args, more = {}) => ({ sessionId: args.sessionId, ...more })
// How many of the next mode changes the app does not get to the sidecar.
let modeChangesLost = 0
async function app(cmd, args) {
  calls.push({ cmd, args })
  switch (cmd) {
    case 'app_get_window_index': return 1
    case 'profile_list': return {
      profiles: [accountTarget
        ? { id: 'p-test', type: 'remote', name: 'Fixture host', remoteHost: 'host.example', remoteToken: 'test', remoteFingerprint: 'test' }
        : { id: 'p-test', type: 'local', name: 'Default' }],
      activeProfileIds: ['p-test'],
    }
    case 'remote_connect': case 'remote_attach_profile': return {}
    case 'bac_dashboard': return localDashboard(args.op)
    case 'workspace_load': return saved.workspace
    case 'workspace_save': saved.workspace = args.data; return true
    case 'settings_load': return JSON.stringify({ language })
    // What the app answers when it neither serves other computers nor shows one.
    case 'remote_server_status': return { running: false, port: null, fingerprint: null, bindInterface: null, boundHost: null, clients: [] }
    case 'remote_client_status': return accountTarget ? {
      connected: true, info: { host: 'host.example', port: 9876 },
      capabilities: { remoteAuth: { claude: 'paste-code-v1', codex: 'device-code-v1' } },
    } : { connected: false, info: null }
    // The app's own list, which does not have the presets of these agents.
    case 'agent_get_supported_session_types': return ['claude-code', 'claude-code-worktree', 'codex-agent', 'codex-agent-worktree']
    case 'claude_auth_status': return { loggedIn: signedIn.has('claude') }
    case 'claude_auth_login_start': return { ok: true, url: 'https://claude.ai/oauth/authorize', loginId: 'claude-one' }
    case 'claude_auth_login_submit_code':
      if (args.loginId !== 'claude-one' || args.code !== 'fixture') throw new Error('wrong Claude code')
      signedIn.add('claude')
      return { success: true }
    case 'codex_account_list': return { accounts: [{ active: true, authenticated: signedIn.has('codex') }] }
    case 'codex_account_login_device_start': return { ok: true, url: 'https://auth.openai.com/codex/device', code: 'TEST-1234', loginId: 'codex-one' }
    case 'codex_account_login_device_poll':
      if (args.loginId !== 'codex-one') throw new Error('wrong Codex sign-in handle')
      signedIn.add('codex')
      return { status: 'success' }
    case 'bac_agents':
      if (args.op === 'login') return offered ? accountAction(args.params) : { state: 'unsupported' }
      if (args.op === 'updatePolicy') return updatePolicy()
      if (!offered) {
        if (args.op === 'list') return null
        throw new Error('The host of this window does not offer these agents.')
      }
      if (remote) return askRemoteHost(args.op, args.params ?? {})
      return rig.call(`bac:agents.${args.op}`, args.params ?? {})
    case 'claude_start_session': return rig.call('claude.startSession', session(args, { options: args.options ?? null }))
    case 'claude_get_session_state': return rig.call('claude.getSessionState', session(args))
    case 'claude_send_message': return rig.call('claude.sendMessage', session(args, {
      prompt: args.prompt,
      images: args.images ?? [],
      autoCompactWindow: args.autoCompactWindow ?? null,
      clientMessageId: args.clientMessageId ?? null,
      displayPrompt: args.displayPrompt ?? null,
      suppressUserEcho: args.suppressUserEcho ?? false,
    }))
    case 'claude_abort_session': return rig.call('claude.abortSession', session(args))
    case 'claude_stop_session': return rig.call('claude.stopSession', session(args))
    case 'claude_reset_session': return rig.call('claude.resetSession', session(args))
    case 'claude_resolve_permission': return rig.call('claude.resolvePermission', session(args, { toolUseId: args.toolUseId, result: args.result }))
    case 'claude_set_permission_mode':
      if (modeChangesLost > 0) {
        modeChangesLost -= 1
        throw new Error('The app did not answer.')
      }
      return rig.call('claude.setPermissionMode', session(args, { mode: args.mode }))
    // Everything else the page asks at its start is answered with nothing.
    default: return null
  }
}
const of = (...cmds) => calls.filter((call) => cmds.includes(call.cmd))
const startsOf = (id) => of('claude_start_session').filter((call) => call.args.sessionId === id)

// --- the page ---------------------------------------------------------------------------------
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.wasm': 'application/wasm' }
const server = createServer(async (request, response) => {
  const name = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
  // The browser asks for this on its own. The page has no such file, and the app no such request.
  if (name === '/favicon.ico') {
    response.writeHead(204).end()
    return
  }
  const file = join(pageRoot, normalize(name === '/' ? '/index.html' : name))
  if (!file.startsWith(pageRoot)) {
    response.writeHead(403).end()
    return
  }
  try {
    const body = await readFile(file)
    response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body)
  } catch {
    response.writeHead(404).end()
  }
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))

const browser = await chromium.launch({ executablePath: browserPath })
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
const problems = []
page.on('console', (message) => {
  if (message.type() === 'error') problems.push(`console: ${message.text().slice(0, 300)} ${message.location()?.url ?? ''}`)
})
page.on('pageerror', (error) => problems.push(`pageerror: ${String(error).slice(0, 300)}`))
await page.exposeFunction('__app', async (cmd, args) => {
  try {
    const value = await app(cmd, args ?? {})
    return { ok: true, value: value === undefined ? null : value }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
})
await page.addInitScript(readFileSync(join(here, 'app-stand-in.js'), 'utf8'))
// The sidecar's events reach the page in the order they were sent.
let sending = Promise.resolve()
const turnsEnded = new Map() // session id -> how many of its turns have ended
sidecar.__setSendEventForTests((name, params) => {
  if (name === 'claude:turn-end') turnsEnded.set(params.sessionId, (turnsEnded.get(params.sessionId) ?? 0) + 1)
  sending = sending.then(() => page.evaluate(([event, payload]) => window.__appEvent(event, payload), [name, params]).catch(() => {}))
})

const panel = page.locator('.bac-agent-panel:visible')
const input = panel.locator('textarea.claude-input')
const timeline = panel.locator('.claude-timeline')
const option = (text) => panel.locator('.claude-permission-option', { hasText: text })
const permissions = panel.locator('.bac-agent-mode')
const permissionSelect = permissions.locator('select')
const changeMode = async (mode, waiting = false) => {
  await permissionSelect.selectOption(mode)
  await permissions.getByRole('button', { name: waiting ? texts.mode.applyWaiting : texts.mode.apply, exact: true }).click()
}
const modelSelect = panel.locator('select.claude-effort-select').filter({ has: page.locator('option[value="fake-small"]') })
const named = (text, name) => text.replace('{{name}}', name)
if (shotDir) mkdirSync(shotDir, { recursive: true })
let shots = 0
const shot = async (name) => {
  if (shotDir) await page.screenshot({ path: join(shotDir, `${language}-${String(++shots).padStart(2, '0')}-${name}.png`) })
}

const results = []
let failed = false
async function step(name, run) {
  if (failed) return
  try {
    await run()
    results.push(`ok   ${name}`)
  } catch (error) {
    failed = true
    results.push(`FAIL ${name}: ${String(error?.message ?? error).split('\n').slice(0, 6).join(' / ').slice(0, 900)}`)
    await shot('failed').catch(() => {})
    const seen = await panel.first().innerText({ timeout: 2000 }).catch(() => '(no panel of these agents is shown)')
    results.push(`     the panel: ${seen.replace(/\n+/g, ' | ').slice(0, 700)}`)
    results.push(`     the last commands: ${calls.slice(-14).map((call) => call.cmd + (call.args?.op ? `:${call.args.op}` : '')).join(', ')}`)
  }
}
const expect = (condition, what) => { if (!condition) throw new Error(`expected: ${what}`) }
async function until(check, what, ms = 20_000) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`not within ${ms} ms: ${what}`)
    await new Promise((done) => setTimeout(done, 50))
  }
}
// The terminal whose panel is shown.
let currentId = 't-agy'
// How many turns of that terminal's session will have ended when the message sent last is answered.
let awaited = 0
async function say(text) {
  awaited = (turnsEnded.get(currentId) ?? 0) + 1
  await input.fill(text)
  await input.press('Enter')
}
// The page has been handed every event sent so far and has drawn what came of them.
async function drawn() {
  await sending
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
}
// The turn of the message sent last has ended, on the host and in the panel.
async function idle() {
  await until(() => (turnsEnded.get(currentId) ?? 0) >= awaited, 'the turn ends')
  await drawn()
  await until(async () => (await panel.locator('.claude-stop-btn').count()) === 0, 'the panel shows that the turn ended')
}
// The agent's own words, which a message of the user that has the same words in it is not.
const answered = (text) => until(
  async () => (await panel.locator('.claude-message-assistant').allInnerTexts()).some((row) => row.includes(text)),
  `the agent is shown to say "${text}"`,
)
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)

await page.goto(`http://127.0.0.1:${server.address().port}/`)

await step('a saved Antigravity terminal opens its session without a shell', async () => {
  await panel.waitFor({ timeout: 20_000 })
  await until(() => input.isEnabled(), 'the message box is open')
  const starts = startsOf('t-agy')
  expect(starts.length === 1, `one start, saw ${starts.length}`)
  expect(starts[0].args.options.agentPreset === 'agy-agent', 'the start names the preset of the terminal')
  expect(starts[0].args.options.cwd === agy.cwd, 'the session works in the folder of the terminal')
  expect(starts[0].args.options.workspaceId === 'ws', 'the start names the workspace')
  expect(starts[0].args.options.permissionMode === 'default', 'a new session asks before it changes something')
  const shells = of('pty_create', 'pty_restart', 'pty_write')
  expect(shells.length === 0, `no shell was asked for: ${shells.map((call) => `${call.cmd} ${call.args.id ?? ''}`)}`)
  expect((await rig.state('t-agy'))?.agent?.id === 'agy', 'the sidecar runs the session as an Antigravity session')
  expect(agy.received('session/new').length === 1, 'the agent got one new session')
  expect((await timeline.innerText()).includes(texts.panel.empty), 'the empty conversation says so')
  await shot('opened')
})

await step('a message is answered with thoughts, a tool call and words', async () => {
  await say('think:Looking at the notes\ntool:t1:Read notes.txt\nsay:Hello from the scripted agent')
  await answered('Hello from the scripted agent')
  await idle()
  expect((await panel.locator('.tl-item-user').count()) === 1, 'the message of the user is shown once')
  expect((await panel.locator('.tl-item-user').innerText()).includes('tool:t1:Read notes.txt'), 'with its words')
  expect((await panel.locator('.tl-item[data-tool-id]').count()) === 1, 'the tool call has its row')
  expect((await panel.locator('.tl-item[data-tool-id] .dot-success').count()) === 1, 'the row says that the tool ended well')
  expect((await panel.locator('.claude-thinking-label').count()) === 1, 'the thought is there')
  expect((await panel.locator('.msg-sending, .msg-failed').count()) === 0, 'nothing is left marked as being sent')
  expect(agy.received('session/prompt').length === 1, 'the agent got one prompt')
  await shot('turn')
  // The header of the terminal hides and shows each kind of row, as it does for the app's own agents.
  const filters = page.locator('.msg-filter-bar:visible .msg-filter-btn')
  expect((await filters.count()) === 4, `the four filters are there, saw ${await filters.count()}`)
  const rowsOf = { 0: '.tl-item-user', 2: '.tl-item[data-tool-id]', 3: '.claude-thinking-label' }
  for (const [index, rows] of Object.entries(rowsOf)) {
    await filters.nth(Number(index)).click()
    await until(async () => (await panel.locator(rows).count()) === 0, `filter ${index} hides its rows`)
    await filters.nth(Number(index)).click()
    await until(async () => (await panel.locator(rows).count()) === 1, `filter ${index} shows them again`)
  }
  await filters.nth(1).click()
  await until(async () => !(await panel.locator('.claude-message-assistant').allInnerTexts()).some((row) => row.includes('Hello from the scripted agent')), 'the filter of the answers hides the words of the agent')
  await filters.nth(1).click()
  await answered('Hello from the scripted agent')
})

await step('the agent asks before an edit and goes on when it is allowed', async () => {
  await say('ask:e1:Edit main.ts\nsay:Edited as asked')
  const card = panel.locator('.claude-permission-card')
  await card.waitFor({ timeout: 20_000 })
  const choices = await card.locator('.claude-permission-option-label').allInnerTexts()
  expect(same(choices, ['Allow', 'Always allow', 'Reject']), `the agent's own choices are offered: ${JSON.stringify(choices)}`)
  expect((await card.innerText()).includes(named(texts.permission.title, 'Antigravity')), 'the card says who asks')
  expect(!(await input.isVisible()), 'the message box gives way to the question')
  await shot('permission')
  await card.locator('.claude-permission-option').first().click()
  await card.waitFor({ state: 'detached', timeout: 20_000 })
  await answered('Edited as asked')
  await idle()
  expect(same(agy.answers().at(-1), { outcome: { outcome: 'selected', optionId: 'yes-once' } }), `the agent got the answer: ${JSON.stringify(agy.answers())}`)
  expect(await input.isVisible(), 'the message box is back')
})

await step('a turn that does not end is stopped', async () => {
  await say('wait')
  const stop = panel.locator('.claude-stop-btn')
  await stop.waitFor({ timeout: 20_000 })
  expect((await input.getAttribute('placeholder')) === named(texts.panel.placeholderRunning, 'Antigravity'), 'the box says that the agent works')
  await stop.click()
  await idle()
  expect(await input.isEnabled(), 'the message box is open again')
  expect(of('claude_abort_session').length === 1, 'the stop reached the app')
  expect(agy.received('session/cancel').length === 1, 'and the agent')
})

await step('the commands the agent publishes are offered after a slash', async () => {
  await say('commands\nsay:Published')
  await answered('Published')
  await idle()
  await input.fill('/')
  const menu = panel.locator('.claude-slash-menu')
  await menu.waitFor({ timeout: 10_000 })
  const names = await menu.locator('.claude-slash-name').allInnerTexts()
  expect(same(names, ['/compact', '/review']), `the two commands: ${JSON.stringify(names)}`)
  await input.fill('/rev')
  expect(same(await menu.locator('.claude-slash-name').allInnerTexts(), ['/review']), 'typing on narrows the list')
  await shot('commands')
  await input.press('Enter')
  expect((await input.inputValue()) === '/review ', 'Enter completes the name')
  await input.fill('')
})

await step('a model chosen in the panel reaches the agent and is kept by the terminal', async () => {
  const modelOf = async () => (await rig.call('bac:agents.controls', { sessionId: 't-agy' })).controls.find((control) => control.kind === 'model')
  const before = await modelOf()
  expect(before?.value === 'fake-large', `the agent offers its models: ${JSON.stringify(before)}`)
  expect((await modelSelect.inputValue()) === 'fake-large', 'the panel shows the model of the session')
  await modelSelect.selectOption('fake-small')
  await until(async () => (await modelOf()).value === 'fake-small', 'the agent has the chosen model')
  await until(() => terminalSaved('t-agy').model === 'fake-small', 'the terminal keeps the model')
  expect(agy.received('session/set_model').at(-1)?.params?.modelId === 'fake-small', 'the agent was told')
})

await step('the mode picker lists the available choices and asks for explicit confirmation', async () => {
  expect(await permissionSelect.inputValue() === 'default', 'the session asks')
  expect(same(await permissionSelect.locator('option').allInnerTexts(), [
    texts.mode.default, texts.mode.acceptEdits, texts.mode.dontAsk, texts.mode.bypassPermissions,
  ]), 'all permission modes are named')
  await permissionSelect.selectOption('bypassPermissions')
  await permissions.getByRole('button', { name: texts.mode.cancel }).click()
  expect(await permissionSelect.inputValue() === 'default', 'a cancelled bypass changes nothing')
  expect(of('claude_set_permission_mode').length === 0, 'nothing reached the host')
  await changeMode('acceptEdits')
  await until(async () => (await rig.state('t-agy')).permissionMode === 'acceptEdits', 'the session accepts edits')
  expect(await permissionSelect.inputValue() === 'acceptEdits', 'the panel says so')
  await until(() => terminalSaved('t-agy').permissionMode === 'acceptEdits', 'the terminal keeps the mode')
  await say('ask:e2:Edit other.ts\nsay:Edited without a question')
  await answered('Edited without a question')
  await idle()
  expect((await panel.locator('.claude-permission-card').count()) === 0, 'an edit is not asked about any more')
  expect(agy.answers().length === 2, 'the agent was answered all the same')
})

await step('a mode change that does not reach the session is said, and the session keeps its mode', async () => {
  const notice = panel.locator('.bac-agent-notice-bar')
  modeChangesLost = 1
  await changeMode('bypassPermissions')
  await until(async () => (await notice.count()) === 1, 'the panel says that the change was not taken')
  const [before, after] = named(texts.controls.failed, 'Antigravity').split('{{error}}')
  const said = await notice.innerText()
  expect(said === `${before}The app did not answer.${after}`, `the reason is said: ${said}`)
  expect((await rig.state('t-agy')).permissionMode === 'acceptEdits', 'the session still accepts edits')
  expect(terminalSaved('t-agy').permissionMode === 'acceptEdits', 'a failed bypass is never stored')
  expect(await permissionSelect.inputValue() === 'acceptEdits', 'failed switches return to the confirmed mode')
  await shot('mode-not-taken')
  // Back to the mode of the session; a change that is taken ends the notice.
  for (const mode of ['dontAsk', 'default', 'acceptEdits']) {
    await changeMode(mode)
    await until(async () => (await rig.state('t-agy')).permissionMode === mode, `the session has ${mode}`)
  }
  await until(async () => (await notice.count()) === 0, 'nothing is said any more')
  expect(await permissionSelect.inputValue() === 'acceptEdits', 'the panel shows the mode of the session')
  await until(() => terminalSaved('t-agy').permissionMode === 'acceptEdits', 'the terminal keeps the mode')
})

await step('a switch while a command waits approves it once and updates subsequent prompts', async () => {
  await say('askrun:e3:Run script\naskrun:e4:Run second script\nsay:commands done')
  const card = panel.locator('.claude-permission-card')
  await card.waitFor({ timeout: 20_000 })
  await permissionSelect.selectOption('bypassPermissions')
  expect((await rig.state('t-agy')).pendingPermission?.toolUseId === 'e3', 'selecting alone cannot answer a pending prompt')
  await shot('permission-switch')
  await changeMode('bypassPermissions', true)
  await answered('commands done')
  await idle()
  expect(agy.answers().slice(-2).every(item => item.outcome.optionId === 'yes-once'), 'both commands were approved once')
  await until(() => terminalSaved('t-agy').permissionMode === 'bypassPermissions', 'the confirmed mode is saved')
  await changeMode('acceptEdits')
  await until(() => terminalSaved('t-agy').permissionMode === 'acceptEdits', 'edits only again')
})

await step('a restart ends the agent and loads the conversation again', async () => {
  const conversation = (await rig.state('t-agy')).meta.sdkSessionId
  expect(typeof conversation === 'string' && conversation !== '', 'the session has a conversation')
  expect(terminalSaved('t-agy').sdkSessionId === conversation, 'the terminal keeps which')
  const pids = agy.pids()
  await page.locator('.main-panel-actions:visible .action-btn', { hasText: '⟳' }).click()
  await until(() => startsOf('t-agy').length === 2, 'a second start')
  await until(() => input.isEnabled(), 'the message box is open again')
  const again = startsOf('t-agy')[1].args.options
  expect(again.sdkSessionId === conversation, 'the start loads the conversation of the terminal')
  expect(again.model === 'fake-small' && again.permissionMode === 'acceptEdits', `with the model and mode the terminal keeps: ${again.model} ${again.permissionMode}`)
  expect(of('claude_stop_session').length === 1, 'the session was ended first')
  expect(of('pty_restart').length === 0, 'no shell was restarted')
  await until(() => agy.pids().length === pids.length + 1, 'another process of the agent')
  await until(() => pids.every((pid) => agy.exited(pid)), 'the earlier process ended')
  expect(agy.received('session/load').length === 1, 'the agent was asked to load the conversation')
  await answered('Hello from the scripted agent')
  expect((await panel.locator('.bac-agent-notice-bar').count()) === 0, 'nothing is said about a conversation that was not loaded')
  expect(await permissionSelect.inputValue() === 'acceptEdits', 'the mode is the one the terminal keeps')
  await shot('restarted')
})

await step('a new conversation starts with an empty timeline', async () => {
  await panel.locator('.claude-statusline-clickable').click()
  const card = panel.locator('.bac-agent-card')
  await card.waitFor({ timeout: 10_000 })
  await until(async () => (await card.locator('.claude-resume-item').count()) === 1, 'the conversation of this folder is listed')
  expect((await card.locator('.claude-resume-item.active').innerText()).includes(texts.conversations.current), 'and marked as the one that is shown')
  expect(!(await input.isVisible()), 'the message box gives way to the list')
  await shot('conversations')
  await option(texts.conversations.new).click()
  await until(() => startsOf('t-agy').length === 3, 'a third start')
  await until(() => input.isEnabled(), 'the message box is open')
  expect(of('claude_reset_session').length === 1, 'the running session was let go of')
  expect(!('sdkSessionId' in startsOf('t-agy')[2].args.options), 'the start asks for no earlier conversation')
  await until(async () => (await timeline.innerText()).includes(texts.panel.empty), 'the timeline is empty')
  expect(!(await timeline.innerText()).includes('Hello from the scripted agent'), 'the earlier words are gone')
  expect(agy.received('session/new').length === 2, 'the agent got a second new session')
  await say('say:The first words of the new conversation')
  await answered('The first words of the new conversation')
  await idle()
  await until(() => {
    const kept = terminalSaved('t-agy').sdkSessionId
    return typeof kept === 'string' && kept !== startsOf('t-agy')[1].args.options.sdkSessionId
  }, 'the terminal keeps the new conversation')
})

await step('an earlier conversation is loaded from the list', async () => {
  const first = startsOf('t-agy')[1].args.options.sdkSessionId
  await panel.locator('.claude-statusline-clickable').click()
  const card = panel.locator('.bac-agent-card')
  await until(async () => (await card.locator('.claude-resume-item').count()) === 2, 'both conversations are listed')
  await card.locator('.claude-resume-item:not(.active)').click()
  await until(() => startsOf('t-agy').length === 4, 'a fourth start')
  expect(startsOf('t-agy')[3].args.options.sdkSessionId === first, 'it asks for the conversation that was clicked')
  await until(() => input.isEnabled(), 'the message box is open')
  await answered('Hello from the scripted agent')
  expect(!(await timeline.innerText()).includes('The first words of the new conversation'), 'the other conversation is not shown')
  await until(() => terminalSaved('t-agy').sdkSessionId === first, 'the terminal keeps the loaded conversation')
})

await step('a terminal of an agent that is not installed says so', async () => {
  await page.locator('.thumbnail', { hasText: 'Grok' }).click()
  currentId = 't-grok'
  const card = panel.locator('.claude-permission-card')
  await card.waitFor({ timeout: 20_000 })
  const text = await card.innerText()
  expect(text.includes(named(texts.failure.title, 'Grok')), `the card names the agent: ${text.slice(0, 200)}`)
  expect(text.includes(named(texts.failure.agent_not_found, 'Grok')), 'and says what is missing')
  expect(startsOf('t-grok').length >= 1, 'a start was tried')
  expect(!(await rig.state('t-grok'))?.agent, 'no session runs')
  expect(!(await input.isVisible()), 'there is no message box to type into')
  await shot('not-installed')
})

const local = texts.dashboard
const controls = page.getByRole('dialog', { name: local.title, exact: true })
const control = name => controls.getByRole('button', { name, exact: true })
const shows = text => controls.getByText(text, { exact: true }).isVisible()
function actions(...ops) {
  const sent = of('bac_dashboard').map(call => call.args)
  expect(same(sent, ops.map(op => ({ op }))), 'only the requested Dashboard operations')
}

await step('the sidebar offers a local central and asks for a runtime', async () => {
  actions()
  const button = page.locator('.sidebar-footer-buttons').getByRole('button', { name: local.title, exact: true })
  expect(await button.isVisible(), 'the Dashboard button is visible')
  await button.click()
  await until(() => shows(local.unset), 'no runtime selected')
  expect(await shows(local.local), 'the central is on this computer')
  expect(await control(local.open).isDisabled(), 'opening needs a runtime')
  await shot('dashboard-unset')
  actions('open')
  await control(local.choose).click()
  await until(() => shows(dashboard.program), 'the saved program is visible')
  expect((await controls.innerText()).includes('0.2.21'), 'the version is visible')
  actions('open', 'choose')
})

await step('opening twice asks the desktop twice and the launcher once', async () => {
  await control(local.open).click()
  await until(() => shows(local.running), 'the central is running')
  actions('open', 'choose', 'open')
  await control(local.focus).click()
  await drawn()
  actions('open', 'choose', 'open', 'open')
  expect(handoffs === 1 && await control(local.focus).isVisible(), 'the same Dashboard window stays open')
  await shot('dashboard')
})

await step('cancelling leaves the central alone and one confirmed stop can be refused', async () => {
  await control(local.stop).click()
  expect(await shows(local.warning), 'the shared central warning is visible')
  await control(local.cancel).click()
  await drawn()
  actions('open', 'choose', 'open', 'open')
  await control(local.stop).click()
  actions('open', 'choose', 'open', 'open')
  await control(local.confirm).click()
  await until(() => shows(local.refused), 'the refusal is shown')
  actions('open', 'choose', 'open', 'open', 'stop')
  expect(await control(local.focus).isVisible(), 'the window remains available')
  await shot('dashboard-refused')
})

await step('refused runtime picks leave the running central and its controls available', async () => {
  for (const notice of ['pickInvalid', 'pickOutdated']) {
    pickNotice = notice
    await control(local.choose).click()
    await until(() => shows(local[notice]), 'the reason for the refused pick is shown', 3000)
    expect(await controls.getByRole('alert').count() === 1, 'one notice is shown')
    expect(await shows(dashboard.program) && await shows(local.running), 'the saved program is still running')
    for (const name of [local.start, local.stop, local.focus]) {
      expect(await control(name).isEnabled(), 'the existing action stays enabled')
    }
    await shot('dashboard-' + notice)
  }
  pickNotice = null
  actions('open', 'choose', 'open', 'open', 'stop', 'choose', 'choose')
})

await step('the Dashboard directs the user to batc when the saved program is unavailable', async () => {
  Object.assign(dashboard, { runtime: 'invalid', version: null, central: 'unknown', window: false })
  await control(local.check).click()
  await until(() => shows(local.invalid), 'the saved program cannot be verified')
  for (const text of [local.unset, local.pickInvalid, local.invalid]) {
    expect(/\bbatc\b(?!-)/.test(text), 'the program to choose is batc')
  }
  await shot('dashboard-invalid')
  await control(local.close).click()
})

await step('a ready Dashboard opens in one request and the controls can still check status', async () => {
  Object.assign(dashboard, { runtime: 'ready', version: '0.2.23', central: 'running', window: false })
  const start = of('bac_dashboard').length
  await page.locator('.bac-dashboard-button').click()
  await until(() => of('bac_dashboard').length === start + 1, 'one direct native request')
  await drawn()
  expect(!await controls.isVisible(), 'no extra settings step')
  await page.locator('.bac-dashboard-settings').click()
  await until(() => shows(local.running), 'settings can still check Central')
  expect(same(of('bac_dashboard').slice(start).map(row => row.args.op), ['open', 'status']), 'open before status')
  await control(local.close).click()
})

// Reopen General for each reply so the mounted section has to ask the desktop again.
async function checkUpdateSection(reply, showControls, screenshot) {
  let asked = false
  updatePolicy = () => {
    asked = true
    return reply()
  }
  try {
    await page.locator('.sidebar-footer-buttons .settings-btn').last().click()
    const section = page.locator('.settings-panel .settings-section').filter({
      has: page.getByText(settings.updates, { exact: true }),
    })
    const note = section.getByText(texts.updates.withheld, { exact: true })
    const checkbox = section.getByRole('checkbox', { name: settings.autoUpdate, exact: true })
    await until(async () => asked && (await note.isVisible() || await checkbox.isVisible()), 'the update policy is requested and displayed')
    if (showControls) {
      expect(await checkbox.isVisible(), 'the automatic update checkbox is shown')
      expect(await section.locator('select:has(option[value="stable"])').isVisible(), 'the channel selector is shown')
      expect(await section.getByRole('button', { name: settings.updateCheckNow, exact: true }).isVisible(), 'the check now button is shown')
      expect(await note.count() === 0, 'the explanation is absent')
    } else {
      expect(await note.isVisible(), 'the localized update explanation is shown')
      expect(await section.locator('input[type="checkbox"], select, button').count() === 0, 'no update controls are present')
    }
    await section.scrollIntoViewIfNeeded()
    await shot(screenshot)
    await page.locator('.settings-panel .close-btn').click()
    await page.locator('.settings-panel').waitFor({ state: 'detached', timeout: 10_000 })
    const updates = of('update_check', 'update_check_native', 'update_install')
    expect(updates.length === 0, `no update commands since startup, saw ${updates.map(({ cmd }) => cmd)}`)
  } finally {
    updatePolicy = withheld
  }
}

await step('Settings explains why this build does not update itself', () =>
  checkUpdateSection(withheld, false, 'updates-withheld'))

await step('Settings shows the original controls when updates are allowed', () =>
  checkUpdateSection(() => null, true, 'updates-allowed'))

await step('Settings keeps updates disabled when the policy request fails', () =>
  checkUpdateSection(() => { throw new Error('Update policy unavailable') }, false, 'updates-rejected'))

await step('the settings say where the agents are and store how one is started', async () => {
  await page.locator('.sidebar-footer-buttons .settings-btn').last().click()
  await page.locator('.settings-panel').waitFor({ timeout: 10_000 })
  const tabs = page.locator('.settings-tab-btn')
  const section = page.locator('.bac-agent-settings')
  for (let index = 0; index < (await tabs.count()) && (await section.count()) === 0; index += 1) await tabs.nth(index).click()
  expect((await section.count()) === 2, `a form for each agent, saw ${await section.count()}`)
  const agyDefault = section.filter({ hasText: 'Antigravity' }).locator('.bac-agent-mode')
  await agyDefault.locator('select').selectOption('bypassPermissions')
  await agyDefault.getByRole('button', { name: texts.mode.save }).click()
  await until(async () => await agyDefault.locator('button').count() === 0, 'the default is saved')
  expect((await rig.state('t-agy')).permissionMode === 'acceptEdits', 'defaults leave open terminals alone')
  const grok = section.filter({ hasText: 'Grok' })
  expect(await grok.locator('.bac-agent-mode select').inputValue() === 'default', 'Grok still asks')
  await grok.scrollIntoViewIfNeeded()
  expect((await grok.innerText()).includes(texts.settings.missing.replace('{{command}}', 'grok')), 'the form says that the program was not found')
  const fields = grok.locator('input[type="text"]')
  expect((await fields.nth(0).inputValue()) === 'grok' && (await fields.nth(1).inputValue()) === 'agent stdio', 'the form shows the defaults')
  await fields.nth(0).fill(process.execPath)
  await fields.nth(1).fill(`"${rig.fakeAgentPath}"`)
  await grok.locator('textarea').fill(`FAKE_ACP_STORE=${grokStore}\nFAKE_ACP_LOG=${grokLog}`)
  await grok.locator('button.settings-btn').first().click()
  const stored = await until(async () => {
    const found = (await rig.call('bac:agents.list', {})).find((agent) => agent.id === 'grok')
    return found.available === true && found
  }, 'the host finds the program now')
  expect(stored.custom === true && stored.command === process.execPath, 'the program is stored')
  expect(same(stored.args, [rig.fakeAgentPath]), `the arguments are stored: ${JSON.stringify(stored.args)}`)
  expect(stored.env.FAKE_ACP_STORE === grokStore && stored.env.FAKE_ACP_LOG === grokLog, 'the variables are stored')
  await until(async () => (await grok.innerText()).includes(texts.settings.found.replace('{{path}}', process.execPath)), 'the form says where the program is')
  expect((await grok.innerText()).includes(texts.settings.changed), 'and that it is not the default')
  expect((await grok.innerText()).includes(texts.settings.saved), 'and that it was saved')
  await shot('settings')
  await page.locator('.settings-panel .close-btn').click()
  await page.locator('.settings-panel').waitFor({ state: 'detached', timeout: 10_000 })
})

await step('after that the terminal of the agent starts and answers', async () => {
  const tried = startsOf('t-grok').length
  await option(texts.failure.retry).click()
  await until(() => input.isEnabled(), 'the message box is open')
  expect(startsOf('t-grok').length === tried + 1, 'one more start')
  expect((await rig.state('t-grok'))?.agent?.id === 'grok', 'the sidecar runs a Grok session')
  await say('say:Hello from the other agent')
  await answered('Hello from the other agent')
  await idle()
  expect(grokEntries().some((entry) => entry.frame?.method === 'session/prompt'), 'the program set in the settings got the prompt')
  expect((await panel.locator('.claude-statusline').innerText()).includes('Grok'), 'the status line names the agent')
  await shot('second-agent')
})

await step('the project dashboard switches cached sessions without mixing filters or reading history', async () => {
  const filters = page.locator('.msg-filter-bar:visible .msg-filter-btn')
  const reads = () => of('claude_get_session_state', 'claude_start_session').length
  const before = reads()
  const dashboardRequests = of('bac_dashboard').length
  await filters.nth(1).click()
  expect(await filters.nth(3).getAttribute('aria-pressed') === 'true', 'thinking stays enabled')
  const tab = page.locator('.workspace-tab-btn', { hasText: texts.dashboard.title })
  await tab.click()
  const entries = page.locator('.bac-session-row:visible')
  await until(async () => (await entries.count()) === 2, 'only the current workspace appears')
  await shot('workspace-overview')
  await entries.filter({ hasText: 'Antigravity' }).first().click()
  await until(async () => await filters.nth(1).getAttribute('aria-pressed') === 'true', 'other session uses its own filters')
  await tab.click()
  await entries.filter({ hasText: 'Grok' }).first().click()
  await until(async () => await filters.nth(1).getAttribute('aria-pressed') === 'false', 'the prior filter was retained')
  await filters.nth(1).click()
  await answered('Hello from the other agent')
  expect(reads() === before, 'switching requires no full state read or new agent')
  expect(of('bac_dashboard').length === dashboardRequests, 'no fleet-wide operation')
})

await step('the project work map sends only a workspace selector on explicit click', async () => {
  const start = of('bac_dashboard').length
  const reads = of('claude_get_session_state', 'claude_start_session').length
  await page.locator('.workspace-tab-btn', { hasText: texts.dashboard.title }).click()
  await page.getByRole('button', { name: texts.overview.map, exact: true }).click()
  await until(() => of('bac_dashboard').length > start, 'native selection')
  expect(same(of('bac_dashboard').slice(start).map(call => call.args), [
    { op: 'workMap', workspaceId: 'ws', remoteProfileId: null },
  ]), 'no path, credentials or PM identifier are sent')
  await page.locator('.bac-session-row:visible').filter({ hasText: 'Grok' }).first().click()
  await answered('Hello from the other agent')
  expect(of('claude_get_session_state', 'claude_start_session').length === reads, 'no agent restart or session read')
})

await step('closing a terminal ends its session', async () => {
  await page.locator('.main-panel-actions:visible .action-btn.danger').click()
  await page.locator('.dialog .dialog-btn.confirm').last().click()
  await until(async () => !(await rig.state('t-grok'))?.agent, 'the session is gone from the sidecar')
  expect(of('claude_stop_session').some((call) => call.args.sessionId === 't-grok'), 'the close ended the session')
  await until(() => !terminalSaved('t-grok'), 'the terminal is gone from the workspace')
  await until(() => grokEntries().some((entry) => entry.exit), 'the program of the agent ended')
  expect((await rig.state('t-agy'))?.agent?.id === 'agy', 'the other session still runs')
  currentId = 't-agy'
})

await step('a terminal added from the menu gets a session of its own', async () => {
  await page.locator('.thumbnail-add-btn').click()
  const menu = page.locator('.thumbnail-add-menu')
  await menu.waitFor({ timeout: 10_000 })
  const items = (await menu.locator('.thumbnail-add-menu-item').allInnerTexts()).map((item) => item.replace(/\s+/g, ' ').trim())
  expect(items.some((item) => item.endsWith('Antigravity Agent')) && items.some((item) => item.endsWith('Grok Agent')), `the menu lists the agents the host offers: ${JSON.stringify(items)}`)
  await shot('menu')
  await menu.locator('.thumbnail-add-menu-item', { hasText: 'Antigravity Agent' }).first().click()
  const added = await until(() => terminalsSaved().find((terminal) => terminal.id !== 't-agy' && terminal.agentPreset === 'agy-agent'), 'the workspace has the new terminal')
  currentId = added.id
  await until(() => startsOf(added.id).length === 1, 'its session is started')
  await until(() => input.isEnabled(), 'the message box is open')
  expect(startsOf(added.id)[0].args.options.permissionMode === 'bypassPermissions', 'only this new terminal gets the explicit profile default')
  expect(startsOf(added.id)[0].args.options.cwd === agy.cwd, 'in the folder of the workspace')
  expect(of('pty_create').length === 0, 'and no shell')
  expect((await timeline.innerText()).includes(texts.panel.empty), 'its conversation is a new one')
  await say('say:Hello from the added terminal')
  await answered('Hello from the added terminal')
  await idle()
  expect((await rig.state('t-agy'))?.agent?.id === 'agy' && (await rig.state(added.id))?.agent?.id === 'agy', 'both sessions run')
  await page.locator('.main-panel-actions:visible .action-btn.danger').click()
  await page.locator('.dialog .dialog-btn.confirm').last().click()
  await until(async () => !(await rig.state(added.id))?.agent, 'closing it ends its session')
  await until(() => !terminalSaved(added.id), 'and takes it out of the workspace')
  currentId = 't-agy'
  await until(() => panel.isVisible(), 'the first terminal is shown again')
})

await step('a page that is loaded again shows the session that is running, without a start', async () => {
  // The program of this session publishes its commands now. The page that is loaded after that
  // was not there to hear it.
  await say('commands\nsay:Published again')
  await answered('Published again')
  await idle()
  const starts = of('claude_start_session').length
  await sending
  await page.reload()
  await panel.waitFor({ timeout: 20_000 })
  await until(() => input.isEnabled(), 'the message box is open')
  await answered('Hello from the scripted agent')
  expect(of('claude_start_session').length === starts, 'no start was asked for')
  expect(await permissionSelect.inputValue() === 'acceptEdits', 'the mode is the one of the session')
  await until(async () => (await modelSelect.count()) === 1, 'what the agent offers is read again')
  await input.fill('/')
  await until(async () => (await panel.locator('.claude-slash-name').count()) === 2, 'the commands the agent published earlier are offered')
  await input.fill('')
  await say('say:Still here')
  await answered('Still here')
  await idle()
  await shot('loaded-again')
})

await step('a window of a remote host shows the agents of that host, and not how they are started', async () => {
  const starts = of('claude_start_session').length
  const asked = of('bac_agents').length
  remote = true
  await sending
  await page.reload()
  await panel.waitFor({ timeout: 20_000 })
  await until(() => input.isEnabled(), 'the message box is open')
  expect(of('claude_start_session').length === starts, 'the session that runs on the host is shown, without a start')
  await say('say:Hello from the host')
  await answered('Hello from the host')
  await idle()
  await page.locator('.thumbnail-add-btn').click()
  const menu = page.locator('.thumbnail-add-menu')
  await menu.waitFor({ timeout: 10_000 })
  const items = (await menu.locator('.thumbnail-add-menu-item').allInnerTexts()).map((item) => item.replace(/\s+/g, ' ').trim())
  expect(items.some((item) => item.endsWith('Antigravity Agent')) && items.some((item) => item.endsWith('Grok Agent')), `the menu lists the agents of the host: ${JSON.stringify(items)}`)
  await page.locator('.thumbnail-add-btn').click()
  await menu.waitFor({ state: 'detached', timeout: 10_000 })
  await page.locator('.sidebar-footer-buttons .settings-btn').last().click()
  await page.locator('.settings-panel').waitFor({ timeout: 10_000 })
  const tabs = page.locator('.settings-tab-btn')
  const section = page.locator('.bac-agent-settings')
  for (let index = 0; index < (await tabs.count()) && (await section.count()) === 0; index += 1) await tabs.nth(index).click()
  expect((await section.count()) === 2, `a block for each agent, saw ${await section.count()}`)
  const block = section.filter({ hasText: 'Antigravity' })
  await block.scrollIntoViewIfNeeded()
  const text = await block.innerText()
  const { signIn } = (await rig.call('bac:agents.list', {})).find((agent) => agent.id === 'agy')
  expect(text.includes(texts.settings.remoteInstalled), `the block says that the host has the agent: ${text.slice(0, 300)}`)
  expect(text.includes(named(texts.settings.remoteSetup, 'Antigravity')), 'and where it is set up')
  expect(signIn && text.includes(texts.settings.remoteSignIn.replace('{{command}}', signIn)), 'and how to sign in there')
  expect((await section.locator('input, textarea, button').count()) === 0, 'there is nothing to fill in and nothing to save')
  const whole = await page.locator('.settings-panel').innerText()
  expect(whole.includes(texts.settings.introRemote) && !whole.includes(texts.settings.intro), 'the section says that the agents run on the host')
  expect(!of('bac_agents').slice(asked).some((call) => call.args.op === 'configure'), 'nothing was asked to be stored')
  await shot('remote-host')
  await page.locator('.settings-panel .close-btn').click()
  await page.locator('.settings-panel').waitFor({ state: 'detached', timeout: 10_000 })
})

await step('Agent accounts shows the four statuses, signs in with OAuth and device codes, and cancels only its own flow', async () => {
  accountTarget = true
  await sending
  await page.reload()
  await page.locator('.bac-accounts-button').click()
  const dialog = page.locator('.bac-accounts')
  const row = id => dialog.locator('[data-provider="' + id + '"]')
  for (const id of ['claude', 'codex', 'agy', 'grok']) {
    await row(id).getByText(texts.accounts.signedOut, { exact: true }).waitFor({ timeout: 5000 })
  }
  expect((await dialog.locator('.bac-accounts-target').innerText()).includes('Fixture host'), 'sign-in targets the selected host')
  await shot('accounts')
  await row('claude').locator('button').click()
  const claudeCode = page.locator('.dialog .dialog-input')
  await claudeCode.fill('fixture')
  await claudeCode.press('Enter')
  await row('claude').getByText(texts.accounts.signedIn, { exact: true }).waitFor({ timeout: 5000 })
  await row('codex').locator('button').click()
  await page.getByText('TEST-1234', { exact: true }).waitFor({ timeout: 5000 })
  await row('codex').getByText(texts.accounts.signedIn, { exact: true }).waitFor({ timeout: 5000 })
  await row('agy').locator('button').click()
  const input = dialog.locator('input[type=password]')
  await input.fill('fixture')
  await input.press('Enter')
  await dialog.getByText(texts.accounts.signedIn, { exact: true }).waitFor({ timeout: 5000 })
  await dialog.locator('.cancel').click()
  await row('agy').getByText(texts.accounts.signedIn, { exact: true }).waitFor({ timeout: 5000 })
  await row('grok').locator('button').click()
  await dialog.getByText('TEST-CODE', { exact: true }).waitFor({ timeout: 5000 })
  await dialog.locator('.cancel').click()
  await until(() => of('bac_agents').some(({ args }) => args.params?.action === 'cancel' && args.params?.loginId === 'grok-one'), 'cancel the Grok login')
  await dialog.locator('.cancel').click()
})

await step('a window whose host does not offer the agents starts nothing', async () => {
  const starts = of('claude_start_session').length
  offered = false
  accountTarget = false
  await sending
  await page.reload()
  const card = panel.locator('.claude-permission-card')
  await card.waitFor({ timeout: 20_000 })
  const text = await card.innerText()
  expect(text.includes(texts.failure.titleUnknown), `the card says that the agent is not available: ${text.slice(0, 200)}`)
  expect(text.includes(texts.failure.not_offered), 'and why')
  expect(!(await input.isVisible()), 'there is no message box to type into')
  await page.locator('.thumbnail-add-btn').click()
  const menu = page.locator('.thumbnail-add-menu')
  await menu.waitFor({ timeout: 10_000 })
  const items = await menu.locator('.thumbnail-add-menu-item').allInnerTexts()
  expect(items.length > 0 && !items.some((item) => /Antigravity|Grok/.test(item)), `the menu does not list the agents: ${JSON.stringify(items)}`)
  expect(of('claude_start_session').length === starts, 'no start was asked for')
  expect((await rig.state('t-agy'))?.agent?.id === 'agy', 'the session on the host is left alone')
  await shot('not-offered')
})

await sending
console.log(results.join('\n'))
console.log(`errors the page logged: ${problems.length}`)
for (const problem of problems.slice(0, 15)) console.log(`  ${problem}`)
await browser.close()
server.close()
await rig.closeAll().catch((error) => console.log(`the sidecar was not closed: ${String(error).slice(0, 200)}`))
rmSync(scratch, { recursive: true, force: true })
const passed = !failed && problems.length === 0
console.log(passed ? `agent screens (${language}): ${results.length} steps passed` : `agent screens (${language}): FAILED`)
process.exit(passed ? 0 : 1)
