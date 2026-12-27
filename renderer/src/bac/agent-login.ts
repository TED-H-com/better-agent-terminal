// The account picker and the protocol contain no access tokens, storage paths or CLI output.
// Status is scoped to the window's active account (never a different saved account).
export const providers = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', grok: 'Grok' }
export type Provider = keyof typeof providers
export type AcpProvider = 'agy' | 'grok'
export type AccountStatus = 'checking' | 'signedIn' | 'signedOut' | 'missing' | 'unknown' | 'unsupported' | 'busy' | 'offline'
export type LoginResult =
  | { state: Exclude<AccountStatus, 'checking' | 'offline'> | 'failed' | 'cancelled' | 'expired' }
  | { state: 'pending'; loginId?: string }
  | { state: 'device'; url: string; code: string }
  | { state: 'authorization'; url: string }

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

export function statusOf(provider: Provider, answer: unknown): AccountStatus {
  const data = record(answer)
  if (provider === 'claude') {
    const loggedIn = data.loggedIn ?? data.authenticated
    return typeof loggedIn === 'boolean' ? (loggedIn ? 'signedIn' : 'signedOut') : 'unknown'
  }
  if (provider === 'codex') {
    if (!Array.isArray(data.accounts)) return 'unknown'
    const accounts = data.accounts.map(record)
    const active = accounts.find(entry => entry.active === true)
      ?? accounts.find(entry => !!data.activeAccountId && entry.id === data.activeAccountId)
      ?? accounts.find(entry => !entry.unified && !!data.activeCodexHome && entry.codexHome === data.activeCodexHome)
    if (!active || active.needsLogin === true || active.authenticated === false) return 'signedOut'
    return active.authenticated === true ? 'signedIn' : 'unknown'
  }
  switch (data.state) {
    case 'signedIn': case 'signedOut': case 'missing': case 'unsupported': case 'busy': return data.state
    default: return 'unknown'
  }
}

const origins = {
  agy: ['https://accounts.google.com', 'https://antigravity.google', 'https://antigravity.google.com'],
  grok: ['https://accounts.x.ai', 'https://auth.x.ai', 'https://x.ai', 'https://grok.com', 'https://accounts.grok.com'],
}

// A remote host supplies the challenge. Check the provider again before offering a link.
export function loginResult(id: AcpProvider, answer: unknown): LoginResult {
  const { state, url, loginId, code } = record(answer)
  if (state === 'pending') {
    if (loginId === undefined) return { state }
    if (typeof loginId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(loginId)) return { state, loginId }
  }
  if (state === 'device' || state === 'authorization') {
    if (typeof url !== 'string' || url.length > 8192) return { state: 'failed' }
    let link: URL
    try { link = new URL(url) } catch { return { state: 'failed' } }
    if (link.username || link.password || !origins[id].includes(link.origin)) return { state: 'failed' }
    if (id === 'agy' && state === 'authorization') return { state, url: link.href }
    if (id === 'grok' && state === 'device' && typeof code === 'string' && /^[A-Z\d-]{6,16}$/i.test(code)) {
      return { state, url: link.href, code }
    }
  }
  switch (state) {
    case 'signedIn': case 'signedOut': case 'missing': case 'unsupported': case 'busy':
    case 'unknown': case 'expired': case 'cancelled': return { state }
    default: return { state: 'failed' }
  }
}

type Call = (args: { agentId: AcpProvider; action: 'start' | 'poll' | 'cancel' | 'submit'; loginId?: string; code?: string }) => Promise<unknown>

// Start only on an explicit click. Cancelling while start is in flight still reaps the child
// when that request delivers the handle. A stale poll cannot overwrite a submitted code.
export function startLogin(id: AcpProvider, call: Call, show: (result: LoginResult) => void, interval = 1500) {
  let loginId: string | undefined
  let generation = 0
  let closed = false
  let awaitingCode = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    closed = true
    clearTimeout(timer)
    if (!loginId) return
    void call({ agentId: id, action: 'cancel', loginId }).catch(() => {})
    loginId = undefined
  }
  async function run(action: 'start' | 'poll' | 'submit', code?: string) {
    clearTimeout(timer)
    const sequence = ++generation
    let result: LoginResult
    try {
      result = loginResult(id, await call({ agentId: id, action, ...(loginId && { loginId }), ...(code && { code }) }))
      if (action === 'start' && result.state === 'pending') {
        if (!result.loginId) return fail()
        loginId = result.loginId
        if (closed) return cancel()
      }
    } catch {
      if (sequence === generation) fail()
      return
    }
    if (closed || sequence !== generation) return
    awaitingCode = result.state === 'authorization'
    if (result.state === 'pending' || awaitingCode || result.state === 'device') {
      if (!loginId) return fail()
      timer = setTimeout(() => void run('poll'), interval)
    } else {
      if (result.state !== 'signedIn') cancel()
      closed = true
    }
    show(result)
  }
  function fail() {
    if (closed) return
    cancel()
    show({ state: 'failed' })
  }
  void run('start')
  return {
    cancel: () => { if (!closed) cancel() },
    submit: (code: string) => {
      if (!awaitingCode || closed || !/^[!-~]{1,4096}$/.test(code)) return
      awaitingCode = false
      show({ state: 'pending' })
      void run('submit', code)
    },
  }
}
