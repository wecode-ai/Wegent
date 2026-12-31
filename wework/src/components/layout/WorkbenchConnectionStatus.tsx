import { CloudOff, Monitor, type LucideIcon } from 'lucide-react'
import { useContext } from 'react'
import { Tooltip } from '@/components/ui/tooltip'
import { useLocalExecutorCloudConnectionStatus } from '@/features/cloud-connection/localExecutorCloudConnectionStatus'
import { useCloudConnection } from '@/features/cloud-connection/useCloudConnection'
import { LocalRuntimeNoticeContext } from '@/features/local-runtime/localRuntimeNoticeContext'
import { useTranslation } from '@/hooks/useTranslation'
import { isLocalFirstAppRuntime } from '@/lib/runtime-mode'

function ServiceStatus({
  icon: Icon,
  testId,
  label,
  detail,
}: {
  icon: LucideIcon
  testId: string
  label: string
  detail: string
}) {
  return (
    <Tooltip label={detail} side="top">
      <span data-testid={testId} className="flex min-w-0 items-center gap-1">
        <Icon aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
        <span className="truncate">{label}</span>
      </span>
    </Tooltip>
  )
}

export function WorkbenchConnectionStatus() {
  const { t } = useTranslation('common')
  const { t: runtime } = useTranslation('localRuntime')
  const cloud = useCloudConnection()
  const executor = useLocalExecutorCloudConnectionStatus()
  const failure = useContext(LocalRuntimeNoticeContext)
  if (!isLocalFirstAppRuntime()) return null

  // Signed-out sessions have their own sign-in action. Detached workspaces don't own the executor connection.
  const offline =
    !failure &&
    executor.apiBaseUrl &&
    executor.apiBaseUrl === cloud.apiBaseUrl &&
    !executor.connected
  const warning =
    cloud.status === 'expired'
      ? t('workbench.cloud_connection_attention')
      : cloud.isConnected && (cloud.error || offline)
        ? t('workbench.cloud_connection_status_error')
        : null
  if (!warning && !failure) return null

  return (
    <div role="status" className="flex min-w-0 items-center gap-3">
      {warning && (
        <ServiceStatus
          icon={CloudOff}
          testId="workbench-cloud-status"
          label={warning}
          detail={cloud.error || warning}
        />
      )}
      {failure && (
        <ServiceStatus
          icon={Monitor}
          testId="workbench-local-status"
          label={runtime(failure.retrying ? 'service_retrying' : 'service_unavailable_title')}
          detail={failure.error}
        />
      )}
    </div>
  )
}
