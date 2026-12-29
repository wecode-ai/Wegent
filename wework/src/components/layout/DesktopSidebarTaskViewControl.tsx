import { memo, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { ActionMenu } from '@/components/common/ActionMenu'
import { TitlebarTooltip } from '@/components/topnav/TitlebarTooltip'
import { useRuntimeTaskLifecycleReadStore } from '@/features/workbench/runtimeTaskLifecycle'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ChevronDown, Columns3, ListTodo, RotateCw } from 'lucide-react'
import {
  createPriorityLifecycleAttentionSource,
  setsIntersect,
  type DesktopSidebarPriorityAttentionIndex,
} from './desktopSidebarPriorityAttention'

export type DesktopSidebarTaskViewAction = 'priority' | 'board' | 'collapse-read'

export interface DesktopSidebarTaskViewControlProps {
  closeMenu?: () => void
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
  closeMenu,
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
  const Icon = action === 'collapse-read' ? RotateCw : action === 'board' ? Columns3 : ListTodo
  const withMenuClose = (run: () => void) => () => {
    run()
    closeMenu?.()
  }

  return (
    <span
      data-testid="runtime-task-view-control"
      className={
        closeMenu
          ? 'flex w-full items-center'
          : 'sidebar-view-split inline-flex shrink-0 items-center rounded-lg'
      }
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
          onClick={withMenuClose(onRun)}
          aria-pressed={action === 'collapse-read' ? undefined : active}
          className={cn(
            'relative rounded-l-lg hover:bg-sidebar-hover hover:text-sidebar-text-primary focus-visible:outline-none keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-focus wework:keyboard:focus-visible:ring-blue-500',
            closeMenu
              ? 'sidebar-row workbench-icon-label flex-1 px-2 text-left text-base leading-5 text-sidebar-text-primary max-md:h-11'
              : 'flex h-7 shrink-0 items-center justify-center text-text-secondary',
            active && 'bg-sidebar-active text-sidebar-text-primary'
          )}
          aria-label={
            needsAttention
              ? t('workbench.priority_filter_needs_attention', '按优先级筛选，需要关注')
              : label
          }
        >
          <Icon
            className={cn('size-4 shrink-0', !closeMenu && 'translate-x-0.5')}
            aria-hidden="true"
          />
          {closeMenu && <span className="truncate">{label}</span>}
          {needsAttention && (
            <span
              data-testid="runtime-priority-filter-attention-dot"
              aria-hidden="true"
              className={cn(
                'size-1.5 shrink-0 rounded-full bg-primary',
                !closeMenu && 'absolute right-0.5 top-1'
              )}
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
            icon: ListTodo,
            testId: 'runtime-task-view-priority',
            shortcut: priorityShortcut ?? undefined,
            onSelect: withMenuClose(() => onSelect('priority')),
          },
          {
            label: collapseReadLabel,
            icon: RotateCw,
            testId: 'runtime-task-view-collapse-read',
            shortcut: collapseReadShortcut ?? undefined,
            onSelect: withMenuClose(() => onSelect('collapse-read')),
          },
          ...(boardAvailable
            ? [
                {
                  label: t('workbench.work_item_create_title', '看板'),
                  icon: Columns3,
                  testId: 'runtime-task-view-board',
                  onSelect: withMenuClose(() => onSelect('board')),
                },
              ]
            : []),
          ...(hasCollapsedReadConversations
            ? [
                {
                  label: t('workbench.expand_read_conversations', '展开已读会话'),
                  testId: 'runtime-task-view-expand-read',
                  onSelect: withMenuClose(onExpandReadConversations),
                },
              ]
            : []),
        ]}
        density={closeMenu ? 'compact' : 'dense'}
        unstyledTrigger
        triggerClassName={cn(
          'flex shrink-0 items-center justify-center rounded-r-lg text-text-secondary hover:bg-sidebar-hover hover:text-sidebar-text-primary aria-expanded:text-sidebar-text-primary focus-visible:outline-none keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-focus wework:keyboard:focus-visible:ring-blue-500',
          !closeMenu && '[&_svg]:size-3 [&_svg]:-translate-x-0.5'
        )}
      />
    </span>
  )
}

const returnFalse = () => false

// Keep the incremental attention index alive across menu openings without updating the worklist.
export const DesktopSidebarTaskViewControlWithAttention = memo(
  function DesktopSidebarTaskViewControlWithAttention({
    attentionIndex,
    unreadTaskKeys,
    children,
    ...props
  }: Omit<DesktopSidebarTaskViewControlProps, 'priorityNeedsAttention' | 'closeMenu'> & {
    attentionIndex: DesktopSidebarPriorityAttentionIndex
    unreadTaskKeys: ReadonlySet<string>
    children?: (renderControl: (closeMenu: () => void) => ReactNode) => ReactNode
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
    const renderControl = (closeMenu?: () => void) => (
      <DesktopSidebarTaskViewControl
        {...props}
        closeMenu={closeMenu}
        priorityNeedsAttention={staticNeedsAttention || lifecycleNeedsAttention}
      />
    )
    return children ? children(renderControl) : renderControl()
  }
)
