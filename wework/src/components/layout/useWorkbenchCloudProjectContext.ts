import { runtimeTasksShareOwner } from '@/lib/workbench-device'
import { useRuntimeTaskOwnerKey } from '@/features/workbench/useRuntimeTaskOwnerKey'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { useWorkspaceTabsReader } from '@/features/workspace-tabs/workspaceTabsContextValue'
import {
  projectSpaceKey,
  projectSpaceRef,
  type ProjectSpaceApi,
} from '@/features/todo/projectSpaceSelection'
import type { ComposerCloudMentionCandidate } from '@/components/chat/composer/composerMentionCandidates'
import { useWorkbenchCloudMentionSource } from './workbenchCloudProjectMentions'
import { useProjectSpaceProjects } from './useProjectSpaceProjects'
import { workbenchCloudProjectPendingBindings } from './workbenchCloudProjectPendingBindings'
import {
  createWorkbenchCloudProjectContextSource,
  defaultWorkbenchCloudProject,
  type CloudProjectContextObservation,
} from './workbenchCloudProjectContextSource'
import {
  projectSpaceApiFor,
  runtimeContextIdentity,
  runtimeTaskKey,
  type UseWorkbenchCloudProjectContextOptions,
} from './workbenchCloudProjectContextModel'
export { cloudItemAsLocalWorkItem } from './workbenchCloudProjectContextModel'

