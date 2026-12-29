import { usePortalTarget } from '@/components/topnav/workspaceTabPortalOwnership'
import { WorkbenchErrorBoundary } from '@/components/common/WorkbenchErrorBoundary'
import { DesktopWorkbenchSplitLayout } from '@/components/layout/DesktopWorkbenchSplitLayout'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import { useTranslation } from '@/hooks/useTranslation'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { cn } from '@/lib/utils'
import { DesktopViewNavigation } from '@/components/layout/DesktopViewNavigation'
import { DesktopSidebarNavItem } from '@/components/layout/DesktopSidebarPrimitives'
import {
  WorkbenchMainHeaderPortal,
  WORKBENCH_MAIN_HEADER_PORTAL_ID,
} from '@/components/topnav/TitlebarActionsPortal'
import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import { usePendingReturn } from './usePendingQueue'
import {
  groupWorkRows,
  useHandledWork,
  usePendingWorkRows,
  type PendingWorkRow,
} from './pendingWorkRows'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { ListPagination } from '@wegent/collaboration/controls/ListPagination'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  ArrowLeft,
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
import {
  memo,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { InteractionDraftRecovery } from './InteractionDraftRecovery'
import { INTERACTION_HISTORY_LIMIT } from './interactionStorage'
import { InteractionTime } from './InteractionTime'
import { RuntimeInteractionReply } from './RuntimeInteractionReply'
import { InteractionActionSummary, InteractionContextButton } from './InteractionActionSummary'
import { IssueWaitingTime } from './IssueWaitingTime'
import { ReplyDestinationContext } from './NotificationEntityContext'
import { NotificationEntitySurface } from './NotificationEntitySurface'
import { canDiscussQuestion, useQuestionDiscussion } from './questionDiscussion'
import { interactionReplyTarget, interactionSource } from './runtimeInteractions'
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
  draftLabel,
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
  draftLabel?: string
  selected: boolean
  dismissLabel: string
  dismissDisabled: boolean
  onSelect: (id: string) => void
  onDismiss: (id: string) => void
}) {
  const history = historyLabel !== null
  const questionFirst = projectItem || history || source === 'stand_in'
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
          'mb-0.5 flex min-h-12 w-full items-start rounded-lg px-3 py-1.5 text-left font-normal text-text-primary keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-inset',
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
                className={cn(
                  'min-w-0 text-base leading-5',
                  source === 'stand_in' && !history
                    ? 'line-clamp-2 [overflow-wrap:anywhere]'
                    : 'truncate'
                )}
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
              {draftLabel && (
                <span
                  data-testid="interaction-draft-label"
                  className="shrink-0 font-medium text-text-primary"
                >
                  <span aria-hidden="true" className="mr-1.5 text-text-secondary">
                    ·
                  </span>
                  {draftLabel}
                </span>
              )}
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
          className="absolute right-1 top-0.5 flex h-11 w-11 items-center justify-center rounded-md text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-50 md:h-7 md:w-7 md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus"
          onClick={() => onDismiss(id)}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </ControlButton>
      )}
    </div>
  )
})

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
  const { originId, returnName, returnToWork, focusedWindow } = usePendingReturn(active)
  const discussion = useQuestionDiscussion()
  const desktop = useIsDesktop()
  const unified = useUnifiedWorkspace() && !focusedWindow
  const twoPanes = unified || desktop
  const headerTarget = usePortalTarget(unified ? WORKBENCH_MAIN_HEADER_PORTAL_ID : null, false)
  const owner = useId()
  const list = useRef<HTMLElement>(null)
  const detailFocus = useRef<HTMLElement>(null)
  const [discussionId, setDiscussionId] = useState<string | null>(null)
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
  const { archived, unsent, entries: handled } = useHandledWork(interactions, pendingQueue.byId)
  const [requestedPage, setRequestedPage] = useState(0)
  const pages = Math.ceil(handled.length / INTERACTION_HISTORY_LIMIT)
  const historyPage = Math.max(0, Math.min(requestedPage, pages - 1))
  const start = historyPage * INTERACTION_HISTORY_LIMIT
  const loading = interactions?.loading || projectIssues?.loading
  const {
    rows,
    groups: rowGroups,
    byId,
  } = useMemo(
    () =>
      history
        ? groupWorkRows(
            handled.slice(start, start + INTERACTION_HISTORY_LIMIT).map(item => ({
              ...item,
              source: interactionSource(item),
              timestamp: item.answeredAt,
            }))
          )
        : pendingQueue,
    [history, handled, start, pendingQueue]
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
      setDiscussionId(null)
      setShowList(false)
    },
    [setSelected, setShowList]
  )
  const dismissRow = useStableEvent((id: string) => {
    const entry = byId.get(id)
    if (entry) void dismissRows([entry])
  })
  const dismissLabel = t('interactions.skip')
  const row = selected ? (byId.get(selected) ?? (history ? rows[0] : undefined)) : rows[0]
  const draft = history && row ? unsent.get(row.id) : undefined
  const pendingQuestion = row?.request
  const liveQuestion = pendingQuestion?.cached ? undefined : pendingQuestion
  const replyTarget = pendingQuestion ? interactionReplyTarget(pendingQuestion) : null
  const quickReply = replyTarget ? liveQuestion : null
  const approval =
    (liveQuestion?.payload.interactionKind ?? liveQuestion?.payload.interaction_kind) === 'approval'
  const actionItem =
    row?.source === 'stand_in' || pendingQuestion?.project ? pendingQuestion : undefined
  // The owning conversation and public discussion must never share a composer.
  const rowId = row?.id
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
  const showProcessing = Boolean(
    !originId && pendingQuestion && !actionItem && !pendingQuestion.project && !approval
  )
  const expandable = privateReply || (history && row?.source === 'stand_in')
  const showContext = Boolean(
    row &&
    !(actionItem && replyTarget === 'task') &&
    (contextRowId === row.id || (!expandable && !showProcessing))
  )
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
      privateReply ? (
        <ReplyDestinationButton />
      ) : (
        !portalHeader &&
        projectPreview && (
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2">
            {detailTime}
            {openOriginal}
          </div>
        )
      ),
    [privateReply, portalHeader, projectPreview, detailTime, openOriginal]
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
  const emptyLabel = t(history ? 'interactions.history_empty' : 'interactions.empty')
  const listLoading = !history && loading
  const refresh = (
    <ControlButton
      variant="ghost"
      size="icon"
      data-testid="interactions-refresh"
      disabled={loading}
      aria-label={t('notifications.refresh')}
      onClick={() => void interactions.refresh()}
      className="shrink-0 text-text-secondary"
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
  const contextButton = row && expandable && (
    <InteractionContextButton
      showContext={showContext}
      privateReply={privateReply}
      onToggle={() => setContextRowId(showContext ? null : row.id)}
    />
  )
  const actionSummary = row && actionItem && (!privateReply || showPrivateReply) && (
    <InteractionActionSummary
      key={actionItem.id}
      item={actionItem}
      target={replyTarget}
      contextButton={contextButton}
      standalone={privateReply && !showContext}
      discuss={!portalHeader && discuss}
      approval={approval}
      originalUrl={originalUrl(row)}
      headingRef={element => {
        detailFocus.current = element
      }}
      disabled={dismissing || interactions.busy.has(actionItem.id)}
      onDismiss={dismissRow}
    />
  )
  return (
    <main
      data-testid="runtime-interactions-page"
      className={cn(
        'flex h-full min-h-0 min-w-0 flex-col text-text-primary',
        twoPanes ? 'bg-transparent' : 'bg-background'
      )}
    >
      {portalHeader && row && (
        <WorkbenchMainHeaderPortal>
          <div className="flex h-full min-w-0 flex-auto items-center gap-2 pl-3">
            <h2 className="electron-titlebar-drag-region flex h-full min-w-0 flex-1 items-center text-base font-medium">
              <span className="truncate" title={row.title || row.question}>
                {row.title || row.question}
              </span>
            </h2>
            {!actionItem && <span className="hidden xl:block">{detailTime}</span>}
            <div className="electron-titlebar-interactive-region flex shrink-0 items-center gap-1">
              {discuss}
              {!actionItem && openOriginal}
            </div>
          </div>
        </WorkbenchMainHeaderPortal>
      )}
      {dismissFailed && (
        <p role="alert" className="shrink-0 px-3 py-2 text-sm text-status-error">
          {t('interactions.dismiss_failed')}
        </p>
      )}
      <DesktopWorkbenchSplitLayout
        wide={twoPanes}
        showCollapsedControls={!unified}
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
            <>
              <header className="absolute right-2 top-0 z-10 flex h-8 items-center">
                <h1 className="sr-only">{t('interactions.title')}</h1>
                {refresh}
              </header>
              <DesktopViewNavigation
                view="pending"
                action={
                  returnName && (
                    <div className="min-w-0 flex-1 pr-10">
                      <DesktopSidebarNavItem
                        icon={ArrowLeft}
                        testId="interactions-return"
                        label={t('interactions.return_to', { name: returnName })}
                        onClick={returnToWork}
                      />
                    </div>
                  )
                }
              />
            </>
          ) : (
            <header className="flex shrink-0 items-center justify-between gap-3 pb-2 pl-5 pr-3 pt-3">
              <h1 className="text-heading-sm font-medium">{t('interactions.title')}</h1>
              {refresh}
            </header>
          )}
          <div className="flex shrink-0 items-center gap-2 px-3 pb-2 [container-type:inline-size]">
            <SegmentedControl
              label={t('interactions.title')}
              className="min-w-0 flex-1 md:w-auto"
              value={history ? 'history' : 'pending'}
              options={[
                {
                  value: 'pending',
                  label: (
                    <>
                      {t('interactions.pending')}
                      <span
                        className="ml-1.5 text-xs tabular-nums text-text-secondary"
                        data-testid={!history ? 'interactions-pending-count' : undefined}
                      >
                        {pendingQueue.rows.length}
                      </span>
                    </>
                  ),
                  testId: history ? 'interactions-history' : 'interactions-current',
                },
                {
                  value: 'history',
                  label: (
                    <>
                      {handledLabel}
                      <span
                        className="ml-1.5 text-xs tabular-nums text-text-secondary"
                        data-testid={history ? 'interactions-history-count' : undefined}
                      >
                        {handled.length}
                      </span>
                    </>
                  ),
                  testId: history ? 'interactions-current' : 'interactions-history',
                },
              ]}
              onChange={value => {
                setRequestedPage(0)
                setHistory(value === 'history')
                setContextRowId(null)
                setDiscussionId(null)
              }}
            />
            <ControlButton
              variant="ghost"
              type="button"
              data-testid="interactions-dismiss-all"
              disabled={history || dismissing || !rows.length || interactions.busy.size > 0}
              size="sm"
              className={cn(
                'shrink-0 px-1 text-xs font-normal text-text-secondary [@container_(max-width:239px)]:px-0',
                (history || !rows.length) && 'invisible'
              )}
              onClick={() => void dismissRows(rows)}
            >
              {t('interactions.dismiss_all')}
            </ControlButton>
          </div>
          <div
            key={history ? historyPage : 'pending'}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3"
          >
            {rowGroups.map(({ source, entries }) => {
              if (!entries.length) return null
              return (
                <div
                  role="group"
                  key={source}
                  data-testid={`interaction-source-group-${source}`}
                  aria-label={t(`interactions.sources.${source}`)}
                >
                  <h2 className="flex items-center gap-1.5 px-3 pb-1 pt-3 text-xs font-normal text-text-secondary">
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
                      historyLabel={history ? historyStatus(entry) : null}
                      draftLabel={
                        history && unsent.has(entry.id) ? t('interactions.draft') : undefined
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
            {!rows.length && (!unified || listLoading || selected) && (
              <p
                data-testid={listLoading ? 'interactions-loading' : 'interactions-empty'}
                className="px-3 py-8 text-sm text-text-secondary"
              >
                {listLoading ? t('interactions.loading') : emptyLabel}
              </p>
            )}
            {Object.entries(errors)
              .filter(
                ([key]) => !pendingQueue.byId.has(key) && !archived.has(key) && !unsent.has(key)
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
                (privateReply || actionItem?.project || history) && 'interaction-issue-layout',
                compareContext ? 'interaction-comparison-layout' : 'flex-col'
              )}
            >
              {history && (
                <header
                  key={row.id}
                  data-testid="interaction-history-summary"
                  className={cn(
                    'interaction-issue-actions min-h-0 overflow-y-auto',
                    showContext
                      ? 'max-h-[50%] shrink-0 border-b border-border py-4'
                      : 'interaction-focus-panel flex-1'
                  )}
                >
                  <div
                    className={cn(
                      'desktop-issue-column w-full',
                      showContext
                        ? 'mx-auto'
                        : 'rounded-2xl border border-border bg-background p-4 shadow-sm'
                    )}
                  >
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
                        label={
                          row.issueClosure && !row.dismissed
                            ? t(`interactions.issue_${row.issueClosure.status}`)
                            : historyStatus(row)
                        }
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
                      {contextButton}
                      {openOriginal}
                    </div>
                    {draft && <InteractionDraftRecovery id={row.id} text={draft} />}
                  </div>
                </header>
              )}
              {!history && !actionItem && !projectPreview && !portalHeader && (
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
              {!privateReply && actionSummary}
              {showContext && (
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
                      />
                    </ReplyDestinationContext.Provider>
                  </WorkbenchErrorBoundary>
                </div>
              )}
              {privateReply && actionSummary}
            </div>
          ) : (
            <div
              data-testid={unified && !listLoading && !selected ? 'interactions-empty' : undefined}
              className="flex flex-1 items-center justify-center text-sm text-text-secondary"
            >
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
