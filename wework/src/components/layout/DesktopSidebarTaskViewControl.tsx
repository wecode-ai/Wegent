import { memo, useMemo, useSyncExternalStore } from 'react'
import { ActionMenu } from '@/components/common/ActionMenu'
import { TitlebarTooltip } from '@/components/topnav/TitlebarTooltip'
import { useRuntimeTaskLifecycleReadStore } from '@/features/workbench/runtimeTaskLifecycle'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ChevronDown, Columns3, ListFilter, RotateCw } from 'lucide-react'
import {
  createPriorityLifecycleAttentionSource,
  setsIntersect,
  type DesktopSidebarPriorityAttentionIndex,
} from './desktopSidebarPriorityAttention'

export type DesktopSidebarTaskViewAction = 'priority' | 'board' | 'collapse-read'

export interface DesktopSidebarTaskViewControlProps {
  action: DesktopSidebarTaskViewAction
  boardAvailable: boolean
  boardActive: boolean
  priorityActive: boolean
  priorityNeedsAttention: boolean
  priorityShortcut: string | null
  collapseReadShortcut: string | null
  hasCollapsedReadConversations: boolean
  onSelect: (action: DesktopSidebarTaskViewAction) => void
  onRun: () => void
  onExpandReadConversations: () => void
}

export function DesktopSidebarTaskViewControl({
  action,
  boardAvailable,
  boardActive,
  priorityActive,
  priorityNeedsAttention,
  priorityShortcut,
  collapseReadShortcut,
  hasCollapsedReadConversations,
  onSelect,
  onRun,
  onExpandReadConversations,
}: DesktopSidebarTaskViewControlProps) {
  const { t } = useTranslation('common')
  const collapseReadLabel = t('workbench.collapse_read_conversations', '收起已读会话')
  const priorityLabel = priorityActive
    ? t('workbench.priority_filter_turn_off', '关闭优先级筛选')
    : t('workbench.priority_filter', '按优先级筛选')
  const label =
    action === 'collapse-read'
      ? collapseReadLabel
      : action === 'board'
        ? t('workbench.work_item_create_title', '看板')
        : priorityLabel
  const active = action === 'board' ? boardActive : action === 'priority' && priorityActive
  const needsAttention = action === 'priority' && priorityNeedsAttention && !priorityActive
  const Icon = action === 'collapse-read' ? RotateCw : action === 'board' ? Columns3 : ListFilter

  return (
    <span
      data-testid="runtime-task-view-control"
      className={cn(
        'sidebar-view-split inline-flex shrink-0 items-center rounded-lg text-text-secondary transition-colors hover:bg-sidebar-hover has-[[aria-expanded=true]]:bg-sidebar-hover',
        active && 'bg-sidebar-active text-sidebar-text-primary hover:bg-sidebar-active'
      )}
    >
      <TitlebarTooltip
        label={label}
        shortcut={
          action === 'collapse-read'
            ? (collapseReadShortcut ?? undefined)
            : action === 'priority' && !priorityActive
              ? (priorityShortcut ?? undefined)
              : undefined
        }
        align="end"
        testId="runtime-priority-filter-tooltip"
      >
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="runtime-priority-filter-button"
          onClick={onRun}
          aria-pressed={action === 'collapse-read' ? undefined : active}
          className="relative flex h-7 shrink-0 items-center justify-center rounded-lg text-inherit hover:text-sidebar-text-primary focus-visible:outline-none keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-focus max-md:size-11 wework:keyboard:focus-visible:ring-blue-500"
          aria-label={
            needsAttention
              ? t('workbench.priority_filter_needs_attention', '按优先级筛选，需要关注')
              : label
          }
        >
          <Icon className="size-4 translate-x-0.5" aria-hidden="true" />
          {needsAttention && (
            <span
              data-testid="runtime-priority-filter-attention-dot"
              aria-hidden="true"
              className="absolute right-0.5 top-1 h-1.5 w-1.5 rounded-full bg-primary"
            />
          )}
        </ControlButton>
      </TitlebarTooltip>
      <ActionMenu
        ariaLabel={t('workbench.task_view_menu', '任务视图')}
        testId="runtime-task-view-menu-button"
        menuTestId="runtime-task-view-menu"
        icon={ChevronDown}
        placement="bottom-end"
        showTriggerTooltip={false}
        items={[
          {
            label: t('workbench.priority_filter', '按优先级筛选'),
            icon: ListFilter,
            testId: 'runtime-task-view-priority',
            shortcut: priorityShortcut ?? undefined,
            onSelect: () => onSelect('priority'),
          },
          {
            label: collapseReadLabel,
            icon: RotateCw,
            testId: 'runtime-task-view-collapse-read',
            shortcut: collapseReadShortcut ?? undefined,
            onSelect: () => onSelect('collapse-read'),
          },
          ...(boardAvailable
            ? [
                {
                  label: t('workbench.work_item_create_title', '看板'),
                  icon: Columns3,
                  testId: 'runtime-task-view-board',
                  onSelect: () => onSelect('board'),
                },
              ]
            : []),
          ...(hasCollapsedReadConversations
            ? [
                {
                  label: t('workbench.expand_read_conversations', '展开已读会话'),
                  testId: 'runtime-task-view-expand-read',
                  onSelect: onExpandReadConversations,
                },
              ]
            : []),
        ]}
        density="dense"
        unstyledTrigger
        triggerClassName="flex shrink-0 items-center justify-center rounded-lg text-inherit hover:text-sidebar-text-primary aria-expanded:text-sidebar-text-primary focus-visible:outline-none keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-focus [&_svg]:size-3 [&_svg]:-translate-x-0.5 wework:keyboard:focus-visible:ring-blue-500"
      />
    </span>
  )
}

