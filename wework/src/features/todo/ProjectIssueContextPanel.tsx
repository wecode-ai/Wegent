import { formatOperationError } from '@/lib/operation-error'
import { WorkItemContextPanel } from '@/features/todo/WorkItemContextPanel'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { getWorkbenchDeviceNamesById } from '@/lib/workbench-device'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { memo, useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { weworkIssueScheme, weworkTaskScheme } from '@/features/notifications/scheme'
import { openWeworkScheme } from '@/features/notifications/schemeEvents'

class UnavailableProjectIssue extends Error {}

const IssuePreview = memo(WorkItemContextPanel)

function openRuntimeTask(task: RuntimeTaskAddress) {
  openWeworkScheme(weworkTaskScheme(task))
}

/** Load the destination's real records into the existing Issue detail surface. */
export function ProjectIssueContextPanel({
  projectId,
  issueId,
  store,
  commentId,
  url,
  address,
  active,
  headerActions,
  showOpenBoard,
}: {
  projectId: string
  issueId: string
  store: 'local' | 'backend'
  commentId?: string
  url: string
  address?: RuntimeTaskAddress
  active: boolean
  headerActions?: ReactNode
  showOpenBoard?: boolean
}) {
  const { state, services } = useWorkbench()
  const { t } = useTranslation('common')
  const api = services.projectSpaceApis?.[store === 'local' ? 'local' : 'cloud']
  const userId = state.user?.id
  const deviceNamesById = useMemo(() => getWorkbenchDeviceNamesById(state.devices), [state.devices])
  const openChildTask = useCallback(
    (item: { id: string }) => openWeworkScheme(weworkIssueScheme(projectId, item.id, store)),
    [projectId, store]
  )
  const resource = useMemo(
    () =>
      api
        ? createAsyncResource(
            JSON.stringify([store, userId, projectId, issueId]),
            async () => {
              const [project, item] = await Promise.all([
                api.getCloudProject(projectId),
                api.getLoopItem(issueId),
              ])
              if (project.id !== projectId || item.cloud_project_id !== projectId)
                throw new UnavailableProjectIssue()
              return { project, item }
            },
            { refreshOnSubscribe: true }
          )
        : null,
    [api, projectId, issueId, store, userId]
  )
  const snapshot = useSyncExternalStore(
    active && resource ? resource.subscribe : subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const result = snapshot.data
  const error =
    snapshot.status === 'error'
      ? formatOperationError(snapshot.error, t('interactions.entity_unavailable'))
      : null
  if (!api || snapshot.status === 'error')
    return (
      <div className="space-y-3 p-5">
        {headerActions}
        <p role="alert" className="text-sm text-error">
          {error ?? t('interactions.entity_unavailable')}
        </p>
        {api && (
          <ControlButton
            variant="outline"
            size="sm"
            type="button"
            data-testid="notification-entity-retry"
            className="rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted"
            onClick={() => void resource?.reload()}
          >
            {t('workbench.retry')}
          </ControlButton>
        )}
      </div>
    )
  if (!result)
    return (
      <>
        {headerActions}
        <p role="status" className="p-5 text-sm text-text-secondary">
          {t('interactions.loading')}
        </p>
      </>
    )
  return (
    <IssuePreview
      readFirst
      headerActions={headerActions}
      key={url}
      api={api}
      services={services}
      project={result.project}
      item={result.item}
      currentTask={address}
      currentUserId={userId}
      localProjects={state.projects}
      deviceNamesById={deviceNamesById}
      focusedCommentId={commentId}
      focusedCommentRequestKey={url}
      onOpenBoard={
        showOpenBoard
          ? () => {
              openWeworkScheme(url)
            }
          : undefined
      }
      onOpenChildTask={openChildTask}
      onOpenRuntimeTask={openRuntimeTask}
      onOpenTask={openRuntimeTask}
    />
  )
}
