import { PendingSearchAction } from './PendingSearchAction'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'
import { DesktopWorkbenchSplitLayout } from '@/components/layout/DesktopWorkbenchSplitLayout'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import { useTranslation } from '@/hooks/useTranslation'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { cn } from '@/lib/utils'
import { useOpenSidebarPage } from '@/features/workspace-tabs/useOpenSidebarPage'
import { DesktopViewNavigation } from '@/components/layout/DesktopViewNavigation'
import { DesktopSidebarNavItem } from '@/components/layout/DesktopSidebarPrimitives'
import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import { PendingPreviewContent } from './PendingPreviewContent'
import { usePendingReturn } from './usePendingQueue'
import {
  pendingDismissal,
  orderWorkRows,
  useHandledWork,
  usePendingWorkRows,
  type PendingWorkRow,
} from './pendingWorkRows'
import { TabsList, TabsRoot, TabsTab } from '@wegent/collaboration/controls/Tabs'
import { ListPagination } from '@wegent/collaboration/controls/ListPagination'
import { useDOMEvent, useFocusRequest, useScrollRequest } from '@wegent/collaboration/dom-events'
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
} from 'lucide-react'
import {
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from 'react'
import { InteractionDraftRecovery } from './InteractionDraftRecovery'
import { INTERACTION_HISTORY_LIMIT } from './interactionStorage'
import {
  InteractionActions,
  InteractionPrompt,
  InteractionQuestion,
  PendingMessage,
} from './InteractionContent'
import { InteractionTime } from './InteractionTime'
import { PendingAnswer } from './PendingAnswer'
import { InteractionActionSummary, InteractionContextButton } from './InteractionActionSummary'
import { HistoryStatus, PendingWorkErrors, PendingWorkListRow } from './PendingWorkListRow'
import { InteractionPopover } from './InteractionPopover'
import { useDesktopSidebarCollapsed } from '@/components/layout/useDesktopSidebarCollapsed'
import { ReplyDestinationContext } from './NotificationEntityContext'
import { NotificationEntitySurface } from './NotificationEntitySurface'
import { canDiscussQuestion, useQuestionDiscussion } from './questionDiscussion'
import { interactionReplyTarget, interactionSource } from './runtimeInteractions'
import { pendingDetailOrigin, useRuntimeInteractions } from './RuntimeInteractionsContext'
import { WORKSPACE_NAVIGATION_EVENT, type WorkspaceNavigationDetail } from '@/lib/navigation'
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

function ReplyDestinationButton() {
  const { t } = useTranslation('common')
  const destination = useContext(ReplyDestinationContext)
  if (!destination) return null
  const { showPrivateReply, toggle } = destination
  return (
    <ControlButton
      type="button"
      variant="ghost"
      size="sm"
      data-testid={showPrivateReply ? 'interaction-show-discussion' : 'interaction-show-pending'}
      className="shrink-0 gap-1.5 px-2 font-normal text-text-secondary"
      onClick={toggle}
    >
      {showPrivateReply ? <MessageCircle aria-hidden="true" /> : <ArrowLeft aria-hidden="true" />}
      {t(showPrivateReply ? 'interactions.join_discussion' : 'interactions.back_to_question')}
    </ControlButton>
  )
}

function InteractionSource({ row, heading }: { row: PendingWorkRow; heading?: boolean }) {
  const { t } = useTranslation('common')
  const Title = heading ? 'h2' : 'span'
  const title = heading
    ? row.title || row.question
    : row.title && row.title !== row.question
      ? row.title
      : t(`interactions.sources.${row.source}`)
  return (
    <>
      <span className="shrink-0 text-text-secondary">{sourceIcons[row.source]}</span>
      <Tooltip label={title} onlyWhenTruncated="not-full">
        <Title
          className={cn('min-w-0', heading ? 'line-clamp-2 [overflow-wrap:anywhere]' : 'truncate')}
          data-testid={heading ? 'interaction-question-heading' : undefined}
        >
          {title}
        </Title>
      </Tooltip>
    </>
  )
}

export function RuntimeInteractionsPage({
  selectedId,
  previousTabId,
  active = true,
}: {
  previousTabId?: string
  selectedId?: string | null
  active?: boolean
}) {
  const interactions = useRuntimeInteractions()
  const projectIssues = interactions?.projectIssues
  const pendingQueue = usePendingWorkRows(interactions)
  const { archived, unsent, entries: handled } = useHandledWork(interactions, pendingQueue.byId)
  const { t } = useTranslation('common')
  const { originId, detail, openDetail, onComplete, returnName, returnToWork, focusedWindow } =
    usePendingReturn(active, previousTabId)
  const discussion = useQuestionDiscussion()
  const twoPanes = useIsDesktop()
  const unified = useUnifiedWorkspace() && !focusedWindow
  const owner = useId()
  const list = useRef<HTMLElement>(null)
  const selectedButton = useRef<HTMLButtonElement>(null)
  const detailFocus = useRef<HTMLElement>(null)
  const { sidebarCollapsed, setSidebarCollapsed } = useDesktopSidebarCollapsed()
  const anchorId = useId()
  const edgeId = useId()
  const [discussionId, setDiscussionId] = useState<string | null>(null)
  const [contextOverride, setContextOverride] = useState<{ id: string; visible: boolean } | null>(
    null
  )
  const [page] = useState(() => createRuntimeInteractionsPageState(selectedId, twoPanes))
  const view = page.observe({
    owner,
    active,
    selectedId,
    twoPanes,
    interactions,
    queue: pendingQueue,
    hasHandledWork: handled.length > 0,
    originId,
    onComplete,
  })
  const {
    history,
    selected,
    closedId,
    showList: listRequested,
    viewed,
    dismissing,
    dismissFailed,
    originalNavigation,
    focusListRequested,
    focusListVersion,
  } = useSyncExternalStore(view.subscribe, view.getSnapshot, view.getSnapshot)
  const { setSelected, setHistory, setShowList } = page
  const [requestedPage, setRequestedPage] = useState(0)
  const pages = Math.ceil(handled.length / INTERACTION_HISTORY_LIMIT)
  const historyPage = Math.max(0, Math.min(requestedPage, pages - 1))
  const start = historyPage * INTERACTION_HISTORY_LIMIT
  const loading = interactions?.loading || projectIssues?.loading
  const { rows, byId } = useMemo(
    () =>
      history
        ? orderWorkRows(
            handled.slice(start, start + INTERACTION_HISTORY_LIMIT).map(item => ({
              ...item,
              source: interactionSource(item),
              timestamp: item.answeredAt,
            }))
          )
        : pendingQueue,
    [history, handled, start, pendingQueue]
  )
  const row = selected ? (byId.get(selected) ?? (history ? rows[0] : undefined)) : rows[0]
  const showList = listRequested || (unified && !row)
  // Keep a single detail mounted across resizes. Only its anchor and available space change.
  const detailVisible = twoPanes || !showList
  const overlay = unified && !detail && detailVisible
  const anchorToRow = twoPanes && !sidebarCollapsed
  const queuePreview = overlay && originId && onComplete && !history
  const retainWorkspace = overlay && active && Boolean(previousTabId)
  const onOriginalUrlChange = useCallback(
    (id: string, url: string) => page.setOriginalNavigation(id, url),
    [page]
  )
  useFocusRequest(detailFocus, JSON.stringify([twoPanes, showList, selected, viewed]), {
    enabled: !overlay && !twoPanes && !showList,
  })
  useFocusRequest(selectedButton, (overlay ? closedId : selected) ?? undefined, {
    enabled: Boolean(
      active && anchorToRow && (overlay ? closedId : originId && selected && !history)
    ),
  })
  useFocusRequest(list, focusListVersion, {
    enabled: !twoPanes && showList && focusListRequested,
    selector:
      'button[aria-pressed="true"], :scope:not(:has(button[aria-pressed="true"])) [data-testid="interactions-current"]',
  })
  const dismissRows = async (entries: PendingWorkRow[]) => {
    if (!interactions || !page.beginDismiss()) return
    const isCurrent = page.capture()
    try {
      for (const entry of entries) {
        if (!isCurrent()) return
        if (interactions.busy.has(entry.id) || interactions.projectSubmissions?.has(entry.id))
          continue
        try {
          await interactions.dismiss(pendingDismissal(entry))
        } catch {
          if (isCurrent()) page.failDismiss()
        }
      }
    } finally {
      page.finishDismiss()
    }
  }
  const openPage = useOpenSidebarPage()
  const showRow = (id: string) => {
    setSelected(id)
    setContextOverride(null)
    setDiscussionId(null)
    setShowList(false)
  }
  // The list can change selection without changing the original deep link.
  useDOMEvent<CustomEvent<WorkspaceNavigationDetail>>(
    'window',
    WORKSPACE_NAVIGATION_EVENT,
    event => {
      const route = event.detail.contentRoute
      if (pendingDetailOrigin(route) !== originId) return
      const id = new URL(route, window.location.origin).searchParams.get('interaction')
      if (!id) return
      event.preventDefault()
      if (history) setHistory(false)
      showRow(id)
    },
    { enabled: active && detail }
  )
  const selectRow = useStableEvent((id: string, event: MouseEvent) => {
    if (
      openPage(event, () => {
        const entry = byId.get(id)
        if (!entry) return
        const url = originalUrl(entry)
        if (!url) return
        const title = entry.projectAction ? entry.question : entry.title
        return { title, open: target => openWeworkScheme(url, { target, title }) }
      }) ||
      event.type === 'contextmenu'
    )
      return
    showRow(id)
  })
  const dismissRow = useStableEvent((id: string) => {
    const entry = byId.get(id)
    if (entry) void dismissRows([entry])
  })
  const dismissLabel = t('interactions.move_to_handled')
  const draft = history && row ? unsent.get(row.id) : undefined
  const pendingQuestion = row?.request
  const liveQuestion = pendingQuestion?.cached ? undefined : pendingQuestion
  const replyTarget = pendingQuestion ? interactionReplyTarget(pendingQuestion) : null
  const quickReply = replyTarget ? liveQuestion : null
  const approval =
    (liveQuestion?.payload.interactionKind ?? liveQuestion?.payload.interaction_kind) === 'approval'
  const actionItem =
    (row?.source === 'stand_in' || pendingQuestion?.project) && !(detail && row?.conversation)
      ? pendingQuestion
      : undefined
  // The owning conversation and public discussion must never share a composer.
  const rowId = row?.id
  useScrollRequest(selectedButton, null, rowId, {
    enabled: Boolean(active && (overlay || detail) && anchorToRow && rowId && closedId !== rowId),
    container: 'nearest',
  })
  const privateReply = replyTarget === 'owner'
  const showPrivateReply = privateReply && discussionId !== rowId
  const replyDestination = useMemo(
    () =>
      privateReply && rowId
        ? {
            showPrivateReply,
            toggle: () => setDiscussionId(showPrivateReply ? rowId : null),
          }
        : null,
    [privateReply, rowId, showPrivateReply]
  )
  const previewCard = Boolean(
    queuePreview && (row?.projectAction || (pendingQuestion && !approval))
  )
  const showProcessing = !originId && !!pendingQuestion && !actionItem && !approval
  const expandable = privateReply || history
  const defaultContext = history ? !row?.issueClosure : !expandable && !showProcessing
  const showContext = Boolean(
    row &&
    !(actionItem && replyTarget === 'task') &&
    !previewCard &&
    (detail || (contextOverride?.id === row.id ? contextOverride.visible : defaultContext))
  )
  const closePreview = useStableEvent(() => {
    if (!rowId) return
    if (!twoPanes) return page.returnToList()
    page.closePreview(rowId)
    if (sidebarCollapsed) setSidebarCollapsed(false)
  })
  const projectPreview = Boolean(row?.projectAction && showContext)
  const compareContext = showProcessing && showContext
  const compact = overlay && !showContext
  const taskHeading = !previewCard && !history && !actionItem && !projectPreview
  const iconActions = overlay && !history && !actionItem && showContext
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
          tooltip={iconActions ? t('interactions.open_original') : undefined}
          className="shrink-0 gap-1 px-2 font-normal text-text-secondary"
          onClick={() => openWeworkScheme(navigatedUrl ?? rowUrl)}
        >
          <span className={iconActions ? 'sr-only' : undefined}>
            {t('interactions.open_original')}
          </span>
          <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
        </ControlButton>
      ),
    [rowUrl, navigatedUrl, t, iconActions]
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
      privateReply ? (
        <ReplyDestinationButton />
      ) : (
        !overlay &&
        projectPreview && (
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2">
            {detailTime}
            {openOriginal}
          </div>
        )
      ),
    [privateReply, overlay, projectPreview, detailTime, openOriginal]
  )
  if (!interactions) return null
  const { errors } = interactions
  const handledLabel = t('interactions.history')
  const dismissedLabel = t('interactions.dismissed')
  const historyStatus = (entry: PendingWorkRow) =>
    entry.dismissed
      ? dismissedLabel
      : entry.issueClosure
        ? t('interactions.auto_cleared')
        : handledLabel
  const listLoading = !history && loading
  const emptyLabel = t(
    listLoading
      ? 'interactions.loading'
      : selected
        ? 'interactions.expired'
        : history
          ? 'interactions.history_empty'
          : 'interactions.empty'
  )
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
      tooltip={iconActions ? t('question_discussion.open') : undefined}
      disabled={interactions.busy.has(liveQuestion.id)}
      onClick={() => discussion.open(liveQuestion.task.address, liveQuestion.payload)}
      className="gap-1.5 px-2 font-normal text-text-secondary"
    >
      <MessageCircle aria-hidden="true" />
      <span className={iconActions ? 'sr-only' : undefined}>{t('question_discussion.open')}</span>
    </ControlButton>
  )
  const contextButton = !detail && row && (expandable || (showProcessing && !showContext)) && (
    <InteractionContextButton
      showContext={showContext}
      privateReply={privateReply}
      primary={showProcessing && !quickReply}
      onToggle={() =>
        overlay && originId && onComplete && !history && !showContext
          ? openDetail(row.id)
          : setContextOverride({ id: row.id, visible: !showContext })
      }
    />
  )
  const actionSummary = !previewCard &&
    row &&
    actionItem &&
    (!privateReply || showPrivateReply) && (
      <InteractionActionSummary
        key={actionItem.id}
        item={actionItem}
        target={replyTarget}
        contextButton={contextButton}
        presentation={compact ? 'popover' : privateReply && !showContext ? 'standalone' : 'inline'}
        discuss={discuss}
        approval={approval}
        originalUrl={originalUrl(row)}
        headingRef={element => {
          detailFocus.current = element
        }}
        disabled={dismissing || interactions.busy.has(actionItem.id)}
        onDismiss={dismissRow}
      />
    )
  const backToQuestion = compareContext && (
    <ControlButton
      variant="ghost"
      size="sm"
      data-testid="interaction-show-pending"
      onClick={() => setContextOverride(null)}
      className="-ml-2 gap-1 px-2 text-text-secondary"
    >
      <ArrowLeft aria-hidden="true" />
      {t('interactions.back_to_question')}
    </ControlButton>
  )
  const detailHeading = row && (
    <>
      {backToQuestion}
      <div className="flex min-w-0 flex-1 basis-24 items-center gap-2">
        <InteractionSource row={row} heading={taskHeading} />
      </div>
      {!history && !actionItem && (
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {detailTime}
          {showContext && discuss}
          {showContext && openOriginal}
        </div>
      )}
    </>
  )
  const returnLabel = returnName
    ? t('interactions.return_to', { name: returnName })
    : t('interactions.return_previous')
  const filters = (
    <div
      className={cn(
        'flex items-center gap-1 [container-type:inline-size]',
        unified ? 'ml-2 min-w-0 flex-1' : 'mx-3 my-2 shrink-0'
      )}
    >
      <TabsRoot
        value={history ? 'history' : 'pending'}
        onValueChange={value => {
          if (!value) return
          setRequestedPage(0)
          setHistory(value === 'history')
          setContextOverride(null)
          setDiscussionId(null)
        }}
        render={<div className="contents" />}
      >
        <TabsList
          aria-label={t('interactions.title')}
          appearance="surface"
          className="min-w-0 flex-1 rounded-lg bg-sidebar-hover p-0.5"
        >
          {(
            [
              ['pending', t('interactions.pending'), pendingQueue.rows.length],
              ['history', handledLabel, handled.length],
            ] as const
          ).map(([value, label, count]) => {
            const current = history === (value === 'history')
            return (
              <TabsTab
                key={value}
                value={value}
                data-testid={current ? 'interactions-current' : 'interactions-history'}
                appearance="surface"
                className="flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg px-1 text-sm aria-selected:bg-popover aria-selected:shadow-sm md:min-h-7"
              >
                <span className="truncate">{label}</span>
                <span
                  className="text-xs font-normal tabular-nums text-text-secondary [@container(width<246px)]:hidden"
                  data-testid={current ? 'interactions-' + value + '-count' : undefined}
                >
                  {count}
                </span>
              </TabsTab>
            )
          })}
        </TabsList>
      </TabsRoot>
      {canDismissAll && (
        <ControlButton
          variant="ghost"
          type="button"
          data-testid={unified ? 'pending-dismiss-all' : 'interactions-dismiss-all'}
          tooltip={t('interactions.dismiss_all_hint')}
          disabled={dismissDisabled}
          size="sm"
          className="shrink-0 px-1 text-xs font-normal text-text-secondary"
          onClick={() => void dismissRows(rows)}
        >
          {t('interactions.dismiss_all')}
        </ControlButton>
      )}
      {unified && refresh}
    </div>
  )
  return (
    <main
      data-testid="runtime-interactions-page"
      className={cn(
        'flex h-full min-h-0 min-w-0 flex-col text-text-primary',
        twoPanes || retainWorkspace ? 'bg-transparent' : 'bg-background'
      )}
    >
      <DesktopWorkbenchSplitLayout
        overlay={retainWorkspace}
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
            retainWorkspace && 'bg-[rgb(var(--color-bg-surface))]',
            !twoPanes && !showList && 'hidden'
          )}
        >
          {unified ? (
            <div className="shrink-0 px-1">
              <h1 className="sr-only">{t('interactions.title')}</h1>
              <DesktopViewNavigation
                view="pending"
                titleAction={
                  onComplete && (
                    <ControlButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid="interactions-return-previous"
                      aria-label={returnLabel}
                      tooltip={returnLabel}
                      className="-ml-2 min-h-11 shrink-0 gap-1 px-2 font-semibold md:min-h-8"
                      onClick={returnToWork}
                    >
                      <ArrowLeft aria-hidden="true" />
                      {t('workbench.tool_back')}
                    </ControlButton>
                  )
                }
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
            key={history ? historyPage : 'pending'}
            className={cn(
              'min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 pb-3 pt-2',
              unified && 'md:pt-1'
            )}
          >
            {dismissFailed && (
              <p role="alert" className="px-3 py-2 text-sm text-status-error">
                {t('interactions.dismiss_failed')}
              </p>
            )}
            {rows.map(entry => (
              <PendingWorkListRow
                key={entry.id}
                ref={row?.id === entry.id ? selectedButton : undefined}
                id={entry.id}
                source={entry.source}
                number={entry.project?.item.sequence_number}
                timestamp={entry.timestamp}
                title={entry.title}
                question={entry.question}
                waitingSince={entry.waitingSince}
                projectAction={entry.projectAction}
                followUp={entry.followUp}
                dismissed={entry.dismissed}
                historyLabel={history ? historyStatus(entry) : null}
                draftLabel={history && unsent.has(entry.id) ? t('interactions.draft') : undefined}
                selected={row?.id === entry.id}
                anchorId={overlay && row?.id === entry.id ? anchorId : undefined}
                expanded={overlay && row?.id === entry.id ? closedId !== row.id : undefined}
                dismissLabel={dismissLabel}
                submissions={interactions.projectSubmissions}
                dismissDisabled={dismissing || interactions.busy.has(entry.id)}
                onSelect={selectRow}
                onDismiss={dismissRow}
              />
            ))}
            {(!rows.length || (unified && !row)) && (
              <p
                data-testid={listLoading ? 'interactions-loading' : 'interactions-empty'}
                className="px-3 py-8 text-sm text-text-secondary"
              >
                {emptyLabel}
              </p>
            )}
            <PendingWorkErrors
              errors={errors}
              projectErrors={history ? undefined : projectIssues?.errors}
              hasRow={key => pendingQueue.byId.has(key) || archived.has(key) || unsent.has(key)}
            />
          </div>
          {history && pages > 1 && (
            <div className="shrink-0 px-3 pb-3">
              <ListPagination
                page={historyPage}
                pages={pages}
                testId="interaction-history-pages"
                navigation={{
                  previous: t('workbench.portable_history_previous_page'),
                  next: t('workbench.portable_history_next_page'),
                }}
                openPage={index => {
                  setHistory(true)
                  setRequestedPage(index)
                }}
              />
            </div>
          )}
        </section>
        <section
          data-interaction-overlay={retainWorkspace || undefined}
          aria-label={t('interactions.context')}
          className={cn(
            'relative flex min-h-0 min-w-0 flex-1 flex-col',
            !overlay && compareContext && 'interaction-comparison',
            !twoPanes && showList && 'hidden'
          )}
        >
          {!twoPanes && (!unified || detail) && (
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
          {overlay && !anchorToRow && (
            <span id={edgeId} aria-hidden="true" className="absolute inset-y-0 left-0 w-px" />
          )}
          {retainWorkspace && (
            <ControlButton
              variant="unstyled"
              showTooltip={false}
              type="button"
              data-testid="interaction-return-to-workspace"
              aria-label={returnLabel}
              className={cn(
                'absolute inset-0 cursor-default',
                row && closedId !== rowId && 'bg-background/35 backdrop-blur-[1px]'
              )}
              onClick={returnToWork}
            />
          )}
          {row ? (
            <InteractionPopover
              key={row.id}
              enabled={overlay}
              expanded={showContext}
              narrow={!twoPanes}
              anchorId={anchorToRow ? anchorId : edgeId}
              heading={previewCard ? null : detailHeading}
              label={row.question || row.title}
              closed={dismissing || closedId === row.id || (overlay && !active)}
              onClose={closePreview}
            >
              <div
                className={cn(
                  'flex min-h-0 flex-1',
                  (privateReply || actionItem?.project || history) && 'interaction-issue-layout',
                  compareContext ? 'interaction-comparison-layout' : 'flex-col'
                )}
              >
                {previewCard && (
                  <div
                    onPointerDownCapture={page.pinSelection}
                    onKeyDownCapture={page.pinSelection}
                    className="min-h-0 overflow-y-auto overscroll-contain p-4 pb-2"
                  >
                    <PendingPreviewContent
                      inQueue
                      label={t(`interactions.sources.${row.source}`)}
                      request={pendingQuestion}
                      actions={discuss}
                      title={row.title}
                      question={row.question}
                      project={row.projectAction ? row : undefined}
                      disabled={dismissing || interactions.busy.has(row.id)}
                      onDismiss={() => dismissRow(row.id)}
                      onNext={
                        rows.length > 1
                          ? () => {
                              const next = pendingQueue.successor.get(row.id)
                              if (next) setSelected(next)
                            }
                          : undefined
                      }
                      onOpen={() => openDetail(row.id)}
                    />
                  </div>
                )}
                {history && (
                  <header
                    key={row.id}
                    data-testid="interaction-history-summary"
                    className={cn(
                      'min-h-0 overflow-y-auto overscroll-contain',
                      compact ? 'px-4 pb-2 pt-3' : 'interaction-issue-actions',
                      showContext && 'max-h-[50%] shrink-0 border-b border-border py-4',
                      !showContext && !overlay && 'interaction-focus-panel flex-1'
                    )}
                  >
                    <div
                      className={cn(
                        'desktop-issue-column w-full',
                        showContext && 'mx-auto',
                        !showContext &&
                          !overlay &&
                          'rounded-2xl border border-border bg-background p-4 shadow-sm'
                      )}
                    >
                      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-text-secondary">
                        <HistoryStatus
                          dismissed={row.dismissed}
                          label={
                            row.issueClosure && !row.dismissed
                              ? t(`interactions.issue_${row.issueClosure.status}`)
                              : historyStatus(row)
                          }
                        />
                        <span className="shrink-0 tabular-nums">{detailTime}</span>
                        {!overlay && (
                          <span className="flex min-w-0 flex-1 basis-24 items-center gap-1.5 border-l border-border pl-3">
                            <InteractionSource row={row} />
                          </span>
                        )}
                      </div>
                      <div className="mb-1 mt-4 text-xs text-text-secondary">
                        {t('interactions.original_question')}
                      </div>
                      <PendingMessage content={row.question || row.title} />
                      {draft && <InteractionDraftRecovery id={row.id} text={draft} />}
                      <div className="mt-3">
                        <InteractionActions context={contextButton} original={openOriginal} />
                      </div>
                    </div>
                  </header>
                )}
                {taskHeading && (!overlay || showProcessing) && (
                  <div
                    key={row.id}
                    className={cn(
                      compact
                        ? 'min-h-0 overflow-y-auto overscroll-contain px-4 pb-2 pt-3'
                        : showContext
                          ? 'shrink-0 border-border px-5 py-3'
                          : 'flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-5 py-6 md:px-10 md:pb-[clamp(32px,18vh,180px)]',
                      showContext &&
                        (compareContext ? 'interaction-comparison-summary' : 'border-b'),
                      overlay && compareContext && 'interaction-comparison-question'
                    )}
                  >
                    <div
                      className={
                        showContext
                          ? 'contents'
                          : 'mx-auto my-auto flex w-full max-w-2xl flex-col gap-3'
                      }
                    >
                      {!overlay && (
                        <header
                          ref={element => {
                            detailFocus.current = element
                          }}
                          tabIndex={0}
                          className="flex min-w-0 flex-wrap items-center gap-2 outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus"
                        >
                          {detailHeading}
                        </header>
                      )}
                      {!showContext && quickReply && (
                        <InteractionPrompt item={quickReply} target={replyTarget} />
                      )}
                      {showProcessing && (
                        <InteractionQuestion
                          testId="interaction-question"
                          className={showContext ? 'interaction-comparison-question' : undefined}
                        >
                          {row.question}
                        </InteractionQuestion>
                      )}
                      {!showContext && (
                        <>
                          {quickReply && <PendingAnswer key={quickReply.id} item={quickReply} />}
                          {pendingQuestion?.cached && (
                            <p className="text-sm text-text-secondary">
                              {t('interactions.cached')}
                            </p>
                          )}
                          <InteractionActions
                            discuss={discuss}
                            original={openOriginal}
                            context={contextButton}
                          />
                        </>
                      )}
                    </div>
                  </div>
                )}
                {!privateReply && actionSummary}
                {showContext && detailVisible && (
                  <div
                    className={cn(
                      'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                      projectPreview && 'notification-issue-preview'
                    )}
                    data-testid="interaction-entity-container"
                  >
                    <WorkbenchErrorBoundary key={originalUrl(row)}>
                      <ReplyDestinationContext.Provider value={replyDestination}>
                        <NotificationEntitySurface
                          interactionId={row.id}
                          sourceMessageIds={row.sourceMessageIds}
                          focusedRequest={liveQuestion?.payload ?? null}
                          onOriginalUrlChange={onOriginalUrlChange}
                          url={originalUrl(row)}
                          address={row.address}
                          active={active && showContext}
                          issueHeaderActions={issueHeaderActions}
                          projectAction={row.projectAction}
                          followUp={row.followUp}
                        />
                      </ReplyDestinationContext.Provider>
                    </WorkbenchErrorBoundary>
                  </div>
                )}
                {privateReply && actionSummary}
              </div>
            </InteractionPopover>
          ) : (
            !unified && (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-text-secondary">
                {!selected &&
                  !listLoading &&
                  (history ? (
                    <CircleCheck className="size-8 text-text-muted" aria-hidden="true" />
                  ) : (
                    <Inbox className="size-8 text-text-muted" aria-hidden="true" />
                  ))}
                {emptyLabel}
              </div>
            )
          )}
        </section>
      </DesktopWorkbenchSplitLayout>
    </main>
  )
}
