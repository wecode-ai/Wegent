import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { mergeIssueReadConfirmation } from '@wegent/collaboration'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ArrowUpRight } from 'lucide-react'
import { useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'

import type { CloudLoopItem, CloudProject } from '@/api/deliveries'
import { InteractionCloseContext } from '@/features/notifications/NotificationEntityContext'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import type { ProjectWithTasks, RuntimeTaskAddress } from '@/types/api'
import { projectStoreLocation, type ProjectSpaceApi } from './projectSpaceSelection'
import { TodoEditor } from './IssueEditorViews'

interface WorkItemContextPanelProps {
  api: ProjectSpaceApi
  services: Pick<
    WorkbenchServices,
    'projectSpaceDetailServices' | 'runtimeWorkApi' | 'localParticipationIdentity'
  >
  project?: CloudProject
  item: CloudLoopItem
  currentTask?: RuntimeTaskAddress
  currentUserId?: string | number
  localProjects?: ProjectWithTasks[]
  deviceNamesById?: Readonly<Record<string, string>>
  onOpenBoard?: () => void
  onOpenTask: (address: RuntimeTaskAddress) => Promise<void> | void
  onOpenRuntimeTask?: (address: RuntimeTaskAddress) => void
  onOpenChildTask?: (item: CloudLoopItem) => void
  focusedCommentId?: string
  focusedCommentRequestKey?: string
  readFirst?: boolean
  headerActions?: ReactNode
}

export function WorkItemContextPanel({
  api,
  services,
  project,
  item,
  currentTask,
  currentUserId,
  localProjects,
  deviceNamesById,
  onOpenBoard,
  onOpenTask,
  onOpenRuntimeTask,
  onOpenChildTask,
  focusedCommentId,
  focusedCommentRequestKey,
  readFirst,
  headerActions,
}: WorkItemContextPanelProps) {
  const { t } = useTranslation('common')
  const onEscape = useContext(InteractionCloseContext)
  const store = project?.project_store
  const detailServices = store && services.projectSpaceDetailServices?.[projectStoreLocation(store)]
  const [currentItem, setCurrentItem] = useState(item)
  const projectId = project?.id
  const resource = useMemo(
    () =>
      projectId
        ? createAsyncResource(projectId, async () => (await api.listLoopItems(projectId)).items)
        : null,
    [api, projectId]
  )
  const snapshot = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const listError = snapshot.status === 'error'
  const allItems = useMemo(() => {
    const items = snapshot.data ?? []
    const index = items.findIndex(candidate => candidate.id === currentItem.id)
    if (index === -1) return [...items, currentItem]
    const projected = items.slice()
    projected[index] = currentItem
    return projected
  }, [snapshot.data, currentItem])

  return (
    <section
      data-testid="work-item-context-panel"
      className="flex min-h-0 flex-1 flex-col bg-background"
    >
      {listError && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 px-4 py-2 text-sm text-error"
        >
          {t('personalHome.relatedFailed')}
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="work-item-related-retry"
            className="min-h-11 underline md:min-h-8"
            onClick={() => void resource?.reload()}
          >
            {t('standIn.reload')}
          </ControlButton>
        </div>
      )}
      <div className="min-h-0 flex-1">
        <TodoEditor
          getRuntimeTranscript={services.runtimeWorkApi?.getRuntimeTranscript}
          mode="edit"
          focusedCommentId={focusedCommentId}
          focusedCommentRequestKey={focusedCommentRequestKey}
          readFirst={readFirst}
          presentation="workspace-panel"
          workspacePanelFill
          showPanelControls={false}
          onOpenRuntimeTask={onOpenRuntimeTask}
          onOpenChildTask={onOpenChildTask}
          headerActions={
            headerActions ??
            (onOpenBoard && (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="work-item-open-board"
                onClick={onOpenBoard}
                className="flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-xs text-text-secondary transition hover:bg-muted hover:text-text-primary"
              >
                {t('workbench.open_workspace', '打开工作空间')}
                <ArrowUpRight className="h-3.5 w-3.5" />
              </ControlButton>
            ))
          }
          selectedTaskId={currentTask?.taskId}
          deviceNamesById={deviceNamesById}
          api={api}
          projectChatClient={detailServices?.projectChatClient}
          projectChatAgentApi={detailServices?.projectChatAgentApi}
          selfManagedExecution={store === 'local'}
          currentUserId={
            store === 'local'
              ? (services.localParticipationIdentity?.currentUser.id ??
                project?.current_user_id ??
                currentUserId)
              : (project?.current_user_id ?? currentUserId)
          }
          localProjects={localProjects}
          item={currentItem}
          project={project}
          allItems={allItems}
          onClose={() => undefined}
          onEscape={onEscape}
          onRead={updated => {
            setCurrentItem(current => mergeIssueReadConfirmation(current, updated))
          }}
          onUpdated={updated => {
            setCurrentItem(updated)
            resource?.update(items =>
              (items ?? []).map(candidate => (candidate.id === updated.id ? updated : candidate))
            )
            void resource?.reload()
          }}
          onOpenTaskConversation={task =>
            onOpenTask({ deviceId: task.device_id, taskId: task.task_id })
          }
        />
      </div>
    </section>
  )
}
