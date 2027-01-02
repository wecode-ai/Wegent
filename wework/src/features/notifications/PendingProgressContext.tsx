import { memo, useMemo, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import {
  IssueActivityMarkdown,
  createCollaborationTranslator,
  executionDisplayStatus,
} from '@wegent/collaboration'
import { executionErrorText } from '@wegent/collaboration/issue-detail/activityDisplayBody'
import type { ProjectChatClient, ProjectChatMessage } from '@/api/backend/projectChatSocket'
import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@/components/ui/button'
import { InteractionTime } from './InteractionTime'
import type { PendingProjectIssueWithAge } from './usePendingProjectIssues'

async function recentDiscussion(
  client: ProjectChatClient,
  projectId: string,
  taskId: string,
  signal: AbortSignal
) {
  const subscription = await client.subscribe(projectId, taskId, 0, () => undefined, undefined, {
    latestLimit: 32,
  })
  try {
    signal.throwIfAborted()
    let latest: ProjectChatMessage | undefined
    let agent: ProjectChatMessage | undefined
    // Only inspect the recent page. Never include system events or partial streams.
    for (const message of subscription.snapshot.messages.slice(-32)) {
      if (
        message.taskId !== taskId ||
        String(message.projectId) !== String(projectId) ||
        message.sender.type === 'system' ||
        message.traceState === 'restricted' ||
        message.status !== 'completed' ||
        !message.content.trim()
      )
        continue
      if (!latest || message.sequenceNumber > latest.sequenceNumber) latest = message
      if (
        message.sender.type === 'agent' &&
        (!agent || message.sequenceNumber > agent.sequenceNumber)
      )
        agent = message
    }
    return { latest, agent }
  } finally {
    subscription.unsubscribe()
  }
}

export const PendingProgressContext = memo(function PendingProgressContext({
  client,
  project,
}: {
  client: ProjectChatClient
  project: PendingProjectIssueWithAge
}) {
  const { item, followUp } = project
  const { t, i18n } = useTranslation('common')
  const translate = createCollaborationTranslator(i18n.language.startsWith('zh') ? 'zh-CN' : 'en')
  const { id, cloud_project_id: projectId, version } = item
  const resource = useMemo(
    () =>
      createAsyncResource(JSON.stringify([projectId, id, version]), signal =>
        recentDiscussion(client, projectId, id, signal)
      ),
    [client, projectId, id, version]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const { agent, latest } = snapshot.data ?? {}
  const message = followUp ? (agent ?? latest) : latest
  const status = executionDisplayStatus(item.execution_state ?? item.ai_state?.status)
  const error = status === 'failed' ? item.execution_error || item.ai_state?.last_error : null
  const explanation = executionErrorText(error, translate)
  const actor =
    item.processing_actor?.name ||
    item.ai_state?.agent_name ||
    item.assignee_agent_name ||
    item.assignee_team_name ||
    item.assignee_group_name ||
    item.assignee_name
  const assignment = item.assignment_context?.body?.trim()
  const description = assignment || item.description?.trim()
  const excerpt = description !== item.title ? description : ''
  const hasStatus = status && status !== 'unknown'
  const issueStatus = translate('todo.status_' + item.status, '')
  return (
    <div className="space-y-2 text-sm font-normal leading-relaxed [overflow-wrap:anywhere]">
      {(hasStatus || !message) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-secondary">
          {actor && actor !== message?.sender.name && <span className="truncate">{actor}</span>}
          {hasStatus && (
            <span className={status === 'failed' ? 'text-status-error' : undefined}>
              {t('interactions.execution')} · {translate('todo.execution_' + status)}
            </span>
          )}
          {issueStatus && <span>{t('interactions.issue_state', { status: issueStatus })}</span>}
          {!message && (
            <span className="ml-auto inline-flex items-center gap-1">
              {t('interactions.issue_updated')}
              <InteractionTime
                timestamp={Date.parse(item.updated_at)}
                testId="pending-issue-updated"
              />
            </span>
          )}
        </div>
      )}
      {status === 'failed' && (
        <p className="whitespace-pre-line">
          {explanation && explanation !== error
            ? explanation
            : t('interactions.execution_failed_hint')}
        </p>
      )}
      {snapshot.status === 'error' ? (
        <div role="alert" className="text-xs text-text-secondary">
          {t('interactions.discussion_failed')}
          <Button
            size="sm"
            variant="ghost"
            data-testid="pending-discussion-retry"
            onClick={() => void resource.reload()}
          >
            {t('workbench.retry')}
          </Button>
        </div>
      ) : (
        !message && (
          <p role="status">
            {!snapshot.data
              ? t('interactions.loading')
              : excerpt || hasStatus
                ? t('interactions.no_discussion')
                : t('interactions.no_progress')}
          </p>
        )
      )}
      {message ? (
        <div className="flex items-center gap-1.5 text-xs text-text-secondary">
          <span className="truncate">{message.sender.name}</span>
          <span className="ml-auto inline-flex shrink-0 items-center gap-1">
            {message === latest
              ? t('interactions.latest_message')
              : t('interactions.latest_agent_message')}
            <InteractionTime
              timestamp={Date.parse(message.createdAt)}
              testId="pending-discussion-time"
            />
          </span>
        </div>
      ) : (
        excerpt && (
          <p className="text-xs text-text-secondary">
            {assignment
              ? t('interactions.assignment_context')
              : t('interactions.issue_description')}
          </p>
        )
      )}
      <div
        key={message?.messageId}
        className="pending-message max-h-[var(--pending-body,7rem)] overflow-y-auto overscroll-contain pr-2 empty:hidden"
        data-testid="pending-progress-message"
      >
        {message ? (
          <IssueActivityMarkdown content={message.content} translate={translate} />
        ) : (
          excerpt && (
            <div className="line-clamp-4 whitespace-pre-line text-text-secondary">{excerpt}</div>
          )
        )}
      </div>
    </div>
  )
})
