import { usePortalTarget } from '@/components/topnav/workspaceTabPortalOwnership'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'
import { DesktopWorkbenchSplitLayout } from '@/components/layout/DesktopWorkbenchSplitLayout'
import { WorkspaceSidebarAccount } from '@/components/layout/SidebarTools'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import { useTranslation } from '@/hooks/useTranslation'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { cn } from '@/lib/utils'
import { DesktopSidebarNavItem } from '@/components/layout/DesktopSidebarPrimitives'
import { DesktopViewNavigation } from '@/components/layout/DesktopViewNavigation'
import { SidebarSearchButton } from '@/components/layout/SidebarSearchButton'
import { WorkbenchSearchDialog } from '@/components/layout/WorkbenchSearchDialog'
import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import {
  WorkbenchMainHeaderPortal,
  WORKBENCH_MAIN_HEADER_PORTAL_ID,
} from '@/components/topnav/TitlebarActionsPortal'
import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import { usePendingReturn } from './usePendingQueue'
import { groupWorkRows, usePendingWorkRows, type PendingWorkRow } from './pendingWorkRows'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import { TabsList, TabsRoot, TabsTab } from '@wegent/collaboration/controls/Tabs'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  ArrowLeft,
  Inbox,
  ArrowUpRight,
  Bot,
  CircleCheck,
  CircleMinus,
  Folder,
  MessageCircle,
  MessagesSquare,
  RefreshCw,
  ScrollText,
  X,
} from 'lucide-react'
import { memo, useCallback, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { InteractionDraftRecovery } from './InteractionDraftRecovery'
import { InteractionTime } from './InteractionTime'
import { RuntimeInteractionReply } from './RuntimeInteractionReply'
import { IssueWaitingTime } from './IssueWaitingTime'
import { NotificationEntitySurface } from './NotificationEntitySurface'
import { canDiscussQuestion, useQuestionDiscussion } from './questionDiscussion'
import { canReplyToInteraction, interactionSource } from './runtimeInteractions'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'
import { createRuntimeInteractionsPageState } from './runtimeInteractionsPageState'
import { weworkTaskScheme } from './scheme'
import { openWeworkScheme } from './schemeEvents'
import { Tooltip } from '@/components/ui/tooltip'
import './runtime-interactions.css'

const sourceIcons = {
  task: <MessagesSquare className="h-4 w-4" aria-hidden="true" />,
  project: <Folder className="h-4 w-4" aria-hidden="true" />,
  stand_in: <Bot className="h-4 w-4" aria-hidden="true" />,
}

function originalUrl(row: PendingWorkRow): string {
  return row.originalUrl || (row.address ? weworkTaskScheme(row.address) : '')
}

function HistoryStatus({ dismissed, label }: { dismissed?: boolean; label: string }) {
  const Icon = dismissed ? CircleMinus : CircleCheck
  return (
    <span
      data-testid="interaction-history-status"
      data-status={dismissed ? 'dismissed' : 'handled'}
      className="inline-flex shrink-0 items-center gap-1 text-xs font-normal text-text-secondary"
    >
      <Icon className={cn('size-3.5', !dismissed && 'text-success')} aria-hidden="true" />
      {label}
    </span>
  )
}

const PendingWorkListRow = memo(function PendingWorkListRow({
  id,
  source,
  timestamp,
  title,
  question,
  waitingSince,
  projectItem,
  dismissed,
  historyLabel,
  selected,
  dismissLabel,
  dismissDisabled,
  onSelect,
  onDismiss,
}: Pick<
  PendingWorkRow,
  | 'id'
  | 'source'
  | 'timestamp'
  | 'title'
  | 'question'
  | 'waitingSince'
  | 'projectItem'
  | 'dismissed'
> & {
  historyLabel: string | null
  selected: boolean
  dismissLabel: string
  dismissDisabled: boolean
  onSelect: (id: string) => void
  onDismiss: (id: string) => void
}) {
  const history = historyLabel !== null
  const questionFirst = projectItem || history
  const heading = questionFirst ? question || title : title || question
  const summary = questionFirst ? title : question
  const showSummary = summary && summary !== heading
  return (
    <div className="group relative">
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="interaction-list-item"
        data-project-issue={projectItem ? 'true' : undefined}
        data-interaction-id={id}
        aria-pressed={selected}
        className={cn(
          'flex min-h-12 w-full items-start rounded-[10px] px-2 py-1.5 text-left text-text-primary keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-inset',
          !history && 'pr-12 md:pr-9',
          selected ? 'bg-[rgb(var(--color-sidebar-active))]' : 'hover:bg-sidebar-hover'
        )}
        onClick={() => onSelect(id)}
      >
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-start justify-between gap-2">
            <Tooltip label={heading} onlyWhenTruncated="not-full">
              <span
                data-testid="interaction-list-title"
                className="min-w-0 truncate text-base leading-5"
              >
                {heading}
              </span>
            </Tooltip>
            <span className="mt-0.5 shrink-0 font-normal tabular-nums">
              <InteractionTime timestamp={timestamp} testId="interaction-list-time" />
            </span>
          </span>
          {(history || showSummary) && (
            <span className="mt-0.5 flex items-center gap-1.5 text-xs font-normal text-text-secondary">
              {history && <HistoryStatus dismissed={dismissed} label={historyLabel} />}
              {history && showSummary && <span aria-hidden="true">·</span>}
              {showSummary && (
                <Tooltip label={summary} onlyWhenTruncated="not-full">
                  <span data-testid="interaction-list-summary" className="min-w-0 truncate">
                    {summary}
                  </span>
                </Tooltip>
              )}
            </span>
          )}
          {!history && source === 'project' && waitingSince && (
            <IssueWaitingTime since={waitingSince} />
          )}
        </span>
      </ControlButton>
      {!history && (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="interaction-dismiss"
          aria-label={dismissLabel}
          disabled={dismissDisabled}
          className="absolute right-0.5 top-0.5 flex h-11 w-11 items-center justify-center rounded-md text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-50 md:h-7 md:w-7 md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus"
          onClick={() => onDismiss(id)}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </ControlButton>
      )}
    </div>
  )
})

function PendingSearchDialog({ onClose }: { onClose: () => void }) {
  const { searchRuntimeWork } = useWorkbenchPaneContext()
  return (
    <WorkbenchSearchDialog
      open
      onClose={onClose}
      onSearchRuntimeWork={searchRuntimeWork}
      onOpenRuntimeTask={address => {
        openWeworkScheme(weworkTaskScheme(address))
      }}
    />
  )
}

function PendingSearchAction() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <SidebarSearchButton testId="pending-search-button" onClick={() => setOpen(true)} />
      {open && <PendingSearchDialog onClose={() => setOpen(false)} />}
    </>
  )
}

