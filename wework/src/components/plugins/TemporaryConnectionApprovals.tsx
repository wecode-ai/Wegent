import { memo, useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import {
  createTemporaryConnectionApprovalSource,
  type TemporaryConnectionApproval,
  type TemporaryConnectionApprovalApi,
  type TemporaryConnectionDeclaredCapabilities,
} from '@/api/backend/temporaryConnectionApproval'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchMessage } from '@/types/workbench'
import { Tooltip } from '@/components/ui/tooltip'

interface CapabilitySection {
  key: 'dependencies' | 'cliReadTools' | 'cliActionTools' | 'actions'
  labelKey: string
  items: string[]
}

function formatDependency(
  entry: NonNullable<TemporaryConnectionDeclaredCapabilities['dependencies']>[number]
): string | null {
  if (typeof entry === 'string') return entry.trim() || null
  const alias = entry.alias?.trim()
  const source = [entry.marketplaceId?.trim(), entry.pluginId?.trim()].filter(Boolean).join('/')
  if (alias && source && alias !== source) return `${alias} (${source})`
  return source || alias || null
}

function withProviderIdentity(providerId: string | undefined, label: string | null): string | null {
  if (!label) return null
  const provider = providerId?.trim()
  return provider ? `${provider} · ${label}` : label
}

