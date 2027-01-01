import { formatOperationError } from '@/lib/operation-error'
import { createIssueHumanRequestPolling } from '@/api/issueHumanRequests'
import { replyToInteractionProject } from '@/features/notifications/interactionProjectReply'
import { issueHumanInteraction } from '@/features/notifications/issueHumanInteractions'
import { IssueWaitingTime } from '@/features/notifications/IssueWaitingTime'
import { useRuntimeInteractions } from '@/features/notifications/RuntimeInteractionsContext'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { CollaborationMember, IssueHumanRequest } from '@wegent/collaboration'
import type { ProjectChatMessage } from '@/api/backend/projectChatSocket'
import {
  IssueQuestions,
  coordinationQuestion,
  type IssueCoordination,
  type IssueQuestion,
  issueHumanAssignees,
  WaitingForPersonIcon,
} from '@wegent/collaboration'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { normalizeSelectValue } from '@wegent/collaboration/controls/selectValue'
import { type RefObject, useMemo, useState, useSyncExternalStore } from 'react'

export function IssueHumanRequests({
  services,
  projectId,
  issueId,
  store,
  userId,
  members,
  focusedQuestion,
  coordination,
  threadMessageById,
  replyToThread,
  onLocate,
}: {
  coordination?: IssueCoordination | null
  threadMessageById: ReadonlyMap<string, ProjectChatMessage>
  replyToThread(threadId: string, body: string): Promise<void>
  onLocate(request: IssueQuestion): void
  services: WorkbenchServices
  projectId: string
  issueId: string
  store: 'local' | 'backend'
  userId?: string | number
  members: CollaborationMember[]
  focusedQuestion?: { id: string; ref: RefObject<HTMLDivElement | null> }
}) {
  const { t, i18n } = useTranslation('common')
  const interactions = useRuntimeInteractions()
  const localAuthor = services.localParticipationIdentity?.currentUser ?? {
    id: 0,
    user_name: 'local',
  }
  const handlingUserId = store === 'local' ? localAuthor.id : userId
  const api =
    store === 'local' ? services.localIssueHumanRequestsApi : services.issueHumanRequestsApi
  const [busyState, setBusyState] = useState<{ owner: object; value: string | undefined } | null>(
    null
  )
  const [failure, setFailure] = useState<{
    owner: object
    receipt: { requests: IssueHumanRequest[] } | undefined
    message: string
  } | null>(null)
  const resource = useMemo(
    () =>
      createAsyncResource(
        JSON.stringify([store, projectId, issueId, handlingUserId]),
        async signal => {
          await Promise.resolve()
          signal.throwIfAborted()
          if (!api) throw new Error('A human request API is required')
          return { requests: (await api.list(projectId, issueId)).items }
        },
        createIssueHumanRequestPolling(store)
      ),
    [api, projectId, issueId, store, handlingUserId]
  )
  const snapshot = useSyncExternalStore(
    api ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const requests = snapshot.data?.requests
  const busy = busyState?.owner === resource ? busyState.value : undefined
  const error =
    snapshot.status === 'error'
      ? formatOperationError(snapshot.error, t('operation_errors.load_requests'))
      : failure?.owner === resource && failure.receipt === snapshot.data
        ? failure.message
        : undefined
  const setBusy = (value: string | undefined) => {
    if (resource.hasSubscribers()) setBusyState({ owner: resource, value })
  }
  const setError = (message: string) => {
    if (resource.hasSubscribers())
      setFailure({ owner: resource, receipt: resource.getSnapshot().data, message })
  }
  const refresh = resource.reload
  const candidates =
    store === 'local'
      ? [
          { user_id: localAuthor.id, user_name: localAuthor.user_name },
          ...members.filter(
            member =>
              Number(member.user_id) !== Number(localAuthor.id) && Number(member.user_id) !== 0
          ),
        ]
      : members
  const teamQuestions = useMemo(() => {
    const pending = [coordination?.pendingReply, ...(coordination?.pendingMemberReplies ?? [])]
    const result: IssueQuestion[] = []
    if (!pending.some(Boolean)) return result
    for (const item of pending) {
      if (!item) continue
      const recipient = item.recipients.find(user => String(user.id) === String(handlingUserId))
      const message = threadMessageById.get(item.questionId)
      if (!recipient || !message?.content) continue
      const question = coordinationQuestion(item, message.content)
      result.push({
        coordination: true,
        id: 'coordination-' + item.questionId,
        source_message_id: item.questionId,
        root_comment_id: item.threadId,
        question: question.question || message.content,
        questions: [{ ...question, header: message.sender.name }],
        recipient_user_id: recipient.id,
        can_reply: true,
        blocks_progress: true,
        created_at: item.waitingSince,
        status: 'pending',
        version: 1,
      })
    }
    return result
  }, [coordination, threadMessageById, handlingUserId])
  const active = useMemo(() => {
    const rows: IssueQuestion[] = [...teamQuestions]
    for (const item of requests ?? []) {
      if (item.status !== 'pending' && item.status !== 'answering') continue
      rows.push({
        ...item,
        can_reply:
          item.status === 'pending' &&
          item.can_reply !== false &&
          String(item.recipient_user_id) === String(handlingUserId) &&
          busy !== item.id &&
          snapshot.status !== 'error',
      })
    }
    return rows
  }, [requests, teamQuestions, handlingUserId, busy, snapshot.status])
  if (!active.length && !error) return null
  const focused =
    focusedQuestion &&
    active.find(
      item =>
        !('coordination' in item) && issueHumanInteraction(item, store).id === focusedQuestion.id
    )
  return (
    <section
      className="task-detail-human-requests space-y-3 py-3"
      data-testid="issue-human-requests"
      aria-label={t('issueParticipation.waiting')}
    >
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <IssueQuestions
        requests={active}
        viewerId={handlingUserId}
        locale={i18n.language}
        focusedId={focused?.id}
        focusedRef={focusedQuestion?.ref}
        onLocate={onLocate}
        getDraft={request => {
          if ('coordination' in request || !interactions) return
          const interaction = issueHumanInteraction(request, store)
          const questionIds =
            interaction.payload.questions?.map(
              (question, index) => question.id?.trim() || `question_${index + 1}`
            ) ?? []
          const draft = interactions?.drafts[interaction.id] ?? ''
          let draftAnswers: Record<string, string> = { [questionIds[0] ?? request.id]: draft }
          if (questionIds.length > 1) {
            try {
              const parsed: unknown = JSON.parse(draft)
              draftAnswers =
                parsed && typeof parsed === 'object'
                  ? Object.fromEntries(
                      Object.entries(parsed).filter(
                        ([key, value]) => questionIds.includes(key) && typeof value === 'string'
                      )
                    )
                  : {}
            } catch {
              draftAnswers = {}
            }
          }
          return draftAnswers
        }}
        onDraftChange={(request, answers) => {
          if ('coordination' in request || !interactions) return
          const interaction = issueHumanInteraction(request, store)
          const questions = interaction.payload.questions ?? []
          interactions.setDraft(
            interaction.id,
            questions.length > 1
              ? JSON.stringify(answers)
              : (answers[questions[0]?.id?.trim() || 'question_1'] ?? '')
          )
        }}
        onAnswer={async (request, body) => {
          if ('coordination' in request) return replyToThread(request.root_comment_id, body)
          const interaction = issueHumanInteraction(request, store)
          await replyToInteractionProject(
            interaction,
            body,
            crypto.randomUUID(),
            services,
            t('interactions.failed')
          )
          interactions?.setDraft(interaction.id, '')
          void refresh()
          void interactions?.refresh()
        }}
        renderAssignment={request => {
          if ('coordination' in request || !api) return null
          const person = issueHumanAssignees({ human_requests: [request] })[0]
          const personName =
            person?.name ||
            candidates.find(member => Number(member.user_id) === person?.id)?.user_name ||
            ''
          return (
            <div className="flex flex-wrap items-center gap-2 text-sm text-text-secondary">
              <span
                role="img"
                aria-label={t('issueParticipation.waiting_for', { name: personName })}
                className="inline-flex items-center gap-1"
              >
                <WaitingForPersonIcon />
                {personName}
              </span>
              <IssueWaitingTime
                since={
                  request.waiting_since ??
                  (request.recipient_user_id == null ? request.created_at : null)
                }
              />
              <SelectRoot
                value={normalizeSelectValue(request.recipient_user_id ?? '')}
                disabled={
                  Boolean(error) ||
                  busy === request.id ||
                  request.status !== 'pending' ||
                  request.can_assign === false
                }
                onValueChange={selectedValue => {
                  if (selectedValue === null) return
                  const member = candidates.find(member => String(member.user_id) === selectedValue)
                  if (!member) return
                  setBusy(request.id)
                  void api
                    .assign(projectId, issueId, request, {
                      id: Number(member.user_id),
                      name: member.user_name,
                    })
                    .then(refresh)
                    .catch(cause => setError(String(cause)))
                    .finally(() => setBusy(undefined))
                }}
              >
                <SelectTrigger
                  density="compact"
                  aria-label={t('issueParticipation.assign')}
                  data-testid={`issue-human-request-assignee-${request.id}`}
                />
                <SelectContent>
                  <SelectItem value="">{t('issueParticipation.assign')}</SelectItem>
                  {candidates.map(member => (
                    <SelectItem key={member.user_id} value={String(member.user_id)}>
                      {member.user_name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </SelectRoot>
              {request.blocks_progress && <span>{t('issueParticipation.blocking')}</span>}
            </div>
          )
        }}
      />
    </section>
  )
}
