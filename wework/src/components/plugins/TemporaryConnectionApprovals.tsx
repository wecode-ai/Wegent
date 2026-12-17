import { memo, useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import {
  createTemporaryConnectionApprovalSource,
  type TemporaryConnectionApproval,
  type TemporaryConnectionApprovalApi,
} from '@/api/backend/temporaryConnectionApproval'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import type { RuntimeTaskAddress } from '@/types/api'
import type { WorkbenchMessage } from '@/types/workbench'
import { Tooltip } from '@/components/ui/tooltip'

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
      {requests.map(request => (
        <div key={request.approvalId} className="flex items-center justify-between gap-3 text-sm">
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
      ))}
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
