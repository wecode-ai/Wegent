import {
  digest,
  IntegrationError,
  requireValue,
  type Failure,
  type State,
} from '@wegent/collaboration/project-integrations/protocol'
import { scheduleDshRequest } from '@/api/dsh/backgroundRequests'
import type { CloudConnectionContextValue } from '@/features/cloud-connection/CloudConnectionContext'

// Reserve the other shared DSH socket for unrelated work, across windows.
export function sourceRequest<T>(signal: AbortSignal, run: () => Promise<T>) {
  return navigator.locks.request('wework.program.source', { signal }, run)
}

export async function desktopRequest<T>(body: State, signal: AbortSignal): Promise<T> {
  const perform = () =>
    scheduleDshRequest(
      'background',
      async () => {
        const response = await fetch('/wework/connections/v1/project', {
          method: 'POST',
          credentials: 'same-origin',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal,
        })
        const value = (await response.json()) as { result: T; error?: Failure }
        requireValue(response.ok && !value.error, value.error ?? 'offline')
        return value.result
      },
      signal
    )
  return ['read', 'authorizeMcp', 'deliver'].includes(String(body.op))
    ? sourceRequest(signal, perform)
    : perform()
}

export interface Watch {
  scope: string
  projectId: string
  projectStore: 'local' | 'backend'
  id: string
  revision: number
  interval: number
}

// A disconnected snapshot may still contain the previous account's identity.
export function programIdentity(cloud: CloudConnectionContextValue, userId: string | number) {
  const apiBaseUrl = cloud.isConnected ? (cloud.apiBaseUrl ?? '') : ''
  const actor = String(cloud.isConnected ? (cloud.user?.id ?? userId) : userId)
  return { actor, apiBaseUrl, owner: digest([apiBaseUrl, actor]) }
}

// A busy desktop bridge can reject the read before it starts. Retry discovery only.
export async function enabledPrograms(owner: string, account: AbortSignal): Promise<Watch[]> {
  let delay = 1000
  while (true) {
    account.throwIfAborted()
    try {
      const signal = AbortSignal.any([account, AbortSignal.timeout(45_000)])
      return await desktopRequest<Watch[]>({ op: 'watches', scope: owner }, signal)
    } catch (error) {
      account.throwIfAborted()
      const transient =
        error instanceof IntegrationError
          ? error.code === 'busy' || error.code === 'offline'
          : error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError')
      if (!transient) throw error
      if (delay === 1000) console.warn('[Wework] Retrying project collector discovery')
      const retry = AbortSignal.any([account, AbortSignal.timeout(delay)])
      await new Promise<void>(resolve =>
        retry.addEventListener('abort', () => resolve(), { once: true })
      )
      delay = Math.min(delay * 2, 60_000)
    }
  }
}