const returnFalse = () => false

// Keep sidebar lifecycle attention subscription scoped to this control instead of the full sidebar.
export const DesktopSidebarTaskViewControlWithAttention = memo(
  function DesktopSidebarTaskViewControlWithAttention({
    attentionIndex,
    unreadTaskKeys,
    ...props
  }: Omit<DesktopSidebarTaskViewControlProps, 'priorityNeedsAttention'> & {
    attentionIndex: DesktopSidebarPriorityAttentionIndex
    unreadTaskKeys: ReadonlySet<string>
  }) {
    const lifecycleStore = useRuntimeTaskLifecycleReadStore()
    const canShowAttention = props.action === 'priority' && !props.priorityActive
    const staticNeedsAttention = useMemo(
      () =>
        canShowAttention &&
        (attentionIndex.hasNativeWaiting ||
          setsIntersect(unreadTaskKeys, attentionIndex.reminderKeys)),
      [attentionIndex, canShowAttention, unreadTaskKeys]
    )
    const trackLifecycle =
      canShowAttention && !staticNeedsAttention && attentionIndex.lifecycleKeys.size > 0
    const lifecycleAttentionSource = useMemo(
      () =>
        trackLifecycle
          ? createPriorityLifecycleAttentionSource(attentionIndex.lifecycleKeys, lifecycleStore)
          : null,
      [attentionIndex.lifecycleKeys, lifecycleStore, trackLifecycle]
    )
    const lifecycleNeedsAttention = useSyncExternalStore(
      lifecycleAttentionSource ? lifecycleAttentionSource.subscribe : subscribeIdleResource,
      lifecycleAttentionSource ? lifecycleAttentionSource.getNeedsAttention : returnFalse,
      lifecycleAttentionSource ? lifecycleAttentionSource.getNeedsAttention : returnFalse
    )
    return (
      <DesktopSidebarTaskViewControl
        {...props}
        priorityNeedsAttention={staticNeedsAttention || lifecycleNeedsAttention}
      />
    )
  }
)
