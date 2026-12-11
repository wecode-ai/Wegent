import { requestLocalExecutor } from '@/desktop/localExecutor'
import { openExternalUrl } from '@/lib/external-links'

type PendingStatus = 'starting' | 'waiting' | 'awaiting_code' | 'verifying'
type LoginError =
  | 'open'
  | 'login'
  | 'submit'
  | 'cancel'
  | 'timeout'
  | 'busy'
  | 'probe'
  | 'configuration'
  | 'verification'
  | 'verification_open'
type FlowStatus = PendingStatus | 'signed_in' | 'failed' | 'cancelled'
interface LoginReply {
  flowId: string
  status: FlowStatus
  authorizationUrl?: string
  error?: string
}
export interface AntigravityLoginSnapshot {
  phase: 'idle' | 'cancelling' | 'checking_account' | PendingStatus
  error: LoginError | null
  verification: 'opened' | 'not_requested' | null
}
interface LoginFlow {
  id?: string
  opened: boolean
  revision: number
  signedIn(): void
}

const idle: AntigravityLoginSnapshot = { phase: 'idle', error: null, verification: null }
const rpc = 'runtime.runner.acp_provider.auth'

function loginError(code: unknown): LoginError {
  switch (code) {
    case 'auth_busy':
      return 'busy'
    case 'configuration_changed':
      return 'configuration'
    case 'connection_timed_out':
      return 'timeout'
    case 'connection_failed':
      return 'probe'
    case 'invalid_authorization_url':
      return 'open'
    default:
      return 'login'
  }
}

function approvedAuthorizationUrl(value: string): boolean {
  if (value.length > 8192 || /\s/.test(value)) return false
  try {
    const url = new URL(value)
    const states = url.searchParams.getAll('state')
    const [state] = states
    const redirects = url.searchParams.getAll('redirect_uri')
    return (
      url.origin === 'https://accounts.google.com' &&
      url.pathname === '/o/oauth2/auth' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      states.length === 1 &&
      !!state &&
      state.length <= 512 &&
      redirects.length === 1 &&
      redirects[0] === 'https://antigravity.google/oauth-callback'
    )
  } catch {
    return false
  }
}

function approvedVerificationUrl(value: string): boolean {
  if (value.length > 8192 || /\s/.test(value)) return false
  try {
    const url = new URL(value)
    const redirects = url.searchParams.getAll('continue')
    return (
      url.origin === 'https://accounts.google.com' &&
      url.pathname === '/v3/signin/continue' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      redirects.length === 1 &&
      redirects[0] === 'https://developers.google.com/gemini-code-assist/auth/auth_success_gemini'
    )
  } catch {
    return false
  }
}

