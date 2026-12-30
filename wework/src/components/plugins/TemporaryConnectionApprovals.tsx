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
import type { RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/api'
import type { WorkbenchMessage } from '@/types/workbench'
import { Tooltip } from '@/components/ui/tooltip'

interface CapabilitySection {
  key: 'dependencies' | 'cliReadTools' | 'cliActionTools' | 'actions'
  labelKey: string
  items: string[]
}

function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function formatDependency(
  entry: NonNullable<TemporaryConnectionDeclaredCapabilities['dependencies']>[number]
): string | null {
  if (typeof entry === 'string') return entry.trim() || null
  if (!entry || typeof entry !== 'object') return null
  const alias = trimString(entry.alias)
  const source = [trimString(entry.marketplaceId), trimString(entry.pluginId)]
    .filter(Boolean)
    .join('/')
  if (alias && source && alias !== source) return `${alias} (${source})`
  return source || alias || null
}

function withProviderIdentity(providerId: unknown, label: string | null): string | null {
  if (!label) return null
  const provider = trimString(providerId)
  return provider ? `${provider} · ${label}` : label
}

function formatCliReadTool(
  entry: NonNullable<TemporaryConnectionDeclaredCapabilities['cliReadTools']>[number]
): string | null {
  if (typeof entry === 'string') return entry.trim() || null
  if (!entry || typeof entry !== 'object') return null
  const alias = trimString(entry.alias)
  const rawOperations = Array.isArray(entry.operations)
    ? entry.operations
    : Array.isArray(entry.tools)
      ? entry.tools
      : undefined
  const operations = rawOperations?.map(trimString).filter(Boolean)
  if (operations?.length) {
    const label = alias ? `${alias}: ${operations.join(', ')}` : operations.join(', ')
    return withProviderIdentity(entry.providerId, label)
  }
  const target =
    trimString(entry.tool) || trimString(entry.toolId) || trimString(entry.connectorSlug)
  return withProviderIdentity(entry.providerId, [alias, target].filter(Boolean).join(':') || null)
}

function formatCliActionTool(
  entry: NonNullable<TemporaryConnectionDeclaredCapabilities['cliActionTools']>[number]
): string | null {
  if (typeof entry === 'string') return entry.trim() || null
  if (!entry || typeof entry !== 'object') return null
  const alias = trimString(entry.alias)
  if (Array.isArray(entry.actions)) {
    const actions = entry.actions.map(trimString).filter(Boolean)
    if (actions.length) {
      const label = alias ? `${alias}: ${actions.join(', ')}` : actions.join(', ')
      return withProviderIdentity(entry.providerId, label)
    }
  } else if (entry.actions && typeof entry.actions === 'object') {
    const formatted = Object.entries(entry.actions)
      .map(([actionId, ops]) => {
        const cleanId = trimString(actionId)
        if (!cleanId) return null
        const cleanOps = Array.isArray(ops) ? ops.map(trimString).filter(Boolean) : []
        return cleanOps.length ? `${cleanId} (${cleanOps.join(', ')})` : cleanId
      })
      .filter((item): item is string => Boolean(item))
    if (formatted.length) {
      const label = alias ? `${alias}: ${formatted.join(', ')}` : formatted.join(', ')
      return withProviderIdentity(entry.providerId, label)
    }
  }
  const actionId = trimString(entry.actionId)
  const target =
    trimString(entry.tool) || trimString(entry.toolId) || trimString(entry.connectorSlug)
  return withProviderIdentity(
    entry.providerId,
    [alias, actionId, target].filter(Boolean).join(':') || null
  )
}

function formatAction(
  entry: NonNullable<TemporaryConnectionDeclaredCapabilities['actions']>[number]
): string | null {
  if (typeof entry === 'string') return entry.trim() || null
  if (!entry || typeof entry !== 'object') return null
  const id = trimString(entry.id)
  if (!id) return null
  const kinds = Array.isArray(entry.resourceKinds)
    ? entry.resourceKinds
        .filter((kind): kind is string => typeof kind === 'string')
        .map(kind => kind.trim())
        .filter(Boolean)
    : undefined
  return withProviderIdentity(entry.providerId, kinds?.length ? `${id} (${kinds.join(', ')})` : id)
}

function buildCapabilitySections(
  capabilities?: TemporaryConnectionDeclaredCapabilities
): CapabilitySection[] {
  if (!capabilities || typeof capabilities !== 'object') return []
  const sections: CapabilitySection[] = [
    {
      key: 'dependencies',
      labelKey: 'workbench.temporary_connection_dependencies',
      items: (Array.isArray(capabilities.dependencies) ? capabilities.dependencies : [])
        .map(formatDependency)
        .filter((item): item is string => Boolean(item)),
    },
    {
      key: 'cliReadTools',
      labelKey: 'workbench.temporary_connection_cli_read_tools',
      items: (Array.isArray(capabilities.cliReadTools) ? capabilities.cliReadTools : [])
        .map(formatCliReadTool)
        .filter((item): item is string => Boolean(item)),
    },
    {
      key: 'cliActionTools',
      labelKey: 'workbench.temporary_connection_cli_action_tools',
      items: (Array.isArray(capabilities.cliActionTools) ? capabilities.cliActionTools : [])
        .map(formatCliActionTool)
        .filter((item): item is string => Boolean(item)),
    },
    {
      key: 'actions',
      labelKey: 'workbench.temporary_connection_actions',
      items: (Array.isArray(capabilities.actions) ? capabilities.actions : [])
        .map(formatAction)
        .filter((item): item is string => Boolean(item)),
    },
  ]
  return sections.filter(section => section.items.length > 0)
}

function isTemporaryConnectionApprovalTaskReady({
  creating,
  task,
}: {
  creating?: boolean
  task?: Pick<RuntimeTaskSummary, 'optimistic' | 'status'> | null
}): boolean {
  if (creating) return false
  if (task?.status === 'archived') return false
  if (task?.optimistic === true && (task.status === 'creating' || task.status === 'failed')) {
    return false
  }
  return true
}

export function TemporaryConnectionApprovals({
  api,
  address,
  waiting,
  latestMessage,
  creating,
  task,
}: {
  api?: TemporaryConnectionApprovalApi
  address?: Pick<RuntimeTaskAddress, 'deviceId' | 'taskId'> | null
  waiting: boolean
  latestMessage?: Pick<WorkbenchMessage, 'id' | 'role' | 'status'>
  creating?: boolean
  task?: Pick<RuntimeTaskSummary, 'optimistic' | 'status'> | null
}) {
  if (!api || !address || !isTemporaryConnectionApprovalTaskReady({ creating, task })) return null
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