function formatCliReadTool(
  entry: NonNullable<TemporaryConnectionDeclaredCapabilities['cliReadTools']>[number]
): string | null {
  if (typeof entry === 'string') return entry.trim() || null
  const alias = entry.alias?.trim()
  const operations = (Array.isArray(entry.operations) ? entry.operations : entry.tools)
    ?.map(item => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
  if (operations?.length) {
    const label = alias ? `${alias}: ${operations.join(', ')}` : operations.join(', ')
    return withProviderIdentity(entry.providerId, label)
  }
  const target = entry.tool?.trim() || entry.toolId?.trim() || entry.connectorSlug?.trim()
  return withProviderIdentity(entry.providerId, [alias, target].filter(Boolean).join(':') || null)
}

function formatCliActionTool(
  entry: NonNullable<TemporaryConnectionDeclaredCapabilities['cliActionTools']>[number]
): string | null {
  if (typeof entry === 'string') return entry.trim() || null
  const alias = entry.alias?.trim()
  if (Array.isArray(entry.actions)) {
    const actions = entry.actions
      .map(item => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean)
    if (actions.length) {
      const label = alias ? `${alias}: ${actions.join(', ')}` : actions.join(', ')
      return withProviderIdentity(entry.providerId, label)
    }
  } else if (entry.actions && typeof entry.actions === 'object') {
    const formatted = Object.entries(entry.actions)
      .map(([actionId, ops]) => {
        const cleanId = actionId.trim()
        if (!cleanId) return null
        const cleanOps = Array.isArray(ops)
          ? ops.map(op => (typeof op === 'string' ? op.trim() : '')).filter(Boolean)
          : []
        return cleanOps.length ? `${cleanId} (${cleanOps.join(', ')})` : cleanId
      })
      .filter((item): item is string => Boolean(item))
    if (formatted.length) {
      const label = alias ? `${alias}: ${formatted.join(', ')}` : formatted.join(', ')
      return withProviderIdentity(entry.providerId, label)
    }
  }
  const actionId = entry.actionId?.trim()
  const target = entry.tool?.trim() || entry.toolId?.trim() || entry.connectorSlug?.trim()
  return withProviderIdentity(
    entry.providerId,
    [alias, actionId, target].filter(Boolean).join(':') || null
  )
}

function formatAction(
  entry: NonNullable<TemporaryConnectionDeclaredCapabilities['actions']>[number]
): string | null {
  if (typeof entry === 'string') return entry.trim() || null
  const id = entry.id?.trim()
  if (!id) return null
  const kinds = entry.resourceKinds?.map(item => item.trim()).filter(Boolean)
  return withProviderIdentity(entry.providerId, kinds?.length ? `${id} (${kinds.join(', ')})` : id)
}

function buildCapabilitySections(
  capabilities?: TemporaryConnectionDeclaredCapabilities
): CapabilitySection[] {
  if (!capabilities) return []
  const sections: CapabilitySection[] = [
    {
      key: 'dependencies',
      labelKey: 'workbench.temporary_connection_dependencies',
      items: (capabilities.dependencies ?? [])
        .map(formatDependency)
        .filter((item): item is string => Boolean(item)),
    },
    {
      key: 'cliReadTools',
      labelKey: 'workbench.temporary_connection_cli_read_tools',
      items: (capabilities.cliReadTools ?? [])
        .map(formatCliReadTool)
        .filter((item): item is string => Boolean(item)),
    },
    {
      key: 'cliActionTools',
      labelKey: 'workbench.temporary_connection_cli_action_tools',
      items: (capabilities.cliActionTools ?? [])
        .map(formatCliActionTool)
        .filter((item): item is string => Boolean(item)),
    },
    {
      key: 'actions',
      labelKey: 'workbench.temporary_connection_actions',
      items: (capabilities.actions ?? [])
        .map(formatAction)
        .filter((item): item is string => Boolean(item)),
    },
  ]
  return sections.filter(section => section.items.length > 0)
}

export function TemporaryConnectionApprovals({
  api,
  address,
  waiting,
  latestMessage,
}: {
  api?: TemporaryConnectionApprovalApi
  address?: Pick<RuntimeTaskAddress, 'deviceId' | 'taskId'> | null
  waiting: boolean
  latestMessage?: Pick<WorkbenchMessage, 'id' | 'role' | 'status'>
}) {
  if (!api || !address) return null
  const { deviceId, taskId } = address
  if (api.supportsDevice?.(deviceId) === false) return null
  const completedReply =
    latestMessage?.role === 'assistant' && latestMessage.status === 'done'
      ? latestMessage.id
      : undefined
  return (
    <ConversationApprovals
      key={JSON.stringify([deviceId, taskId])}
      api={api}
      deviceId={deviceId}
      taskId={taskId}
      waiting={waiting}
      completedReply={completedReply}
    />
  )
}

const ConversationApprovals = memo(function ConversationApprovals({
  api,
  deviceId,
  taskId,
  waiting,
  completedReply,
}: {
  api: TemporaryConnectionApprovalApi
  deviceId: string
  taskId: string
  waiting: boolean
  completedReply?: string
}) {
  const { t } = useTranslation('common')
  const source = useMemo(
    () => createTemporaryConnectionApprovalSource(api, deviceId, taskId),
    [api, deviceId, taskId]
  )
  const refreshKey = completedReply ?? (waiting ? undefined : null)
  const subscribe = useCallback(
    (listener: () => void) => source.subscribe(listener, refreshKey !== undefined),
    [source, refreshKey]
  )
  const { requests, failed, loading } = useSyncExternalStore(subscribe, source.getSnapshot)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState(false)
  const [resolved, setResolved] = useState(false)

  const confirm = async (request: TemporaryConnectionApproval) => {
    setConfirming(true)
    setResolved(false)
    setError(false)
    try {
      const approved = await invokeDesktopHost<boolean>(
        'runtime.confirmRemoteTemporaryConnection',
        {
          name: request.name,
          version: request.version,
          sha256: request.sha256,
          scope: request.scope,
        }
      )
      await api.resolve(deviceId, taskId, request, approved)
      await source.refresh()
      setResolved(approved)
    } catch {
      setError(true)
    } finally {
      setConfirming(false)
    }
  }

  if (requests.length === 0 && !error && !resolved && !failed) return null
  return (
    <div className="mx-auto w-full max-w-[760px] space-y-2 px-4 pb-4">
      {requests.map(request => {
        const capabilitySections = buildCapabilitySections(request.declaredCapabilities)
        return (
          <div key={request.approvalId} className="space-y-1.5 text-sm">
            <div className="flex items-center justify-between gap-3">
              <Tooltip label={`${request.name}@${request.version}`} onlyWhenTruncated="not-full">
                <span className="min-w-0 truncate">
                  {request.name}@{request.version}
                </span>
              </Tooltip>
              <Button
                size="sm"
                disabled={confirming}
                data-testid="temporary-connection-confirm"
                onClick={() => void confirm(request)}
              >
                {t('workbench.temporary_connection_confirm')}
              </Button>
            </div>
            {capabilitySections.length > 0 && (
              <dl
                data-testid="temporary-connection-capabilities"
                className="space-y-0.5 text-xs text-text-secondary"
              >
                {capabilitySections.map(section => (
                  <div key={section.key} className="flex flex-wrap gap-x-1.5">
                    <dt className="font-medium text-text-primary">{t(section.labelKey)}</dt>
                    <dd className="min-w-0 break-words">{section.items.join(', ')}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        )
      })}
      {failed && (
        <div role="alert" className="flex items-center justify-between gap-3 text-sm">
          {t('workbench.temporary_connection_list_failed')}
          <Button
            size="sm"
            disabled={loading}
            data-testid="temporary-connection-list-retry"
            onClick={() => void source.refresh()}
          >
            {t('workbench.retry')}
          </Button>
        </div>
      )}
      {error && <p role="alert">{t('workbench.temporary_connection_confirmation_failed')}</p>}
      {resolved && <p role="status">{t('workbench.temporary_connection_ready')}</p>}
    </div>
  )
})
