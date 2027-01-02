import { dequal } from 'dequal'
import { PendingProgressContext } from './PendingProgressContext'
import {
  createProjectSubmissions,
  useProjectSubmissionState,
  type SubmittedComment,
} from './projectSubmissions'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { IssueQuestions, type IssueQuestion } from '@wegent/collaboration'
import { dispatchTaskCommentReply } from '@wegent/collaboration/execution/taskCardReply'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import type { ProjectChatClient, ProjectChatMessage } from '@/api/backend/projectChatSocket'
import { Button } from '@/components/ui/button'
import { coordinationQuestions, coordinationTargets } from '@/features/todo/coordinationQuestions'
import { canEditProjectSpaceIssue } from '@/features/todo/projectSpaceSelection'
import {
  getIssueCommentDraft,
  prepareCommentDelivery,
  updateIssueCommentDraft,
  useIssueCommentDraft,
} from '@/features/todo/useIssueCommentDraft'
import { useTranslation } from '@/hooks/useTranslation'
import { useNotificationTaskSource } from './NotificationTaskSourceContext'
import { useRuntimeInteractions } from './RuntimeInteractionsContext'
import {
  projectItemId,
  projectDismissalId,
  type PendingProjectIssueWithAge,
} from './usePendingProjectIssues'
import type { PendingWorkRow } from './pendingWorkRows'

interface Props {
  project: PendingProjectIssueWithAge
  action: NonNullable<PendingWorkRow['projectAction']>
  onOpen(): void
}

export function PendingProjectWork({ project, action, onOpen }: Props) {
  const { t } = useTranslation('common')
  const source = useNotificationTaskSource()
  const services = source?.services
  const local = project.store === 'local'
  const client = local ? services?.localProjectChatClient : services?.projectChatClient
  const viewer = local
    ? (services?.localParticipationIdentity?.currentUser.id ?? 0)
    : source?.userId
  const api = services?.projectSpaceApis?.[local ? 'local' : 'cloud']
  const { item } = project
  if (
    !client ||
    viewer == null ||
    !api ||
    item.can_view_detail === false ||
    (item.invited_only && !item.can_view_detail)
  )
    return (
      <p role="alert" className="text-sm text-status-error">
        {t('interactions.entity_unavailable')}
      </p>
    )
  const scope = JSON.stringify(['pending', project.store, viewer, item.cloud_project_id, item.id])
  if (action === 'reply')
    return (
      <PendingThreadReply
        key={scope}
        scope={scope}
        client={client}
        viewer={viewer}
        localViewers={local ? services?.localParticipationIdentity?.viewerUserIds : undefined}
        project={project}
        onOpen={onOpen}
      />
    )
  return (
    <PendingProgress
      key={scope}
      scope={scope}
      project={project}
      client={client}
      confirm={
        action === 'review' &&
        canEditProjectSpaceIssue({ ...item, project_store: project.store }) &&
        item.status === 'in_review'
          ? () => api.updateLoopItem(item.id, { version: item.version, status: 'completed' })
          : undefined
      }
    />
  )
}

function useProjectSubmission(project: PendingProjectIssueWithAge) {
  const interactions = useRuntimeInteractions()
  const shared = interactions?.projectSubmissions
  const store = useMemo(() => shared ?? createProjectSubmissions(new Set()), [shared])
  const id = projectItemId(project)
  const message = useProjectSubmissionState(store, id)
  const dismissalId = projectDismissalId(project)
  return {
    message,
    busy: message !== undefined || interactions?.busy.has(dismissalId),
    begin: (comment?: SubmittedComment) => store.begin(id, dismissalId, comment),
  }
}

function SendingMessage({ body }: { body: string }) {
  const { t } = useTranslation('common')
  return (
    <div role="status" className="text-sm">
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{body}</p>
      <span className="text-xs text-text-secondary">{t('interactions.sending_message')}</span>
    </div>
  )
}

