import type { CloudLoopItem } from '@/api/deliveries'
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
  const openRelatedIssue = useCallback(
    (item: CloudLoopItem) =>
      openWeworkScheme(weworkIssueScheme(item.cloud_project_id, item.id, store)),
    [store]
  )
  // Revalidate access before mounting any project-wide reads on tab reactivation.
  const resource = useMemo(
    () =>
      active && api
        ? createAsyncResource(
            JSON.stringify([store, userId, projectId, issueId]),
            async signal => {
              const item = await api.getLoopItem(issueId, projectId)
              signal.throwIfAborted()
              if (
                item.id !== issueId ||
                item.cloud_project_id !== projectId ||
                item.can_view_detail === false
              ) {
                throw new UnavailableProjectIssue()
              }
              if (item.invited_only) {
                if (!item.can_view_detail) throw new UnavailableProjectIssue()
                return { item }
              }
              const project = await api.getCloudProject(projectId)
              if (project.id !== projectId) throw new UnavailableProjectIssue()
              return { project, item }
            },
            { refreshOnSubscribe: true }
          )
        : null,
    [active, api, projectId, issueId, store, userId]
  )
  const snapshot = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const result = snapshot.status === 'ready' ? snapshot.data : undefined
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
      key={`${url}:${result.project ? 'project' : 'invited'}`}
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
        showOpenBoard && result.project
          ? () => {
              openWeworkScheme(url)
            }
          : undefined
      }
      onOpenChildTask={openRelatedIssue}
      onOpenRuntimeTask={openRuntimeTask}
      onOpenTask={openRuntimeTask}
    />
  )
}
