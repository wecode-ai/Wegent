import { SteppedDotSpinner } from '@/components/common/SteppedDotSpinner'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import type { ConnectionEventSubscription } from '@/lib/runtime-connection-events'
import { sidebarEventState } from '@/lib/sidebar-event-state'
import { Download, RadioReceiver, TriangleAlert } from 'lucide-react'

const eventIcons = {
  execution_error: TriangleAlert,
  observation_error: TriangleAlert,
  received: Download,
  preparing: RadioReceiver,
}

export function SidebarConnectionEventStatus({
  subscription,
  taskId,
}: {
  subscription: ConnectionEventSubscription
  taskId: string
}) {
  const { t } = useTranslation('common')
  const state = sidebarEventState(subscription)
  const label =
    state === 'execution_error'
      ? t('workbench.connection_event_needs_attention', '事件继续执行遇到问题，请查看会话')
      : state === 'received'
        ? t('workbench.sidebar_event_received', '事件已到达，等待继续')
        : state === 'observation_error'
          ? t('workbench.sidebar_event_error', '事件监听异常')
          : state === 'preparing'
            ? t('workbench.connection_event_preparing', '正在设置事件等待')
            : state === 'retrying'
              ? t('workbench.connection_event_sync_retrying', '正在恢复事件监听')
              : t('workbench.sidebar_event_waiting', '等待事件')
  const Icon = state === 'waiting' || state === 'retrying' ? null : eventIcons[state]
  return (
    <Tooltip label={label} testId={`runtime-local-task-event-tooltip-${taskId}`}>
      <span
        data-testid={`runtime-local-task-event-${taskId}`}
        data-state={state}
        role="status"
        aria-label={label}
        className="inline-flex h-6 w-6 items-center justify-center text-[rgb(var(--color-sidebar-text-muted))]"
      >
        {Icon ? (
          <Icon className="h-4 w-4" aria-hidden="true" />
        ) : (
          <SteppedDotSpinner className="h-4 w-4" waiting />
        )}
      </span>
    </Tooltip>
  )
}