function PendingThreadReply({
  scope,
  client,
  viewer,
  localViewers,
  project,
  onOpen,
}: Pick<Props, 'project' | 'onOpen'> & {
  scope: string
  client: ProjectChatClient
  viewer: string | number
  localViewers?: readonly number[]
}) {
  const { t, i18n } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const submission = useProjectSubmission(project)
  const { item } = project
  const { coordination, id: taskId, cloud_project_id: projectId } = item
  const unavailable = t('interactions.entity_unavailable')
  const targets = useMemo(
    () => coordinationTargets(coordination, localViewers ?? viewer),
    [coordination, localViewers, viewer]
  )
  const thread = targets[0]?.item
  const rootId = thread?.threadId
  // A refresh can replace the coordination object without changing any message.
  const ids = useMemo(() => targets.map(({ item }) => item.questionId), [targets])
  const [questionIds, setQuestionIds] = useState(ids)
  if (!dequal(questionIds, ids)) setQuestionIds(ids)
  const resource = useMemo(
    () =>
      createAsyncResource(
        JSON.stringify([projectId, taskId, viewer, rootId, questionIds]),
        async signal => {
          if (!questionIds.length) return new Map<string, ProjectChatMessage>()
          const subscription = await client.subscribe(
            projectId,
            taskId,
            0,
            () => undefined,
            undefined,
            {
              waitForSourceRootId: rootId,
              previewMessageIds: questionIds,
            }
          )
          try {
            signal.throwIfAborted()
            const messages = new Map(
              subscription.snapshot.messages
                .filter(
                  message =>
                    message.taskId === taskId && String(message.projectId) === String(projectId)
                )
                .map(message => [message.messageId, message])
            )
            return messages
          } finally {
            subscription.unsubscribe()
          }
        }
      ),
    [client, projectId, taskId, viewer, rootId, questionIds]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const [failure, setFailure] = useState('')
  const questions = useMemo(
    () => snapshot.data && coordinationQuestions(targets, snapshot.data),
    [targets, snapshot.data]
  )
  if (snapshot.status === 'error' || questions?.length === 0)
    return (
      <div role="alert" className="text-sm text-status-error">
        {unavailable}
        <Button
          size="sm"
          variant="ghost"
          data-testid="pending-reply-retry"
          onClick={() => void resource.reload()}
        >
          {t('workbench.retry')}
        </Button>
      </div>
    )
  if (!questions) return <p role="status">{t('interactions.loading')}</p>
  const draftKey = (request: IssueQuestion) =>
    scope + ':' + request.root_comment_id + ':' + request.id
  async function answer(request: IssueQuestion, body: string) {
    const failed = t('interactions.failed')
    const finish = submission.begin({ draftKey: draftKey(request), body })
    if (!finish) throw new Error(failed)
    try {
      const delivery = prepareCommentDelivery(draftKey(request), body)
      setFailure('')
      const result = await dispatchTaskCommentReply({
        client,
        projectId,
        taskId,
        rootMessageId: request.root_comment_id,
        reply: {
          id: delivery.id,
          content: body,
          createdAt: new Date().toISOString(),
          status: 'queued',
        },
        onMessages: () => undefined,
        onError: () => undefined,
        sendFailedText: failed,
      })
      if (!result.persisted) throw new Error(failed)
      delivery.acknowledge()
      if (!result.ok) setFailure(t('interactions.reply_posted_execution_failed'))
      interactions?.projectIssues?.scheduleRefresh(project.store)
    } catch {
      throw new Error(failed)
    } finally {
      finish()
    }
  }
  return (
    <>
      {submission.message && <SendingMessage body={submission.message.body} />}
      <IssueQuestions
        compact
        requests={questions}
        disabled={submission.busy}
        getDraft={request => ({
          [request.source_message_id!]:
            submission.message?.draftKey === draftKey(request)
              ? ''
              : getIssueCommentDraft(draftKey(request)).text,
        })}
        onDraftChange={(request, answers) =>
          updateIssueCommentDraft(draftKey(request), { text: answers[request.source_message_id!] })
        }
        getChoices={request => getIssueCommentDraft(draftKey(request)).choices}
        onChoicesChange={(request, choices) =>
          updateIssueCommentDraft(draftKey(request), {
            choices: choices[request.source_message_id!]?.length ? choices : undefined,
          })
        }
        viewerId={viewer}
        locale={i18n.language}
        onAnswer={answer}
        onLocate={onOpen}
      />
      {failure && (
        <p role="alert" className="text-status-error">
          {failure}
        </p>
      )}
    </>
  )
}

function PendingProgress({
  project,
  scope,
  client,
  confirm,
}: Pick<Props, 'project'> & {
  scope: string
  client: ProjectChatClient
  confirm?: () => Promise<unknown>
}) {
  const { t } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const { text, setText } = useIssueCommentDraft(scope)
  const submission = useProjectSubmission(project)
  const busy = submission.busy
  const [feedback, setFeedback] = useState<{ error: boolean; message: string }>()
  const { item } = project
  async function submit(complete: boolean) {
    if (busy) return
    const body = text.trim()
    const finish = submission.begin(complete ? undefined : { draftKey: scope, body })
    if (!finish) return
    setFeedback(undefined)
    try {
      if (complete && confirm) await confirm()
      else {
        const delivery = prepareCommentDelivery(scope, body)
        const message = await client.send({
          projectId: item.cloud_project_id,
          taskId: item.id,
          clientMessageId: delivery.id,
          text: body,
          mentions: [],
          replyToMessageId: null,
          model: null,
        })
        if (!message.messageId) throw new Error(t('interactions.failed'))
        delivery.acknowledge()
      }
      setFeedback({
        error: false,
        message: t(complete ? 'interactions.issue_completed' : 'interactions.progress_sent'),
      })
      interactions?.projectIssues?.scheduleRefresh(project.store)
    } catch {
      setFeedback({
        error: true,
        message: t(complete ? 'interactions.complete_failed' : 'interactions.progress_failed'),
      })
    } finally {
      finish()
    }
  }
  return (
    <>
      <PendingProgressContext project={project} client={client} />
      {submission.message && <SendingMessage body={submission.message.body} />}
      <div className="flex items-end gap-2 rounded-xl border border-border bg-muted/40 p-1.5 focus-within:border-focus">
        <Textarea
          className="min-h-0 min-w-0 flex-1 resize-none border-0 bg-transparent p-1.5 font-normal shadow-none focus-visible:ring-0 md:min-h-0"
          rows={2}
          aria-label={t('interactions.progress')}
          placeholder={t('interactions.progress')}
          data-testid="pending-progress-input"
          disabled={busy}
          value={submission.message?.draftKey === scope ? '' : text}
          onChange={event => setText(event.target.value)}
        />

        <Button
          variant={confirm ? 'outline' : 'primary'}
          size="sm"
          className="shrink-0 px-2.5 text-xs"
          tooltip={t('interactions.post_progress')}
          aria-label={t('interactions.post_progress')}
          disabled={busy || !text.trim()}
          data-testid="pending-post-progress"
          onClick={() => void submit(false)}
        >
          {t('interactions.post_progress')}
        </Button>
      </div>
      <div className="flex justify-end empty:hidden">
        {confirm && (
          <Button
            size="sm"
            disabled={busy}
            data-testid="pending-confirm-completion"
            onClick={() => void submit(true)}
          >
            {t('todo.confirm_complete')}
          </Button>
        )}
      </div>
      {feedback && (
        <p
          role={feedback.error ? 'alert' : 'status'}
          className={feedback.error ? 'text-status-error' : 'text-text-secondary'}
        >
          {feedback.message}
        </p>
      )}
    </>
  )
}