export function RuntimeInteractionsPage({
  selectedId,
  active = true,
}: {
  selectedId?: string | null
  active?: boolean
}) {
  const interactions = useRuntimeInteractions()
  const projectIssues = interactions?.projectIssues
  const pendingQueue = usePendingWorkRows(interactions)
  const { t } = useTranslation('common')
  const { originId, returnToWork, focusedWindow } = usePendingReturn(active)
  const discussion = useQuestionDiscussion()
  const twoPanes = useIsDesktop()
  const unified = useUnifiedWorkspace() && !focusedWindow
  const headerTarget = usePortalTarget(unified ? WORKBENCH_MAIN_HEADER_PORTAL_ID : null, false)
  const owner = useId()
  const list = useRef<HTMLElement>(null)
  const detailFocus = useRef<HTMLElement>(null)
  const [contextRowId, setContextRowId] = useState<string | null>(null)
  const [page] = useState(() => createRuntimeInteractionsPageState(selectedId, twoPanes))
  const view = page.observe({
    owner,
    active,
    selectedId,
    twoPanes,
    interactions,
    queue: pendingQueue,
    originId,
    onComplete: returnToWork,
  })
  const {
    history,
    selected,
    showList,
    viewed,
    dismissing,
    dismissFailed,
    originalNavigation,
    focusListRequested,
    focusListVersion,
  } = useSyncExternalStore(view.subscribe, view.getSnapshot, view.getSnapshot)
  const { setSelected, setHistory, setShowList } = page
  const onOriginalUrlChange = useCallback(
    (id: string, url: string) => page.setOriginalNavigation(id, url),
    [page]
  )
  useFocusRequest(detailFocus, JSON.stringify([twoPanes, showList, selected, viewed]), {
    enabled: !twoPanes && !showList,
  })
  useFocusRequest(list, selected ?? undefined, {
    enabled: Boolean(active && originId && twoPanes && selected && !history),
    selector: '[data-testid="interaction-list-item"][aria-pressed="true"]',
  })
  useFocusRequest(list, focusListVersion, {
    enabled: !twoPanes && showList && focusListRequested,
    selector:
      'button[aria-pressed="true"], :scope:not(:has(button[aria-pressed="true"])) [data-testid="interactions-current"]',
  })
  const historyEntries = interactions?.history
  const loading = interactions?.loading || projectIssues?.loading
  const {
    rows,
    groups: rowGroups,
    byId,
  } = useMemo(
    () =>
      history
        ? groupWorkRows(
            (historyEntries ?? []).map(item => ({
              ...item,
              source: interactionSource(item),
              timestamp: item.answeredAt,
            }))
          )
        : pendingQueue,
    [history, historyEntries, pendingQueue]
  )
  const dismissRows = async (entries: PendingWorkRow[]) => {
    if (!interactions || !page.beginDismiss()) return
    const isCurrent = page.capture()
    try {
      for (const entry of entries) {
        if (!isCurrent()) return
        if (interactions.busy.has(entry.id)) continue
        const request = entry.request
        try {
          await interactions.dismiss(
            request ?? {
              id: entry.dismissalId ?? entry.id,
              source: entry.source,
              title: entry.title,
              question: entry.question,
              originalUrl: entry.originalUrl,
              answeredAt: Date.now(),
            }
          )
        } catch {
          if (isCurrent()) page.failDismiss()
        }
      }
    } finally {
      page.finishDismiss()
    }
  }
  const selectRow = useCallback(
    (id: string) => {
      setSelected(id)
      setContextRowId(null)
      setShowList(false)
    },
    [setSelected, setShowList]
  )
  const dismissRow = useStableEvent((id: string) => {
    const entry = byId.get(id)
    if (entry) void dismissRows([entry])
  })
  const dismissLabel = t('interactions.skip')
  const row = selected ? byId.get(selected) : rows[0]
  const pendingQuestion = row?.request
  const liveQuestion = pendingQuestion?.cached ? undefined : pendingQuestion
  const quickReply = liveQuestion && canReplyToInteraction(liveQuestion) ? liveQuestion : null
  const approval =
    (liveQuestion?.payload.interactionKind ?? liveQuestion?.payload.interaction_kind) === 'approval'
  const showProcessing = Boolean(
    !originId && pendingQuestion && !pendingQuestion.project && !approval
  )
  const showContext = Boolean(row && (contextRowId === row.id || !showProcessing))
  const portalHeader = active && unified && originId && !history && headerTarget
  const projectPreview = Boolean(row?.projectItem && showContext)
  const compareContext = showProcessing && showContext
  const rowUrl = row ? originalUrl(row) || null : null
  const navigatedUrl = originalNavigation?.id === row?.id ? originalNavigation?.url : undefined
  const openOriginal = useMemo(
    () =>
      rowUrl !== null && (
        <ControlButton
          variant="ghost"
          size="sm"
          type="button"
          data-testid="interaction-open-original"
          tooltip={portalHeader ? t('interactions.open_original') : undefined}
          className="shrink-0 gap-1 px-2 font-normal text-text-secondary"
          onClick={() => openWeworkScheme(navigatedUrl ?? rowUrl)}
        >
          <span className={portalHeader ? 'sr-only' : undefined}>
            {t('interactions.open_original')}
          </span>
          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
        </ControlButton>
      ),
    [rowUrl, navigatedUrl, t, portalHeader]
  )
  const timestamp = row?.timestamp
  const detailTime = useMemo(
    () =>
      timestamp === undefined ? null : (
        <InteractionTime timestamp={timestamp} testId="interaction-detail-time" />
      ),
    [timestamp]
  )
  const issueHeaderActions = useMemo(
    () =>
      !portalHeader &&
      projectPreview && (
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2">
          {detailTime}
          {openOriginal}
        </div>
      ),
    [portalHeader, projectPreview, detailTime, openOriginal]
  )
  if (!interactions) return null
  const { errors } = interactions
  const handledLabel = t('interactions.history')
  const dismissedLabel = t('interactions.dismissed')
  const emptyLabel = t(history ? 'interactions.history_empty' : 'interactions.empty')
  const listLoading = !history && loading
  const canDismissAll = !history && rows.length > 0
  const dismissDisabled = dismissing || interactions.busy.size > 0
  const refresh = (
    <ControlButton
      variant="ghost"
      size="icon"
      data-testid="interactions-refresh"
      disabled={loading}
      aria-label={t('notifications.refresh')}
      onClick={() => void interactions.refresh()}
      className="size-7 shrink-0 text-text-secondary"
    >
      <RefreshCw aria-hidden="true" className={cn('h-4 w-4', loading && 'animate-spin')} />
    </ControlButton>
  )
  const discuss = discussion && liveQuestion && canDiscussQuestion(liveQuestion.payload) && (
    <ControlButton
      variant="ghost"
      size="sm"
      type="button"
      data-testid="interaction-discuss"
      tooltip={portalHeader ? t('question_discussion.open') : undefined}
      disabled={interactions.busy.has(liveQuestion.id)}
      onClick={() => discussion.open(liveQuestion.task.address, liveQuestion.payload)}
      className="gap-1.5 px-2 font-normal text-text-secondary"
    >
      <MessageCircle aria-hidden="true" />
      <span className={portalHeader ? 'sr-only' : undefined}>{t('question_discussion.open')}</span>
    </ControlButton>
  )
  const filters = (
    <div
      className={cn(
        'flex items-center gap-1 border-b border-border [container-type:inline-size]',
        unified ? 'ml-2 min-w-0 flex-1' : 'mx-3 my-2 shrink-0'
      )}
    >
      <TabsRoot
        value={history ? 'history' : 'pending'}
        onValueChange={value => {
          if (!value) return
          setHistory(value === 'history')
          setContextRowId(null)
        }}
        render={<div className="contents" />}
      >
        <TabsList
          aria-label={t('interactions.title')}
          className="min-w-0 flex-1 gap-3 border-0 [@container(width<270px)]:gap-1"
        >
          {(
            [
              ['pending', Inbox, t('interactions.pending'), pendingQueue.rows.length],
              ['history', CircleCheck, handledLabel, interactions.history.length],
            ] as const
          ).map(([value, Icon, label, count]) => {
            const current = history === (value === 'history')
            return (
              <TabsTab
                key={value}
                value={value}
                data-testid={current ? 'interactions-current' : 'interactions-history'}
                className={cn(
                  '-mb-px flex min-w-0 shrink items-center gap-2 px-0 text-base',
                  unified && 'md:min-h-8'
                )}
              >
                <Icon
                  className="size-4 shrink-0 [@container(width<270px)]:hidden"
                  aria-hidden="true"
                />
                <span className="truncate">{label}</span>
                <span
                  className="text-xs font-normal tabular-nums text-text-secondary"
                  data-testid={current ? 'interactions-' + value + '-count' : undefined}
                >
                  {count}
                </span>
              </TabsTab>
            )
          })}
        </TabsList>
      </TabsRoot>
      {unified
        ? refresh
        : canDismissAll && (
            <ControlButton
              variant="ghost"
              type="button"
              data-testid="interactions-dismiss-all"
              disabled={dismissDisabled}
              size="sm"
              className="shrink-0 px-1 text-xs font-normal text-text-secondary"
              onClick={() => void dismissRows(rows)}
            >
              {t('interactions.dismiss_all')}
            </ControlButton>
          )}
    </div>
  )
  return (
    <main
      data-testid="runtime-interactions-page"
      className={cn(
        'flex h-full min-h-0 min-w-0 flex-col text-text-primary',
        twoPanes ? 'bg-transparent' : 'bg-background'
      )}
    >
      {active && unified && history && (
        <WorkbenchMainHeaderPortal>
          <h2 className="electron-titlebar-drag-region flex h-full min-w-0 flex-1 items-center px-3 text-base font-medium">
            {handledLabel}
          </h2>
        </WorkbenchMainHeaderPortal>
      )}
      {portalHeader && row && (
        <WorkbenchMainHeaderPortal>
          <div className="flex h-full min-w-0 flex-auto items-center gap-2 pl-3">
            <h2 className="electron-titlebar-drag-region flex h-full min-w-0 flex-1 items-center text-base font-medium">
              <span className="truncate" title={row.title || row.question}>
                {row.title || row.question}
              </span>
            </h2>
            <span className="hidden xl:block">{detailTime}</span>
            <div className="electron-titlebar-interactive-region flex shrink-0 items-center gap-1">
              {discuss}
              {openOriginal}
            </div>
          </div>
        </WorkbenchMainHeaderPortal>
      )}
      <DesktopWorkbenchSplitLayout
        wide={twoPanes}
        unified={unified}
        active={active}
        className={cn('flex min-h-0 min-w-0 flex-1', twoPanes && 'relative overflow-hidden')}
        sidebarTestId="interactions-sidebar-frame"
        resizeTestId="interactions-sidebar-resize-handle"
        expandTestId="interactions-expand-sidebar"
        frameTestId="interactions-workbench-frame"
      >
        <section
          ref={list}
          aria-label={t(history ? 'interactions.history' : 'interactions.pending')}
          className={cn(
            'interaction-queue relative flex min-h-0 min-w-0 w-full shrink-0 flex-col',
            twoPanes ? 'h-full' : 'bg-[rgb(var(--color-bg-subtle))]',
            !twoPanes && !showList && 'hidden'
          )}
        >
          {unified ? (
            <div className="shrink-0 px-1">
              <h1 className="sr-only">{t('interactions.title')}</h1>
              <DesktopViewNavigation
                view="pending"
                action={filters}
                searchAction={active && <PendingSearchAction />}
                menuActions={close =>
                  canDismissAll && (
                    <DesktopSidebarNavItem
                      icon={CircleMinus}
                      testId="interactions-dismiss-all"
                      label={t('interactions.dismiss_all')}
                      disabled={dismissDisabled}
                      onClick={() => {
                        close()
                        void dismissRows(rows)
                      }}
                    />
                  )
                }
              />
            </div>
          ) : (
            <header className="flex shrink-0 items-center justify-between gap-3 pb-2 pl-5 pr-3 pt-3">
              <h1 className="text-heading-sm font-medium">{t('interactions.title')}</h1>
              {refresh}
            </header>
          )}
          {!unified && filters}
          <div
            className={cn(
              'min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 pb-3 pt-2',
              unified && 'md:pt-1'
            )}
          >
            <InteractionDraftRecovery />
            {dismissFailed && (
              <p role="alert" className="px-3 py-2 text-sm text-status-error">
                {t('interactions.dismiss_failed')}
              </p>
            )}
            {rowGroups.map(({ source, entries }) => {
              if (!entries.length) return null
              return (
                <div
                  role="group"
                  className="mb-6 last:mb-0"
                  key={source}
                  data-testid={`interaction-source-group-${source}`}
                  aria-label={t(`interactions.sources.${source}`)}
                >
                  <h2 className="sidebar-section-heading gap-2">
                    {sourceIcons[source]}
                    {t(`interactions.sources.${source}`)}
                    <span data-testid={`interaction-source-count-${source}`}>{entries.length}</span>
                  </h2>
                  {entries.map(entry => (
                    <PendingWorkListRow
                      key={entry.id}
                      id={entry.id}
                      source={entry.source}
                      timestamp={entry.timestamp}
                      title={entry.title}
                      question={entry.question}
                      waitingSince={entry.waitingSince}
                      projectItem={entry.projectItem}
                      dismissed={entry.dismissed}
                      historyLabel={
                        history ? (entry.dismissed ? dismissedLabel : handledLabel) : null
                      }
                      selected={row?.id === entry.id}
                      dismissLabel={dismissLabel}
                      dismissDisabled={dismissing || interactions.busy.has(entry.id)}
                      onSelect={selectRow}
                      onDismiss={dismissRow}
                    />
                  ))}
                </div>
              )
            })}
            {!rows.length && (!twoPanes || !unified || listLoading || selected) && (
              <p
                data-testid={listLoading ? 'interactions-loading' : 'interactions-empty'}
                className="px-3 py-8 text-sm text-text-secondary"
              >
                {listLoading ? t('interactions.loading') : emptyLabel}
              </p>
            )}
            {Object.entries(errors)
              .filter(
                ([key]) =>
                  !pendingQueue.byId.has(key) &&
                  !interactions.history.some(item => item.id === key) &&
                  !interactions.replyDrafts.some(draft => draft.interaction.id === key)
              )
              .map(([key, error]) => (
                <p key={key} role="alert" className="px-3 py-2 text-sm text-status-error">
                  {error}
                </p>
              ))}
            {!history &&
              Object.entries(projectIssues?.errors ?? {})
                .filter(([, error]) => error)
                .map(([store, error]) => (
                  <CollapsibleRoot key={store} className="px-3 py-2 text-sm text-status-error">
                    <CollapsibleTrigger
                      data-testid={`project-work-error-${store}`}
                      className="min-h-11 cursor-pointer md:min-h-8"
                    >
                      {t(
                        store.endsWith('local')
                          ? 'issueParticipation.local_load_failed'
                          : 'issueParticipation.cloud_load_failed'
                      )}
                    </CollapsibleTrigger>
                    <CollapsiblePanel>
                      <p className="mt-2 break-words whitespace-pre-wrap">{error}</p>
                    </CollapsiblePanel>
                  </CollapsibleRoot>
                ))}
          </div>
          {unified && <WorkspaceSidebarAccount />}
        </section>
        <section
          aria-label={t('interactions.context')}
          className={cn(
            'flex min-h-0 min-w-0 flex-1 flex-col',
            compareContext && 'interaction-comparison',
            !twoPanes && showList && 'hidden'
          )}
        >
          {!twoPanes && (
            <ControlButton
              ref={
                projectPreview
                  ? element => {
                      detailFocus.current = element
                    }
                  : undefined
              }
              variant="unstyled"
              type="button"
              data-testid="interactions-back-to-list"
              className="mx-3 mt-2 flex min-h-11 items-center gap-2 self-start rounded-md px-2 text-sm text-text-secondary hover:bg-muted hover:text-text-primary"
              onClick={() => {
                page.returnToList()
              }}
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              {t('interactions.back_to_list')}
            </ControlButton>
          )}
          {row ? (
            <div
              className={cn(
                'flex min-h-0 flex-1',
                compareContext ? 'interaction-comparison-layout' : 'flex-col'
              )}
            >
              {history && (
                <header
                  key={row.id}
                  data-testid="interaction-history-summary"
                  className="shrink-0 border-b border-border px-5 py-4 md:px-6"
                >
                  <div className="mx-auto max-w-3xl">
                    <h2
                      ref={element => {
                        detailFocus.current = element
                      }}
                      tabIndex={0}
                      data-testid="interaction-question-heading"
                      className="max-h-[22vh] overflow-y-auto overscroll-contain whitespace-pre-wrap text-heading-md font-medium leading-relaxed outline-none [overflow-wrap:anywhere] keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus"
                    >
                      {row.question || row.title}
                    </h2>
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-text-secondary">
                      <HistoryStatus
                        dismissed={row.dismissed}
                        label={row.dismissed ? dismissedLabel : handledLabel}
                      />
                      <span className="shrink-0 tabular-nums">{detailTime}</span>
                      <span className="flex min-w-0 flex-1 basis-24 items-center gap-1.5 border-l border-border pl-3">
                        <span className="shrink-0">{sourceIcons[row.source]}</span>
                        <Tooltip label={row.title} onlyWhenTruncated="not-full">
                          <span className="truncate">
                            {row.title && row.title !== row.question
                              ? row.title
                              : t(`interactions.sources.${row.source}`)}
                          </span>
                        </Tooltip>
                      </span>
                      {openOriginal}
                    </div>
                  </div>
                </header>
              )}
              {!history && !projectPreview && !portalHeader && (
                <div
                  key={row.id}
                  className={cn(
                    showContext
                      ? 'shrink-0 border-border px-5 py-3'
                      : 'flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-5 py-6 md:px-10 md:pb-[clamp(32px,18vh,180px)]',
                    showContext && (compareContext ? 'interaction-comparison-summary' : 'border-b')
                  )}
                >
                  <div className={showContext ? 'contents' : 'mx-auto my-auto w-full max-w-2xl'}>
                    <header
                      className={cn('flex min-w-0 items-center gap-2', showContext && 'flex-wrap')}
                    >
                      {compareContext && (
                        <ControlButton
                          variant="ghost"
                          size="sm"
                          data-testid="interaction-show-pending"
                          onClick={() => setContextRowId(null)}
                          className="-ml-2 gap-1 px-2 text-text-secondary"
                        >
                          <ArrowLeft aria-hidden="true" />
                          {t('interactions.back_to_question')}
                        </ControlButton>
                      )}
                      {!showContext && (
                        <span className="flex shrink-0 items-center gap-1.5 text-sm text-text-secondary">
                          {sourceIcons[row.source]}
                          {t(`interactions.sources.${row.source}`)}
                          <span aria-hidden="true" className="mx-0.5 text-text-muted">
                            /
                          </span>
                        </span>
                      )}
                      <Tooltip label={row.title || row.question} onlyWhenTruncated="not-full">
                        <h2
                          ref={element => {
                            detailFocus.current = element
                          }}
                          tabIndex={0}
                          data-testid="interaction-question-heading"
                          className={cn(
                            'min-w-0 outline-none [overflow-wrap:anywhere] keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus',
                            showContext
                              ? 'line-clamp-2 flex-1 basis-48 text-heading-sm font-medium'
                              : 'truncate text-sm font-normal text-text-secondary'
                          )}
                        >
                          {row.title || row.question}
                        </h2>
                      </Tooltip>
                      <span className="shrink-0 tabular-nums">{detailTime}</span>
                      {showContext && (
                        <div className="flex flex-wrap items-center gap-1">
                          {discuss}
                          {openOriginal}
                        </div>
                      )}
                    </header>
                    {showProcessing && (
                      <p
                        data-testid="interaction-question"
                        role="heading"
                        aria-level={3}
                        className={cn(
                          'mt-4 whitespace-pre-wrap [overflow-wrap:anywhere]',
                          showContext
                            ? 'interaction-comparison-question text-base leading-relaxed'
                            : 'text-heading-md font-medium leading-relaxed md:text-heading-lg md:leading-normal'
                        )}
                      >
                        {row.question}
                      </p>
                    )}
                    {!showContext && (
                      <>
                        {quickReply && (
                          <div className="mt-6">
                            <RuntimeInteractionReply item={quickReply} detail />
                          </div>
                        )}
                        {pendingQuestion?.cached && (
                          <p className="mt-4 text-sm text-text-secondary">
                            {t('interactions.cached')}
                          </p>
                        )}
                        <div
                          className={cn(
                            'mt-6 flex flex-wrap items-center gap-1',
                            quickReply && 'border-t border-border/60 pt-3'
                          )}
                        >
                          <ControlButton
                            variant={quickReply ? 'ghost' : 'primary'}
                            size="sm"
                            data-testid="interaction-show-context"
                            className={
                              quickReply
                                ? '-ml-2 gap-1.5 px-2 font-normal text-text-secondary'
                                : undefined
                            }
                            onClick={() => setContextRowId(row.id)}
                          >
                            <ScrollText aria-hidden="true" />
                            {t('interactions.context')}
                          </ControlButton>
                          {discuss}
                          {openOriginal}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )}
              {showContext && (
                <div
                  className={cn(
                    'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                    projectPreview && 'notification-issue-preview'
                  )}
                  data-testid="interaction-entity-container"
                >
                  <WorkbenchErrorBoundary key={originalUrl(row)}>
                    <NotificationEntitySurface
                      interactionId={row.id}
                      sourceMessageIds={row.sourceMessageIds}
                      focusedRequest={liveQuestion?.payload ?? null}
                      onOriginalUrlChange={onOriginalUrlChange}
                      url={originalUrl(row)}
                      address={row.address}
                      active={active && showContext}
                      issueHeaderActions={issueHeaderActions}
                    />
                  </WorkbenchErrorBoundary>
                </div>
              )}
            </div>
          ) : (
            <div
              data-testid={
                twoPanes && unified && !listLoading && !selected ? 'interactions-empty' : undefined
              }
              className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-text-secondary"
            >
              {!selected &&
                !listLoading &&
                (history ? (
                  <CircleCheck
                    className="size-8 text-text-muted"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                ) : (
                  <Inbox className="size-8 text-text-muted" strokeWidth={1.5} aria-hidden="true" />
                ))}
              {selected
                ? t('interactions.expired')
                : listLoading
                  ? t('interactions.loading')
                  : emptyLabel}
            </div>
          )}
        </section>
      </DesktopWorkbenchSplitLayout>
    </main>
  )
}