export function useWorkbenchCloudProjectContext(options: UseWorkbenchCloudProjectContextOptions) {
  const { t } = useTranslation('common')
  const readTabs = useWorkspaceTabsReader()
  const { active, currentRuntimeTask, paneKey, services, userId } = options
  const taskOwnerKey = useRuntimeTaskOwnerKey(currentRuntimeTask, options.devices ?? [])
  const ownerKey = taskOwnerKey ?? paneKey
  const local = services?.projectSpaceApis?.local,
    cloud = services?.projectSpaceApis?.cloud,
    delivery = services?.deliveryApi
  const catalogs = useMemo(() => {
    const contributors = new Map<ProjectSpaceApi['listCloudProjects'], ProjectSpaceApi>()
    for (const api of [local, cloud, delivery])
      if (api && !contributors.has(api.listCloudProjects))
        contributors.set(api.listCloudProjects, api)
    const localCatalog = local && contributors.get(local.listCloudProjects)
    const cloudCatalog = cloud && contributors.get(cloud.listCloudProjects)
    const sharedCatalog = delivery && contributors.get(delivery.listCloudProjects)
    const shared =
      sharedCatalog && sharedCatalog !== localCatalog && sharedCatalog !== cloudCatalog
        ? sharedCatalog
        : undefined
    return {
      apis: [...contributors.values()],
      local: [localCatalog, shared].filter(api => api !== undefined),
      backend: [cloudCatalog, shared].filter(api => api !== undefined),
    }
  }, [local, cloud, delivery])
  const projectCatalog = useProjectSpaceProjects(active, catalogs.apis, userId)
  const cloudProjects = projectCatalog.projects
  const observation: CloudProjectContextObservation = {
    ...options,
    taskOwnerKey,
    projectCatalog,
    catalogCompleteByStore: {
      local: catalogs.local.every(api => projectCatalog.settled.has(api)),
      backend: catalogs.backend.every(api => projectCatalog.settled.has(api)),
    },
    catalogFailuresByStore: {
      local: catalogs.local.flatMap(api => projectCatalog.failed.get(api) ?? []),
      backend: catalogs.backend.flatMap(api => projectCatalog.failed.get(api) ?? []),
    },
    t,
    readTabs,
  }
  const registry = workbenchCloudProjectPendingBindings(userId, services)
  const bindingTaskKey = currentRuntimeTask ? runtimeTaskKey(currentRuntimeTask) : null
  const subscribeBindingError = useCallback(
    (listener: () => void) => registry.subscribeBindingError(bindingTaskKey, listener),
    [bindingTaskKey, registry]
  )
  const primaryBindingError = useSyncExternalStore(
    subscribeBindingError,
    () => registry.getBindingError(bindingTaskKey),
    () => null
  )
  const [owner, setOwner] = useState(() => ({
    registry,
    ownerKey,
    source: createWorkbenchCloudProjectContextSource(observation, registry),
  }))
  if (owner.registry !== registry || owner.ownerKey !== ownerKey)
    setOwner({
      registry,
      ownerKey,
      source: createWorkbenchCloudProjectContextSource(observation, registry),
    })
  const source = owner.source
  const snapshot = useSyncExternalStore(
    listener => source.subscribe(observation, listener),
    source.getSnapshot,
    source.getSnapshot
  )
  const sameTask = snapshot.taskScope === runtimeContextIdentity(currentRuntimeTask, taskOwnerKey)
  const boundCloudProject = sameTask ? snapshot.boundCloudProject : null
  const boundCloudItem = sameTask ? snapshot.boundCloudItem : null
  const pending = registry.get(currentRuntimeTask, paneKey)
  const pendingCloudProject = sameTask ? snapshot.pendingCloudProject : (pending?.project ?? null)
  const pendingTodoItem = sameTask ? snapshot.pendingTodoItem : (pending?.item ?? null)
  const composerCloudProject = currentRuntimeTask ? boundCloudProject : pendingCloudProject
  const composerTodoItem = currentRuntimeTask ? boundCloudItem : pendingTodoItem
  const defaultProject = defaultWorkbenchCloudProject(observation, snapshot)
  const defaultProjectOptionKey = defaultProject
    ? projectSpaceKey(projectSpaceRef(defaultProject))
    : null
  const cloudProjectMentionCandidates = useMemo<ComposerCloudMentionCandidate[]>(
    () =>
      cloudProjects.map(project => {
        const spaceLabel = t('workbench.mention_cloud_project_space', '项目空间')
        return {
          kind: 'cloud',
          key: `cloud-project-space:${project.id}`,
          title: project.name,
          description: project.description || project.project_key || undefined,
          statusLabel:
            projectSpaceKey(projectSpaceRef(project)) === defaultProjectOptionKey
              ? t('workbench.project_space_auto_join', '自动加入')
              : undefined,
          metaLabel: t('workbench.mention_cloud_space', '云空间'),
          testId: `cloud-project-space-${String(project.id).replace(/[^a-zA-Z0-9_-]/g, '-')}`,
          enabled: true,
          reference: `[$${spaceLabel}:${project.name}](cloud://projects/${project.id})`,
          searchAliases: [
            project.name,
            project.project_key,
            project.description,
            spaceLabel,
            'project space',
            'project-space',
            'cloud',
          ].filter(alias => Boolean(alias)),
          project,
        }
      }),
    [cloudProjects, defaultProjectOptionKey, t]
  )
  const activeDeliveryItem =
    sameTask &&
    currentRuntimeTask &&
    snapshot.deliveryItem?.runtimeRefs.some(
      ref => runtimeTaskKey(ref) === runtimeTaskKey(currentRuntimeTask)
    )
      ? snapshot.deliveryItem
      : null
  const cloudMentionSource = useWorkbenchCloudMentionSource(
    composerCloudProject,
    composerTodoItem,
    composerCloudProject && !snapshot.replacingIssue
      ? projectSpaceApiFor(composerCloudProject, services)
      : undefined,
    t
  )
  const mutationError = (sameTask ? snapshot.todoBindingError : null) ?? primaryBindingError
  const contextError = sameTask ? snapshot.contextAvailabilityError : null
  const deferredBinding = currentRuntimeTask && registry.getDeferredAutoJoin(currentRuntimeTask)
  const targetStore = deferredBinding && deferredBinding.projectSpace?.projectStore
  const { retryFailed } = projectCatalog
  const retryCatalog = useCallback(
    () => retryFailed(targetStore ? catalogs[targetStore] : undefined),
    [catalogs, retryFailed, targetStore]
  )
  const retryProjectSpaceContext =
    primaryBindingError && deferredBinding
      ? retryCatalog
      : !mutationError && contextError
        ? source.retryProjectSpaceContext
        : undefined
  const projectSpaceContextRetryAction = useMemo(
    () =>
      retryProjectSpaceContext
        ? {
            label: t('workbench.retry'),
            testId: 'project-space-context-retry',
            onClick: retryProjectSpaceContext,
            pending: false,
          }
        : undefined,
    [retryProjectSpaceContext, t]
  )
  return {
    activeDeliveryItem,
    boundCloudItem,
    boundCloudProject,
    boundRuntimeTaskAddress:
      sameTask &&
      currentRuntimeTask &&
      snapshot.boundRuntimeTaskAddress &&
      runtimeTasksShareOwner(
        snapshot.boundRuntimeTaskAddress,
        currentRuntimeTask,
        options.devices ?? []
      )
        ? { ...snapshot.boundRuntimeTaskAddress, deviceId: currentRuntimeTask.deviceId }
        : null,
    boundProjectSpaceApi: boundCloudProject
      ? projectSpaceApiFor(boundCloudProject, services)
      : undefined,
    clearCloudActionNotice: source.clearCloudActionNotice,
    clearPendingProjectContext: source.clearPendingProjectContext,
    clearTodoBindingError: mutationError
      ? source.clearTodoBindingError
      : source.clearContextAvailabilityError,
    closeDeliveryDialog: source.closeDeliveryDialog,
    cloudActionNotice: snapshot.cloudActionNotice,
    cloudProjects,
    cloudProjectMentionCandidates,
    composerCloudProject,
    defaultProject,
    deliveryDialogOpen: snapshot.deliveryDialogOpen,
    finishDelivery: source.finishDelivery,
    handleSelectCloudProject: source.handleSelectCloudProject,
    handleTodoBound: source.handleTodoBound,
    openDelivery: source.openDelivery,
    openBoundProjectSpaceTask: source.openBoundProjectSpaceTask,
    openIssueExecutionSource: source.openIssueExecutionSource,
    pendingCloudProject,
    hasExplicitPendingProject: Boolean(pendingCloudProject && !pending?.automatic),
    pendingTodoItem,
    prepareSubmission: source.prepareSubmission,
    removeCloudProjectContext:
      sameTask && snapshot.replacingIssue ? undefined : source.removeCloudProjectContext,
    projectSpaceContextRetryAction,
    taskBoardAssociation: snapshot.taskBoardAssociation,
    closeTaskBoardAssociation: source.closeTaskBoardAssociation,
    associateRuntimeTaskWithNewItem: source.associateRuntimeTaskWithNewItem,
    associateRuntimeTaskWithExistingItem: source.associateRuntimeTaskWithExistingItem,
    todoBindingError: mutationError ?? contextError,
    cloudMentionSource,
  }
}