/** The settings subscription owns the native flow and its status requests. */
export function createAntigravityAccountSession() {
  const listeners = new Set<() => void>()
  let snapshot = idle
  let active: LoginFlow | null = null
  let scheduled: ReturnType<typeof setTimeout> | undefined

  const publish = (
    phase: AntigravityLoginSnapshot['phase'],
    error: LoginError | null = null,
    verification: AntigravityLoginSnapshot['verification'] = null
  ) => {
    snapshot = { phase, error, verification }
    for (const listener of listeners) listener()
  }
  const stopPolling = () => clearTimeout(scheduled)
  const finish = (
    flow: LoginFlow,
    error: LoginError | null = null,
    verification: AntigravityLoginSnapshot['verification'] = null
  ) => {
    if (active !== flow) return false
    active = null
    stopPolling()
    publish('idle', error, verification)
    return true
  }
  const cancelNative = (flowId: string) => requestLocalExecutor(`${rpc}.cancel`, { flowId })

  async function observe(flow: LoginFlow, reply: LoginReply, revision = flow.revision) {
    if (active !== flow || revision !== flow.revision) return
    if (reply.status === 'signed_in') {
      if (finish(flow)) flow.signedIn()
      return
    }
    if (reply.status === 'failed' || reply.status === 'cancelled') {
      finish(flow, reply.status === 'failed' ? loginError(reply.error) : null)
      return
    }
    if (reply.authorizationUrl && !flow.opened) {
      flow.opened = true
      const opened =
        approvedAuthorizationUrl(reply.authorizationUrl) &&
        (await openExternalUrl(reply.authorizationUrl, { target: 'system' }).catch(() => false))
      if (active !== flow) return
      if (!opened) {
        finish(flow, 'open')
        if (flow.id) void cancelNative(flow.id).catch(() => undefined)
        return
      }
    }
    publish(
      reply.status === 'starting' && flow.opened ? 'waiting' : reply.status,
      reply.status === 'awaiting_code' && snapshot.error === 'submit' ? 'submit' : null
    )
    const id = flow.id
    if (id) scheduled = setTimeout(() => void check(flow, id, revision), 1000)
  }

  async function check(flow: LoginFlow, flowId: string, revision: number) {
    if (active !== flow || revision !== flow.revision) return
    try {
      const status = await requestLocalExecutor<LoginReply>(`${rpc}.status`, { flowId })
      await observe(flow, status, revision)
    } catch {
      if (revision === flow.revision && finish(flow, 'login')) {
        void cancelNative(flowId).catch(() => undefined)
      }
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (listeners.size || !active) return
        const id = active.id
        finish(active)
        if (id) void cancelNative(id).catch(() => undefined)
      }
    },
    async start(executable: string | undefined, signedIn: () => void) {
      if (!listeners.size || active || snapshot.phase !== 'idle') return
      const flow: LoginFlow = { opened: false, revision: 0, signedIn }
      active = flow
      publish('starting')
      try {
        const reply = await requestLocalExecutor<LoginReply>(`${rpc}.start`, { executable })
        if (active !== flow) {
          void cancelNative(reply.flowId).catch(() => undefined)
          return
        }
        flow.id = reply.flowId
        await observe(flow, reply)
      } catch (error) {
        const id = flow.id
        const code = error && typeof error === 'object' && 'code' in error ? error.code : null
        if (finish(flow, loginError(code)) && id) void cancelNative(id).catch(() => undefined)
      }
    },
    async checkAccount(signInRequired?: () => void) {
      if (!listeners.size || active || snapshot.phase !== 'idle') return
      const flow: LoginFlow = { opened: false, revision: 0, signedIn: () => undefined }
      active = flow
      publish('checking_account')
      try {
        const reply = await requestLocalExecutor<{
          status: string
          verificationUrl?: string
        }>(rpc + '.verify_account')
        if (active !== flow) return
        if (reply.status === 'sign_in_required') {
          if (finish(flow)) signInRequired?.()
          return
        }
        if (reply.status === 'no_verification_requested') {
          finish(flow, null, 'not_requested')
          return
        }
        const url = reply.verificationUrl
        if (reply.status !== 'verification_required' || !url || !approvedVerificationUrl(url)) {
          finish(flow, 'verification')
          return
        }
        const opened = await openExternalUrl(url, { target: 'system' }).catch(() => false)
        finish(flow, opened ? null : 'verification_open', opened ? 'opened' : null)
      } catch {
        finish(flow, 'verification')
      }
    },
    async submit(code: string) {
      const flow = active
      if (!flow?.id || snapshot.phase !== 'awaiting_code' || !code.trim()) return
      const flowId = flow.id
      const revision = ++flow.revision
      stopPolling()
      publish('verifying')
      try {
        const reply = await requestLocalExecutor<LoginReply>(`${rpc}.complete`, {
          flowId,
          code: code.trim(),
        })
        await observe(flow, reply, revision)
      } catch {
        if (active !== flow) return
        publish('awaiting_code', 'submit')
        scheduled = setTimeout(() => void check(flow, flowId, revision), 1000)
      }
    },
    async cancel() {
      if (!active) return
      const id = active.id
      if (!id) {
        finish(active)
        return
      }
      active = null
      stopPolling()
      publish('cancelling')
      try {
        await cancelNative(id)
        publish('idle')
      } catch {
        publish('idle', 'cancel')
      }
    },
  }
}
