import { IssueAgentConversation } from './IssueAgentConversation'
import type { IssueRunHost } from './IssueBindingFields'
import type { InitialIssueAssignee } from './types'
import { Button as ControlButton } from '../markdown/Button'
import type { SharedWorkspaceApi, SharedWorkspaceAttachmentsApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationProject } from '../types'
import { IndependentIssueProjectPicker } from './IndependentIssueProjectPicker'
import { useEscapeKey, useFocusRequest } from '../dom-events'
import {
  useCallback,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from 'react'
import { createIndependentIssueDialogState } from './independentIssueDialogState'
import { createPortal } from 'react-dom'
import { ChevronLeft, X } from 'lucide-react'
import { usePersonalIssueTranslation } from './personalIssueMessages'
import { DialogSurface, useDialogOpener } from '../controls/DialogSurface'
import { ConfirmDialog } from './ConfirmDialog'
import type {
  IndependentIssue,
  IssueCreationInput,
  IssueResourceParticipant,
  PersonalIssuesApi,
  TaskIssueShareDraft,
} from './personalIssuesApi'
import type { CollaborationLocale } from '../i18n'
import type { IssueCreationStash } from './independentIssueDraft'
import { issueDelegationMessages } from './issueDelegationMessages'
import { IndependentIssueEditor, type IssueShareFiles } from './IndependentIssueEditor'
import { groupIssueTimelineThreads, IssueActivityThread } from '../issue-detail/IssueActivityThread'
import { IssueChatMessage } from '../issue-detail/IssueChatMessage'
import {
  collapsedIssueActivity,
  issueActivityTimeline,
} from '../issue-detail/issueActivityTimeline'
import { IssueWebCommentComposer } from '../issue-detail/IssueWebCommentComposer'
import {
  toSharedIssueDetailTaskBinding,
  type SharedIssueDetailTaskBinding,
} from '../issue-detail/createSharedIssueDetailPort'
import type { TodoEditorProps } from '../issue-detail/issueEditorSupport'
import type { SharedIssueDetailExtensions } from '../SharedIssueDetailEditor'
import { useCollaborationPortalTheme } from '../theme'
import { SharedIssueDetailEditor } from '../SharedIssueDetailEditor'
import { scrollActivityToLatest } from '../issue-detail/issueActivityScrollController'
import { IssueActivityFeed } from '../issue-detail/IssueActivityFeed'
import { IssueActivityTimelineRows } from '../issue-detail/IssueActivityTimelineRows'
import { IssueConversationDrawers } from '../issue-detail/IssueConversationDrawers'
import { createIndependentIssueDetailPort } from './independentIssueDetailPort'
import { Tooltip } from '../controls/Tooltip'

const newIssueFocus = {
  fallbackSelector: '[data-testid="collaboration-primary-create-issue"]',
}

// A single explicit draft per signed-in API session. Never persist attachments or invitees to disk.
const savedDrafts = new WeakMap<PersonalIssuesApi, IssueCreationStash & { userId: number }>()

const action =
  'min-h-11 rounded-md border border-border px-3 text-sm hover:bg-muted disabled:opacity-50 md:min-h-8'

interface IssueObserver {
  onIssueViewed(): void
  onCommentPersisted(): void
}

export type IndependentIssueDialogProps = {
  runHost?: IssueRunHost
  bindings?: IssueCreationInput['bindings']
  clearBindings?(): void
  collaborationApi?: SharedWorkspaceApi
  attachments?: SharedWorkspaceAttachmentsApi
  issueObserver?(viewer: number, creator: number): IssueObserver | undefined
  commentSendKey?: 'enter' | 'cmd_enter'
  /** Separates unsent comments between hosts that can reach several servers or tabs. */
  commentDraftScope?: string
  api: PersonalIssuesApi<CollaborationProject>
  userId: number
  issueId: string | null
  shareDraft?: TaskIssueShareDraft
  initialAssignee?: InitialIssueAssignee
  initialProjectId?: string
  locale?: CollaborationLocale
  delegation?: boolean
  leaveRef?: Ref<(proceed: () => void) => void>
  onClose(): void
  onSaved(issue: IndependentIssue | null): void
  onOpenChildTask?: TodoEditorProps['onOpenChildTask']
  onOpenProjectIssue?(projectId: string, issueId: string, restricted?: boolean): void
  onMovedToProject?(projectId: string, issueId: string): void
  presentation?: 'dialog' | 'embedded'
  expanded?: boolean
  onExpandedChange?(expanded: boolean): void
  onConversationOpenChange?(open: boolean): void
  renderDescriptionEditor?: SharedIssueDetailExtensions['renderDescriptionEditor']
  translateIssueDetail?(
    key: string,
    fallback?: string,
    options?: Record<string, string | number>
  ): string
  ShareFiles?: IssueShareFiles
  renderExecutionSettings?(
    projectId: string,
    busy: boolean,
    assignee?: IssueResourceParticipant,
    fixedRouting?: boolean,
    bindingIssueId?: string
  ): ReactNode
  taskActions?: {
    list?: SharedWorkspaceApi['taskBindings']['list']
    link(issue: IndependentIssue, refresh: () => void): TodoEditorProps['linkedTaskAction']
    renderConversation(
      issue: IndependentIssue,
      task: SharedIssueDetailTaskBinding | null,
      close: () => void,
      refresh: () => void
    ): ReactNode
  }
  renderSourceAction?(issueId: string, onOpen: () => void): ReactNode
  saveAttachment(blob: Blob, filename: string): Promise<unknown>
}

export function IndependentIssueDialog(props: IndependentIssueDialogProps) {
  const state = useMemo(
    () => createIndependentIssueDialogState(props.api, props.userId, props.issueId),
    [props.api, props.userId, props.issueId]
  )
  return <IndependentIssueDialogContent key={state.key} {...props} state={state} />
}

function IndependentIssueDialogContent({
  state,
  runHost,
  bindings,
  clearBindings,
  api,
  collaborationApi,
  attachments,
  issueObserver,
  commentSendKey,
  commentDraftScope,
  userId,
  issueId,
  shareDraft,
  initialAssignee,
  initialProjectId,
  locale = 'en',
  delegation,
  leaveRef,
  onClose,
  onSaved,
  onOpenChildTask,
  onOpenProjectIssue,
  onMovedToProject,
  presentation = 'dialog',
  expanded = false,
  onExpandedChange,
  onConversationOpenChange,
  ShareFiles,
  renderExecutionSettings,
  renderDescriptionEditor,
  translateIssueDetail,
  taskActions,
  renderSourceAction,
  saveAttachment,
}: IndependentIssueDialogProps & {
  state: ReturnType<typeof createIndependentIssueDialogState>
}) {
  const t = usePersonalIssueTranslation()
  const portalTheme = useCollaborationPortalTheme()
  const subscribe = useCallback(
    (listener: () => void) =>
      state.subscribe(listener, {
        onClose,
        onSaved,
        onOpenProjectIssue,
        onMovedToProject,
      }),
    [state, onClose, onSaved, onOpenProjectIssue, onMovedToProject]
  )
  const {
    issue,
    comments,
    loading,
    error,
    errorKind,
    commentError,
    editing,
    busy,
    associationPending,
  } = useSyncExternalStore(subscribe, state.getSnapshot, state.getSnapshot)
  const observer = issue ? issueObserver?.(userId, issue.creator_id) : undefined
  const conflicted = errorKind === 'conflict'
  const saveUnconfirmed = errorKind === 'unconfirmed'
  const [associating, setAssociating] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [formDirty, setDirty] = useState(Boolean(shareDraft?.selectedExcerpt))
  const dirty = formDirty || Boolean(bindings?.size)
  const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null)
  const [discarding, setDiscarding] = useState<'close' | 'edit' | 'reload' | 'replace' | null>(null)
  const [saved] = useState(() => savedDrafts.get(api))
  const [resumed, setResumed] = useState(false)
  const stored = saved?.userId === userId && !resumed ? saved : undefined
  const savingDraft = useRef<IssueCreationStash | null>(null)
  const messages = issueDelegationMessages[locale]
  const saveDraft = (stash: IssueCreationStash) => {
    savedDrafts.set(api, { ...stash, userId })
    onClose()
  }
  const refreshSavedIssue = state.refreshSavedIssue
  const reloadLatest = () => {
    clearBindings?.()
    state.reloadLatest()
    setDirty(false)
  }
  const canClose = () => {
    if (busy) return false
    if (!editing || !dirty) return true
    setDiscarding('close')
    return false
  }
  const finishClose = () => {
    refreshSavedIssue()
    onClose()
  }
  const requestClose = () => {
    if (canClose()) finishClose()
  }
  const ref = useRef<HTMLDivElement>(null)
  const activityList = useRef<HTMLDivElement>(null)
  // Closing with a comment commits a second timeline row after the comment has rendered.
  const followLocalActivity = (list: HTMLDivElement | null) => {
    if (!list) return
    requestAnimationFrame(() => {
      if (activityList.current === list) scrollActivityToLatest(list)
    })
  }
  const getOpener = useDialogOpener()
  const discardClosesEditor = useRef(false)
  const attachmentRequestId = useRef<string | undefined>(undefined)
  const restoreCreateFocus = !issueId && !shareDraft
  const getCreateOpener = () =>
    getOpener() ?? document.querySelector<HTMLElement>(newIssueFocus.fallbackSelector)
  const overlayDrawer =
    presentation === 'dialog' && Boolean(issueId || (issue && !associationPending))
  const modal = presentation === 'dialog' && !overlayDrawer
  const delegating = Boolean(
    !issueId &&
    !issue &&
    !shareDraft &&
    editing &&
    (delegation || initialAssignee || initialProjectId)
  )
  const inlineCreation = presentation === 'embedded' && !issueId
  const afterClose = useRef<(() => void) | null>(null)
  useImperativeHandle(leaveRef, () => proceed => {
    if (busy || discarding) return
    if (canClose()) {
      finishClose()
      proceed()
    } else afterClose.current = proceed
  })
  useEscapeKey(requestClose, inlineCreation && !discarding, ref)
  useFocusRequest(ref, state, {
    enabled: inlineCreation && delegating,
    selector: '[data-testid="independent-issue-title"]',
    restoreFocus: true,
  })
  const createSize = delegating
    ? 'max-w-[min(680px,92vw)] rounded-[20px] max-h-[calc(100dvh-2rem)]'
    : 'max-h-[calc(100dvh-2rem)] max-w-[800px] rounded-[20px]'
  const [taskRevision, setTaskRevision] = useState(0)
  const [expandedActivity, setExpandedActivity] = useState(false)
  const [conversation, setConversation] = useState<{
    task: SharedIssueDetailTaskBinding | null
  }>()
  const refreshTaskBindings = () => setTaskRevision(value => value + 1)
  const openTaskConversation = (task: SharedIssueDetailTaskBinding | null) => {
    setConversation({ task })
    onConversationOpenChange?.(true)
  }
  const closeConversation = () => {
    setConversation(undefined)
    onConversationOpenChange?.(false)
  }
  const listTaskBindings = collaborationApi?.taskBindings.list ?? taskActions?.list
  const attachmentApi = attachments ?? collaborationApi?.attachments
  const canManageParticipants = issue?.creator_id === userId
  const detailPort = useMemo(
    () =>
      createIndependentIssueDetailPort(
        state,
        api,
        saveAttachment,
        listTaskBindings
          ? async id => (await listTaskBindings(id)).map(toSharedIssueDetailTaskBinding)
          : undefined,
        attachmentApi,
        canManageParticipants
      ),
    [state, api, saveAttachment, listTaskBindings, attachmentApi, canManageParticipants]
  )
  const reading = Boolean(issue?.detail && !loading && !editing)
  const cancelEditing = () => {
    if (busy) return
    if (dirty) setDiscarding(issue ? 'edit' : 'close')
    else if (issue) {
      refreshSavedIssue()
      state.cancelEdit()
    } else onClose()
  }
  const translateDetail = (
    key: string,
    fallback?: string,
    options?: Record<string, string | number>
  ) => {
    if (translateIssueDetail && (key.startsWith('todo.') || key.startsWith('activity.'))) {
      return translateIssueDetail(key, fallback, options)
    }
    const translated = t(key, options)
    return translated === key ? (fallback ?? key) : translated
  }
  const name = (id: number | null) =>
    id == null
      ? t('independentIssues.unassigned')
      : id === userId
        ? t('personalHome.me')
        : (issue?.people[id] ?? `#${id}`)
  const people = issue?.people
  const memberNames = useMemo(
    () => ({
      get: (id: string) => (people && Object.hasOwn(people, id) ? people[id] : undefined),
    }),
    [people]
  )
  const panelActions = (
    <div className="flex shrink-0 gap-1">
      <ControlButton
        variant="unstyled"
        type="button"
        disabled={busy}
        data-testid="independent-issue-close"
        aria-label={t('independentIssues.close')}
        onClick={requestClose}
        className="flex min-h-11 min-w-11 items-center justify-center rounded-md hover:bg-muted md:min-h-8 md:min-w-8"
      >
        <X className="h-4 w-4" />
      </ControlButton>
    </div>
  )
  const activity = useMemo(
    () =>
      issue
        ? issueActivityTimeline({
            cards: groupIssueTimelineThreads(comments),
            enabled: true,
            createdAt: issue.created_at,
            statusHistory: issue.metadata.status_history ?? [],
            assignmentHistory: issue.detail?.assignment_history ?? [],
          })
        : [],
    [issue, comments]
  )
  const visibleActivity = useMemo(
    () => collapsedIssueActivity(activity, expandedActivity),
    [activity, expandedActivity]
  )
  const content = (
    <>
      <div
        {...(modal ? portalTheme : undefined)}
        hidden={Boolean(discarding)}
        inert={Boolean(discarding)}
        className={
          discarding
            ? 'hidden'
            : modal
              ? `${portalTheme.className} fixed inset-0 z-modal flex items-center justify-center bg-black/35 p-4`
              : 'relative flex h-full min-h-0 min-w-0 w-full'
        }
      >
        <DialogSurface
          onClose={requestClose}
          active={modal}
          suspended={Boolean(discarding || deleting)}
          initialFocus={
            reading
              ? '[data-testid="independent-issue-close"]'
              : editing && !issue && !delegating
                ? '[data-testid="independent-issue-search-people"]'
                : '[data-testid="independent-issue-title"]'
          }
          finalFocus={restoreCreateFocus ? getCreateOpener : undefined}
          render={
            <div
              ref={ref}
              role={modal ? 'dialog' : 'region'}
              aria-modal={modal ? true : undefined}
              aria-label={reading ? issue?.title : undefined}
              aria-labelledby={reading ? undefined : 'independent-issue-dialog-title'}
              inert={deleting}
              data-testid="independent-issue-dialog"
              className={`independent-issue-dialog flex w-full flex-col overflow-hidden border border-border bg-popover text-text-primary shadow-lg ${modal ? createSize : 'h-full max-w-none rounded-none border-0 shadow-none'} ${modal && !issueId && !issue && !delegating ? 'min-h-[min(480px,calc(100dvh-2rem))]' : ''}`}
            />
          }
        >
          {inlineCreation && initialAssignee && (
            <header className="flex shrink-0 items-center border-b border-border px-4 py-3">
              <ControlButton
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                data-testid="independent-issue-close"
                onClick={requestClose}
              >
                <ChevronLeft aria-hidden="true" />
                {messages.backToAgents}
              </ControlButton>
            </header>
          )}
          {!reading && !delegating && (
            <header className="flex shrink-0 items-center justify-between gap-4 border-b border-border px-5 py-3">
              <div className="min-w-0 flex-1">
                {editing && !issue && !loading ? (
                  <div ref={setTitleSlot} className="w-full">
                    <h2 id="independent-issue-dialog-title" className="sr-only">
                      {t('independentIssues.create')}
                    </h2>
                  </div>
                ) : (
                  <Tooltip label={issue?.title ?? ''} onlyWhenTruncated="not-full">
                    <h2
                      id="independent-issue-dialog-title"
                      className="break-words text-heading-sm font-medium md:truncate"
                    >
                      {issue?.title ?? t('independentIssues.create')}
                    </h2>
                  </Tooltip>
                )}
                {(issueId || (shareDraft && issue)) && (
                  <p className="mt-1 text-sm text-text-secondary">
                    {t('independentIssues.noProject')}
                  </p>
                )}
              </div>
              {panelActions}
            </header>
          )}
          <div
            className={
              editing || reading
                ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                : 'min-h-0 overflow-auto p-5'
            }
          >
            {error || errorKind !== 'default' ? (
              <div
                role="alert"
                className={`mb-4 flex shrink-0 flex-wrap items-center gap-3 text-sm text-destructive ${editing || reading ? 'mx-5 mt-4' : ''}`}
              >
                {associationPending && (
                  <p data-testid="independent-issue-association-pending" className="w-full">
                    {t('issue_creation.association_pending')}
                  </p>
                )}
                <span>
                  {conflicted
                    ? t('issue_creation.conflict_hint')
                    : errorKind === 'saved-detail'
                      ? t('issue_creation.saved_detail_unavailable')
                      : saveUnconfirmed
                        ? t('issue_creation.save_unconfirmed')
                        : errorKind === 'missing-project'
                          ? t('issue_creation.project_unavailable')
                          : error}
                </span>
                {!editing ? (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="independent-issue-retry"
                    onClick={() => state.retry()}
                    className={action}
                  >
                    {t('independentIssues.retry')}
                  </ControlButton>
                ) : conflicted && issue ? (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="independent-issue-reload"
                    onClick={() => (dirty ? setDiscarding('reload') : reloadLatest())}
                    className={action}
                  >
                    {t('issue_creation.reload_latest')}
                  </ControlButton>
                ) : null}
              </div>
            ) : null}
            {loading ? (
              <p role="status">{t('independentIssues.loading')}</p>
            ) : editing ? (
              <IndependentIssueEditor
                key={resumed ? 'resumed' : 'current'}
                api={api}
                ShareFiles={ShareFiles}
                delegation={delegating}
                embedded={inlineCreation}
                initialAssignee={initialAssignee}
                initialProjectId={initialProjectId}
                locale={locale}
                closeButton={inlineCreation && initialAssignee ? null : panelActions}
                resumedDraft={delegating && resumed ? saved : undefined}
                draftAction={
                  delegating && stored && !dirty ? (
                    <ControlButton
                      variant="ghost"
                      type="button"
                      size="sm"
                      disabled={busy}
                      data-testid="independent-issue-resume-draft"
                      className="mb-2 max-w-full text-text-secondary"
                      onClick={() => {
                        savedDrafts.delete(api)
                        setResumed(true)
                      }}
                    >
                      {messages.resumeDraft}
                      <span className="truncate">{stored.model.getSnapshot().draft.title}</span>
                    </ControlButton>
                  ) : undefined
                }
                onStash={
                  delegating && !saveUnconfirmed
                    ? stash => {
                        if (stored) {
                          savingDraft.current = stash
                          setDiscarding('replace')
                        } else saveDraft(stash)
                      }
                    : undefined
                }
                renderExecutionSettings={renderExecutionSettings}
                collaborationApi={collaborationApi}
                allowProjectSelection={!issueId && !(shareDraft && issue)}
                issue={issue}
                shareDraft={issue ? undefined : shareDraft}
                userId={userId}
                busy={busy}
                titleSlot={titleSlot}
                onDirtyChange={setDirty}
                onProjectChange={state.projectChanged}
                onCancel={cancelEditing}
                onSave={(input, shareFiles, fileIds) => {
                  if (!issue && !shareDraft && shareFiles.length && !attachmentRequestId.current) {
                    attachmentRequestId.current = crypto.randomUUID()
                  }
                  const requestId = shareDraft?.requestId ?? attachmentRequestId.current
                  return state.save(
                    bindings ? { ...input, bindings } : input,
                    !issue && requestId
                      ? async (body, projectId, projectStatus) =>
                          api.createShared(
                            requestId,
                            shareDraft?.source,
                            body,
                            [
                              ...shareFiles,
                              ...(await Promise.all(
                                (shareDraft?.conversationFiles ?? [])
                                  .filter(file => fileIds.includes(file.id))
                                  .map(file =>
                                    file.load().catch(() => {
                                      throw new Error(
                                        t('taskIssueShare.fileUnavailable', {
                                          name: file.name,
                                        })
                                      )
                                    })
                                  )
                              ).catch(error => {
                                shareDraft?.onAttachmentReadFailure?.()
                                throw error
                              })),
                            ],
                            projectId,
                            projectStatus
                          )
                      : undefined
                  )
                }}
              />
            ) : issue?.detail ? (
              <SharedIssueDetailEditor
                key={issue.id}
                mode="edit"
                item={issue.detail}
                allItems={issue.detail.related_issues ?? []}
                port={detailPort}
                editable
                taskRefreshKey={`${issue.version}:${taskRevision}`}
                canAssign
                currentUserId={userId}
                presentation="workspace-panel"
                workspacePanelFill
                readFirst
                showChildren={false}
                createTaskLabel={
                  issue.metadata.resource_participants?.some(resource => resource.team_id != null)
                    ? t('independentIssues.agentRunAction')
                    : undefined
                }
                linkedTaskAction={taskActions?.link(issue, refreshTaskBindings)}
                onCreateTask={taskActions ? () => openTaskConversation(null) : undefined}
                onOpenTaskConversation={taskActions ? openTaskConversation : undefined}
                onOpenChildTask={onOpenChildTask}
                translate={translateDetail}
                onUpdated={() => {}}
                onClose={requestClose}
                showFullscreenControl={false}
                closeTestId="independent-issue-close"
                closeDisabled={busy}
                panelExpansion={
                  onExpandedChange
                    ? {
                        expanded,
                        onChange: onExpandedChange,
                        testId: 'independent-issue-expand',
                      }
                    : undefined
                }
                headerActions={
                  issue.creator_id === userId && issue.metadata.share
                    ? renderSourceAction?.(issue.id, requestClose)
                    : undefined
                }
                issueActionsTestId="independent-issue-actions"
                issueActions={[
                  {
                    id: 'independent-issue-edit',
                    label: t('independentIssues.edit'),
                    onSelect: () => {
                      setDirty(false)
                      state.beginEdit()
                    },
                    disabled: busy,
                  },
                  {
                    id: 'independent-issue-archive',
                    label: t(
                      issue.metadata.archived
                        ? 'independentIssues.restore'
                        : 'independentIssues.archive'
                    ),
                    onSelect: () => void state.toggleArchive(),
                    disabled: busy,
                  },
                  ...(issue.creator_id === userId && onOpenProjectIssue
                    ? [
                        {
                          id: 'independent-issue-associate',
                          label: t('independentIssues.attachProject'),
                          onSelect: () => setAssociating(true),
                          disabled: busy,
                        },
                      ]
                    : []),
                  ...(issue.creator_id === userId
                    ? [
                        {
                          id: 'independent-issue-delete',
                          label: t('independentIssues.delete'),
                          onSelect: () => {
                            state.clearActionError()
                            setDeleting(true)
                          },
                          destructive: true,
                          disabled: busy,
                        },
                      ]
                    : []),
                ]}
                detailActions={
                  <>
                    {runHost && (
                      <IssueAgentConversation
                        key={issue.id}
                        issue={issue}
                        api={api}
                        locale={locale}
                        host={runHost}
                        initial={initialAssignee}
                      />
                    )}
                    {associating && onOpenProjectIssue ? (
                      <IndependentIssueProjectPicker
                        api={api}
                        issue={issue}
                        busy={busy}
                        onCancel={() => setAssociating(false)}
                        onConfirm={(projectId, status) => void state.associate(projectId, status)}
                      />
                    ) : null}
                  </>
                }
                extensions={{
                  onIssueViewed: observer?.onIssueViewed,
                  renderDescriptionEditor,
                  renderActivity: ({ commentActions, commentAssignment, members, agents }) => (
                    <IssueActivityFeed
                      testId="independent-issue-activity"
                      listRef={activityList}
                      listTestId="independent-issue-activity-list"
                      translate={translateDetail}
                      count={activity.length}
                      loading={false}
                      emptyDescription={translateDetail('activity.task_activity_empty_without_ai')}
                      tools={
                        commentError ? (
                          <p role="alert" className="mb-3 text-sm text-destructive">
                            {commentError}
                            <ControlButton
                              variant="unstyled"
                              type="button"
                              data-testid="independent-issue-comments-retry"
                              className={action}
                              onClick={() => state.retry()}
                            >
                              {t('independentIssues.retry')}
                            </ControlButton>
                          </p>
                        ) : null
                      }
                      composer={
                        <IssueWebCommentComposer
                          issueId={issue.id}
                          draftScope={JSON.stringify([commentDraftScope, userId, issue.id])}
                          issueActions={
                            commentActions && {
                              ...commentActions,
                              async toggle(closed) {
                                const list = activityList.current
                                await commentActions.toggle(closed)
                                if (closed) followLocalActivity(list)
                              },
                            }
                          }
                          assignment={commentAssignment}
                          attachmentApi={attachmentApi}
                          canComment={!busy}
                          canAttach={Boolean(attachmentApi)}
                          loading={false}
                          members={members}
                          agents={agents}
                          translate={translateDetail}
                          sendKey={commentSendKey}
                          send={async (message, mentions) => {
                            const list = activityList.current
                            const users = (mentions ?? [])
                              .filter(mention => mention.type === 'user')
                              .map(mention => Number(mention.id))
                            let persisted = false
                            const sent = await state.sendComment(message, users, () => {
                              persisted = true
                              observer?.onCommentPersisted()
                            })
                            // Leaving or a failed refresh must not offer a saved comment for resending.
                            if (!sent && !persisted) {
                              throw new Error(
                                state.getSnapshot().error || translateDetail('todo.send_failed')
                              )
                            }
                            refreshTaskBindings()
                            followLocalActivity(list)
                          }}
                          onSent={() => {}}
                          onError={() => {}}
                          testIds={{
                            form: 'task-comment-form',
                            input: 'independent-issue-comment',
                            send: 'independent-issue-comment-send',
                            settings: 'task-comment-settings-toggle',
                            file: 'task-comment-file-input',
                            attach: 'task-comment-attach',
                          }}
                        />
                      }
                    >
                      <IssueActivityTimelineRows
                        rows={visibleActivity}
                        creator={issue.people[issue.creator_id] ?? name(issue.creator_id)}
                        memberName={id => (id === null ? null : (issue.people[id] ?? name(id)))}
                        translate={translateDetail}
                        expandLabel={count => t('personalHome.expandActivity', { count })}
                        onExpand={() => setExpandedActivity(true)}
                        renderComment={thread => (
                          <IssueActivityThread
                            thread={thread}
                            variant="timeline"
                            renderMessage={message => (
                              <IssueChatMessage
                                key={message.messageId}
                                message={message}
                                viewerUserId={userId}
                                memberNames={memberNames}
                                mine={
                                  message.sender.type === 'user' &&
                                  message.sender.id === String(userId)
                                }
                                compact
                                plain
                                allowBackendExecutionFallback={false}
                                translate={translateDetail}
                                onOpenUrl={url => {
                                  window.open(url, '_blank', 'noopener,noreferrer')
                                }}
                              />
                            )}
                          />
                        )}
                      />
                    </IssueActivityFeed>
                  ),
                }}
              />
            ) : null}
          </div>
        </DialogSurface>
      </div>
      <ConfirmDialog
        open={Boolean(discarding)}
        title={
          discarding === 'replace'
            ? messages.replacePrompt
            : t(
                discarding === 'reload'
                  ? 'issue_creation.reload_latest'
                  : saveUnconfirmed
                    ? 'issue_creation.unconfirmed_discard_title'
                    : 'issue_creation.discard_title'
              )
        }
        description={
          discarding === 'replace'
            ? messages.replaceHint
            : t(
                discarding === 'reload'
                  ? 'issue_creation.reload_hint'
                  : associationPending
                    ? 'issue_creation.saved_issue_discard_hint'
                    : saveUnconfirmed
                      ? 'issue_creation.unconfirmed_discard_hint'
                      : 'issue_creation.discard_hint'
              )
        }
        cancelLabel={t('issue_creation.keep_editing')}
        confirmLabel={
          discarding === 'replace'
            ? messages.replaceDraft
            : t(
                discarding === 'reload' ? 'issue_creation.reload_confirm' : 'issue_creation.discard'
              )
        }
        confirmTestId="independent-issue-discard-confirm"
        dialogTestId="independent-issue-discard-dialog"
        destructive
        finalFocus={
          restoreCreateFocus
            ? () => (discardClosesEditor.current ? getCreateOpener() : null)
            : undefined
        }
        onClose={() => {
          savingDraft.current = null
          afterClose.current = null
          setDiscarding(null)
        }}
        onConfirm={() => {
          const action = discarding
          discardClosesEditor.current = action === 'close' || action === 'replace'
          setDiscarding(null)
          if (action === 'replace') {
            if (savingDraft.current) saveDraft(savingDraft.current)
            return
          }
          if (action === 'reload') {
            reloadLatest()
            return
          }
          refreshSavedIssue()
          if (action === 'edit') {
            clearBindings?.()
            state.cancelEdit()
          } else {
            onClose()
            afterClose.current?.()
          }
        }}
      />
      <ConfirmDialog
        open={deleting}
        title={t('independentIssues.delete')}
        description={`${t('independentIssues.deleteHint')}${error ? ` ${error}` : ''}`}
        cancelLabel={t('independentIssues.cancel')}
        confirmLabel={t('independentIssues.confirmDelete')}
        confirmTestId="independent-issue-confirm-delete"
        destructive
        pending={busy}
        onClose={() => {
          if (!busy) setDeleting(false)
        }}
        onConfirm={() =>
          void state.remove().then(removed => {
            if (removed && state.isOwned()) setDeleting(false)
          })
        }
      />
    </>
  )
  if (inlineCreation) return content
  if (modal) return createPortal(content, document.body)
  const drawer = (
    <div className="issue-drawer-workspace h-full min-h-0 w-full">
      <IssueConversationDrawers
        active={!deleting && !discarding}
        embedded={!overlayDrawer}
        label={issue?.title ?? t('independentIssues.noProject')}
        conversation={
          issue && conversation
            ? taskActions?.renderConversation(
                issue,
                conversation.task,
                closeConversation,
                refreshTaskBindings
              )
            : null
        }
        conversationKey={conversation?.task?.id ?? (conversation ? 'new-task' : undefined)}
        canClose={() => !deleting && !discarding && canClose()}
        onClose={finishClose}
        onCloseConversation={closeConversation}
      >
        {() => content}
      </IssueConversationDrawers>
    </div>
  )
  return overlayDrawer
    ? createPortal(
        <div {...portalTheme} className={`${portalTheme.className} fixed inset-0 z-modal`}>
          {drawer}
        </div>,
        document.body
      )
    : drawer
}
