import { createHttpClient, observeTokenRejection } from '@/api/http'
import type { User } from '@/types/api'
import type { CloudConnectionContextValue } from './CloudConnectionContext'
import { CLOUD_STARTUP_REQUEST_TIMEOUT_MS } from './cloudConnectionSessionHelpers'
import { getJwtExpiry, type CloudConnectionSnapshot } from './cloudConnectionStorage'

interface ActiveImpersonation {
  apiBaseUrl: string
  actorId: number
  impersonation: NonNullable<CloudConnectionContextValue['impersonation']>
  user: User
  token: string
  tokenExpiresAt: number
  refresh?: Promise<User | null>
  dispose(): void
}

function cloudClient(baseUrl: string, token: string, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(CLOUD_STARTUP_REQUEST_TIMEOUT_MS)
  return createHttpClient({
    baseUrl,
    getToken: () => token,
    sensitive: true,
    redirectOnUnauthorized: false,
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
  })
}

/** Native refresh and persistence continue to own the original account. */
export function createCloudImpersonation(
  current: () => CloudConnectionContextValue,
  publish: () => void
) {
  let active: ActiveImpersonation | undefined
  const reset = () => {
    if (!active) return
    active.refresh = undefined
    active.dispose()
    active = undefined
  }
  const exit = () => {
    if (!active) return
    reset()
    publish()
  }
  const start = async (userId: number) => {
    const { apiBaseUrl, user: actor, token, accountSession } = current()
    if (!actor || !apiBaseUrl || !token || !accountSession || active || userId === actor.id) {
      throw new Error('Account is unavailable')
    }
    const { signal } = accountSession
    const { access_token: accessToken } = await cloudClient(apiBaseUrl, token, signal).post<{
      access_token: string
    }>('/auth/impersonate', { user_id: userId })
    const expiresAt = getJwtExpiry(accessToken)
    if (!expiresAt || expiresAt <= Date.now()) throw new Error('Invalid impersonation token')
    const user = await cloudClient(apiBaseUrl, accessToken, signal).get<User>('/users/me')
    signal.throwIfAborted()
    if (user.id !== userId || expiresAt <= Date.now()) {
      throw new Error('Invalid impersonation session')
    }
    const leave = () => {
      if (active?.impersonation.exit === leave) exit()
    }
    const stop = observeTokenRejection(accessToken, leave)
    const timer = window.setTimeout(leave, expiresAt - Date.now())
    active = {
      actorId: actor.id,
      apiBaseUrl,
      user,
      token: accessToken,
      tokenExpiresAt: expiresAt,
      impersonation: { actorName: actor.user_name, webSessionId: crypto.randomUUID(), exit: leave },
      dispose() {
        window.clearTimeout(timer)
        stop()
      },
    }
    publish()
  }
  const reload = async (request: ActiveImpersonation) => {
    try {
      const user = await cloudClient(
        request.apiBaseUrl,
        request.token,
        current().accountSession?.signal
      ).get<User>('/users/me')
      if (active !== request || request.user.id !== user.id) return null
      request.user = user
      publish()
      return user
    } catch {
      return null
    } finally {
      request.refresh = undefined
    }
  }
  const refresh = () => {
    if (!active) return Promise.resolve(null)
    return (active.refresh ??= reload(active))
  }
  const resolve = (actor: CloudConnectionSnapshot) => {
    if (
      active &&
      (actor.status !== 'connected' ||
        actor.user?.id !== active.actorId ||
        actor.apiBaseUrl !== active.apiBaseUrl ||
        active.tokenExpiresAt <= Date.now())
    )
      reset()
    if (!active) return actor
    return {
      ...actor,
      user: active.user,
      token: active.token,
      tokenExpiresAt: active.tokenExpiresAt,
      credentialMode: null,
    }
  }
  return {
    start,
    refresh,
    resolve,
    reset,
    get session() {
      return active?.impersonation
    },
  }
}
