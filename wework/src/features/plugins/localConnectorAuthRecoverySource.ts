import { isLocalConnectorPluginUnavailableError } from './waitForLocalConnectorAuthAvailability'
import type { TFunction } from 'i18next'
import type { LocalConnectorAuthTarget } from '@/api/local/localConnectorAuth'
import {
  localConnectorAuthHealth,
  localQrManageActionFromHealth,
} from '@/api/local/localConnectorAuth'
import { GITHUB_CLI_TARGET, isGithubCliTarget } from '@/api/local/githubCli'
import { latestConnectorAuthMessage } from './localConnectorAuthGate'
import type { WorkbenchMessage } from '@/types/workbench'

export interface PendingConnectorAuth {
  target: LocalConnectorAuthTarget
  title?: string
  cloud?: { slug: string }
}

export interface ConnectorAuthRecoveryInput {
  messages: WorkbenchMessage[]
  onResumeSend(input: string): Promise<void> | void
  onError?(message: string): void
  active?: boolean
  cloudConnection?: { apiBaseUrl?: string | null; token?: string | null }
  t: TFunction
}

/** A conversation owns the unresolved native health request and its authorization card. */
export function createLocalConnectorAuthRecoverySource() {
  const listeners = new Set<() => void>()
  const handled = new Set<string>()
  let input: ConnectorAuthRecoveryInput | null = null
  let pending: PendingConnectorAuth | null = null
  let pendingMessageId: string | null = null
  let request: { messageId: string; version: number } | null = null
  let version = 0
  let scope: string | null = null

  const publish = () => listeners.forEach(listener => listener())
  const invalidate = (consume: boolean) => {
    if (consume) {
      const candidate = input && latestConnectorAuthMessage(input.messages)
      if (candidate) handled.add(candidate.message.id)
      if (request) handled.add(request.messageId)
    }
    version++
    request = null
    pendingMessageId = null
    if (pending) {
      pending = null
      publish()
    }
  }
  const clearPending = () => invalidate(true)

  const reset = () => {
    input = null
    scope = null
    if (request || pending) invalidate(false)
  }

  // Ordinary streaming updates have no authorization state to subscribe to.
  // Clear the previous probe on commit, never during a speculative render.
  const idleView = {
    getSnapshot: () => null,
    subscribe() {
      reset()
      return () => undefined
    },
  }

  function reconcile(
    next: ConnectorAuthRecoveryInput,
    candidate: NonNullable<ReturnType<typeof latestConnectorAuthMessage>>
  ) {
    input = next
    const { message, hint, alternatives } = candidate
    const { id: messageId, status } = message
    const nextScope = JSON.stringify([next.active !== false, messageId, status, hint, alternatives])
    if (scope !== nextScope) {
      scope = nextScope
      version++
      request = null
    }
    if (pending && pendingMessageId !== messageId) invalidate(false)
    if (next.active === false) {
      if (pendingMessageId) handled.delete(pendingMessageId)
      if (pending || request) invalidate(false)
      return
    }
    if (
      pending ||
      request ||
      !messageId ||
      !hint.connectorSlug ||
      (status !== 'done' && status !== 'failed') ||
      handled.has(messageId)
    )
      return
    if (!hint.pluginKey) {
      const probe = { messageId, version }
      request = probe
      void Promise.resolve().then(() => {
        if (
          !listeners.size ||
          input?.active === false ||
          request !== probe ||
          version !== probe.version ||
          pending ||
          handled.has(messageId)
        )
          return
        request = null
        handled.add(messageId)
        pendingMessageId = messageId
        pending = {
          target: { pluginKey: '', connectorSlug: hint.connectorSlug },
          cloud: { slug: hint.connectorSlug },
        }
        publish()
      })
      return
    }
    const probe = { messageId, version }
    request = probe
    const isCurrent = () =>
      listeners.size > 0 &&
      input?.active !== false &&
      request === probe &&
      version === probe.version &&
      !pending &&
      !handled.has(messageId)
    void (async () => {
      let failure: string | undefined
      try {
        // Probe other accounts before waiting for a local login to sync.
        // Only deferred targets get a second check, sharing one sync budget.
        const targets = [hint, ...(alternatives ?? [])]
        const initialCount = targets.length
        let deadline: number | undefined
        for (const [index, item] of targets.entries()) {
          if (!item.pluginKey || !isCurrent()) return
          const identifiedTarget = {
            pluginKey: item.pluginKey,
            ...(item.marketplaceId ? { marketplaceId: item.marketplaceId } : {}),
            connectorSlug: item.connectorSlug,
            purpose: 'managed_recovery' as const,
            ...(item.instance ? { instance: item.instance } : {}),
          }
          const githubCli = isGithubCliTarget(identifiedTarget)
          const target = githubCli ? GITHUB_CLI_TARGET : identifiedTarget
          try {
            const defer = initialCount > 1 && index < initialCount
            let chatSyncWaitMs: number | undefined
            if (defer) chatSyncWaitMs = 0
            else if (index >= initialCount) {
              deadline ??= performance.now() + 45_000
              chatSyncWaitMs = Math.max(0, Math.ceil(deadline - performance.now()))
            }
            const health = await localConnectorAuthHealth(target, {
              chatSyncWaitMs,
              bypassCache: true,
              chatRecovery: true,
              sdkRejection: item.sdkRejection,
              prepareRuntime: true,
            })
            if (!isCurrent()) return
            if (health.localSyncPending) {
              if (defer && health.probeOutcome === 'reauth_required') targets.push(item)
              continue
            }
            const action = localQrManageActionFromHealth(health)
            if (action === 'logout' || action === 'wait' || action === 'disabled') continue
            if (action !== 'login') {
              failure ??= input?.t('workbench.plugins_local_auth_health_failed_for', {
                plugin: item.displayName,
              })
              continue
            }
            handled.add(messageId)
            pendingMessageId = messageId
            pending = {
              target: {
                ...target,
                ...(health.actionScope ? { actionScope: health.actionScope } : {}),
                ...(health.accountId ? { accountId: health.accountId } : {}),
                ...(health.connectionId ? { connectionId: health.connectionId } : {}),
              },
              ...(githubCli ? { title: input!.t('workbench.github_cli_login_title') } : {}),
            }
            publish()
            return
          } catch (error) {
            if (!isCurrent()) return
            failure ??= input?.t(
              isLocalConnectorPluginUnavailableError(error)
                ? 'workbench.plugins_local_auth_plugin_missing'
                : 'workbench.plugins_local_auth_health_failed_for',
              { plugin: item.displayName }
            )
          }
        }
        handled.add(messageId)
        if (failure) input?.onError?.(failure)
      } finally {
        if (request === probe) request = null
      }
    })()
  }

  return {
    clearPending,
    async completePending(expected: PendingConnectorAuth | null) {
      if (!expected || pending !== expected || !input || !listeners.size) return
      const current = input
      const latest = latestConnectorAuthMessage(current.messages)
      const canResume = current.active !== false && latest?.message.id === pendingMessageId
      clearPending()
      if (canResume)
        await current.onResumeSend(current.t('workbench.plugins_local_auth_resume_prompt'))
    },
    observe(next: ConnectorAuthRecoveryInput) {
      const candidate = latestConnectorAuthMessage(next.messages)
      if (!candidate) return idleView
      return {
        getSnapshot: () =>
          next.active !== false && pendingMessageId === candidate.message.id ? pending : null,
        subscribe(listener: () => void) {
          listeners.add(listener)
          reconcile(next, candidate)
          return () => {
            listeners.delete(listener)
            queueMicrotask(() => {
              if (!listeners.size) reset()
            })
          }
        },
      }
    },
  }
}
