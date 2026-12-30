import { isUncertainUnlink } from '@/api/cloudTaskUnlink'
import { track } from '@/telemetry/client'
import { runtimeTasksShareOwner } from '@/lib/workbench-device'
import type { ComposerCloudMentionCandidate } from '@/components/chat/composer/composerMentionCandidates'
import {
  DEFAULT_WORK_ITEM_PROJECT_ID,
  type CloudLoopItem,
  type CloudProject,
} from '@/api/deliveries'
import type { RuntimeTaskAddress, RuntimeProjectSpaceRef } from '@/types/api'
import type { useTranslation } from '@/hooks/useTranslation'
import type { WorkspaceTabsContextValue } from '@/features/workspace-tabs/workspaceTabsContextValue'
import { navigateTo } from '@/lib/navigation'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import { truncateRuntimeTaskTitle } from '@/features/workbench/workbenchRuntimeHelpers'
import { hydrateLocalWorkItems, type LocalWorkItem } from '@/features/todo/todoModel'
import {
  createCloudProjectTaskRuntimeApi,
  projectTaskRuntimeApiForProject,
  type ProjectTaskRuntimeApi,
} from '@/features/workbench/projectTaskTracking'
import {
  findProjectSpaceContextForTaskInStores,
  isDefaultWorkItemProject,
  isIncompleteProjectSpaceTaskContextLookup,
  ProjectSpaceTaskContextUnavailableError,
  projectSpaceForRuntimeTask,
  projectSpaceTaskContextApisForTask,
  publishProjectSpaceTaskBindingChanged,
  projectSpaceKey,
  projectSpaceRef,
  rememberProjectSpaceTaskBinding,
  sameProjectSpace,
  projectTaskBindingEffect,
  needsLocalRestoration,
  isRestoringLocalIssue,
  retryLocalRestoration,
  subscribeProjectSpaceTaskBindingChanged,
  subscribeProjectSpaceTaskContextChanged,
  unlinkProjectTaskContext,
  type ProjectSpaceTaskBindingChange,
} from '@/features/todo/projectSpaceSelection'
import {
  projectSpaceContentRoute,
  projectSpaceRouteMatchesProject,
} from '@/features/todo/projectSpaceRoute'
import {
  cloudItemAsLocalWorkItem,
  cloudProjectAdditionalContext,
  projectHasModelContext,
  runtimeContextIdentity,
  runtimeContextAddress,
  runtimeTaskAddressForBinding,
  runtimeTaskKey,
  executionAddressFromContext,
  type UseWorkbenchCloudProjectContextOptions,
  type PendingAutoJoinResolution,
  type PendingTodoBinding,
  type TaskBoardAssociationState,
  type CloudSubmissionContext,
} from './workbenchCloudProjectContextModel'
import type { WorkbenchCloudPendingBindings } from './workbenchCloudProjectPendingBindings'
import {
  loadWorkbenchCloudMentions,
  workbenchCloudMentionScope,
} from './workbenchCloudProjectMentions'
import type { useProjectSpaceProjects } from './useProjectSpaceProjects'
import { isRuntimeConversationArchived } from '@/features/workbench/runtimeConversationCacheStore'

export interface CloudProjectContextObservation extends UseWorkbenchCloudProjectContextOptions {
  taskOwnerKey?: string | null
  projectCatalog: ReturnType<typeof useProjectSpaceProjects>
  catalogCompleteByStore: Record<RuntimeProjectSpaceRef['projectStore'], boolean>
  catalogFailuresByStore: Record<RuntimeProjectSpaceRef['projectStore'], object[]>
  t: ReturnType<typeof useTranslation>['t']
  readTabs: (() => WorkspaceTabsContextValue) | null
}
interface ContextSnapshot {
  taskScope: string | null
  deliveryItem: Omit<LocalWorkItem, 'projectId'> | null
  boundCloudProject: CloudProject | null
  boundCloudItem: CloudLoopItem | null
  replacingIssue: boolean
  boundRuntimeTaskAddress: RuntimeTaskAddress | null
  pendingCloudProject: CloudProject | null
  pendingTodoItem: CloudLoopItem | null
  deliveryDialogOpen: boolean
  todoBindingError: string | null
  contextAvailabilityError: string | null
  dismissedDefaultCloudProjectKey: string | null
  cloudActionNotice: string | null
  taskBoardAssociation: TaskBoardAssociationState | null
  mentions: { scope: string; candidates: ComposerCloudMentionCandidate[] } | null
}
export function defaultWorkbenchCloudProject(
  input: CloudProjectContextObservation,
  snapshot: ContextSnapshot
) {
  const key = `${input.paneKey}:${input.currentProjectId ?? 'none'}`
  return findDefaultProject(
    input.projectCatalog,
    snapshot.dismissedDefaultCloudProjectKey === key ? null : input.defaultProjectSpace
  )
}
function findDefaultProject(
  catalog: CloudProjectContextObservation['projectCatalog'],
  reference: RuntimeProjectSpaceRef | null
) {
  return reference
    ? (catalog.byKey.get(projectSpaceKey(reference)) ?? null)
    : catalog.defaultProject
}
/** Owns the task's confirmed context, pending association and submission transactions. */
export function createWorkbenchCloudProjectContextSource(
  initial: CloudProjectContextObservation,
  registry: WorkbenchCloudPendingBindings
) {
  let input = initial
  const pending = registry.get(initial.currentRuntimeTask, initial.paneKey)
  let snapshot: ContextSnapshot = {
    taskScope: runtimeContextIdentity(initial.currentRuntimeTask, initial.taskOwnerKey),
    deliveryItem: null,
    boundCloudProject: null,
    boundCloudItem: null,
    replacingIssue: false,
    boundRuntimeTaskAddress: null,
    pendingCloudProject: pending?.project ?? null,
    pendingTodoItem: pending?.item ?? null,
    deliveryDialogOpen: false,
    todoBindingError: null,
    contextAvailabilityError: null,
    dismissedDefaultCloudProjectKey: null,
    cloudActionNotice: null,
    taskBoardAssociation: null,
    mentions: null,
  }
  const listeners = new Set<() => void>()
  let releases: Array<() => void> = []

  let lookupRevision = 0
  let mentionRevision = 0
  let dialogRevision = 0
  let lookupKeys: readonly unknown[] | undefined
  let mentionKeys: readonly unknown[] | undefined
  let binding: PendingTodoBinding | null = null
  let pendingAutoJoin: PendingAutoJoinResolution | null = null
  let publication: ProjectSpaceTaskBindingChange | null = null
  const publish = (patch: Partial<ContextSnapshot>) => {
    if (
      Object.entries(patch).every(([key, value]) =>
        Object.is(snapshot[key as keyof ContextSnapshot], value)
      )
    )
      return
    snapshot = { ...snapshot, ...patch }
    listeners.forEach(listener => listener())
  }
  const task = () => input.currentRuntimeTask
  const contextIdentity = (address: RuntimeTaskAddress | null) =>
    runtimeContextIdentity(
      address,
      runtimeTasksShareOwner(address, task(), input.devices ?? []) ? input.taskOwnerKey : undefined
    )
  const current = (scope: string | null) => listeners.size > 0 && contextIdentity(task()) === scope
  const matches = (address: RuntimeTaskAddress) =>
    runtimeTasksShareOwner(task(), address, input.devices ?? [])
  const runtimeApi = () =>
    input.services?.workspaceRuntimePort
      ? createCloudProjectTaskRuntimeApi(input.services.workspaceRuntimePort)
      : undefined
  const contextApis = () =>
    projectSpaceTaskContextApisForTask<ProjectTaskRuntimeApi>(
      null,
      input.services?.projectSpaceApis?.local,
      runtimeApi()
    )
  const find = (address: RuntimeTaskAddress) =>
    findProjectSpaceContextForTaskInStores<ProjectTaskRuntimeApi>(
      address,
      input.services?.projectSpaceApis?.local,
      runtimeApi()
    )
  const projectApi = (project: CloudProject) =>
    project.project_store === 'local' || project.task_provider === 'dingtalk_aitable'
      ? (input.services?.projectSpaceApis?.local ?? input.services?.deliveryApi)
      : (input.services?.projectSpaceApis?.cloud ?? input.services?.deliveryApi)
  const record = (
    address: RuntimeTaskAddress,
    project: CloudProject,
    item: CloudLoopItem | null
  ) => {
    const reference = projectSpaceRef(project)
    const identity = runtimeContextAddress(address)
    if (!rememberProjectSpaceTaskBinding(identity, reference)) return
    const change: ProjectSpaceTaskBindingChange = {
      task: identity,
      project: reference,
      type: 'bound',
      itemId: item?.id ?? null,
    }
    publication = change
    try {
      publishProjectSpaceTaskBindingChanged(change)
    } finally {
      publication = null
    }
  }
  const clearPending = (address = task()) => {
    const value = registry.get(address, input.paneKey)
    if (value) registry.clear(value)
    binding = null
    publish({ pendingCloudProject: null, pendingTodoItem: null })
  }
  const setPending = (project: CloudProject | null, item: CloudLoopItem | null) => {
    const old = registry.get(task(), input.paneKey)
    if (old) registry.clear(old)
    if (project)
      registry.store({ paneKey: input.paneKey, project, item, target: null, description: '' })
    binding = null
    publish({ pendingCloudProject: project, pendingTodoItem: item })
  }
  const apply = (
    address: RuntimeTaskAddress,
    project: CloudProject,
    item: CloudLoopItem | null,
    execution?: RuntimeTaskAddress | null
  ) => {
    record(address, project, item)
    publish({
      boundCloudProject: project,
      boundCloudItem: item,
      replacingIssue: false,
      contextAvailabilityError: null,
      deliveryItem: item ? cloudItemAsLocalWorkItem(item, runtimeContextAddress(address)) : null,
      ...(execution !== undefined ? { boundRuntimeTaskAddress: execution } : {}),
    })
  }
  const contextLoadError = () => input.t('workbench.cloud_project_context_load_failed')
  const clearBound = (contextAvailabilityError?: string) =>
    publish({
      ...(contextAvailabilityError && { todoBindingError: null, contextAvailabilityError }),
      boundCloudProject: null,
      boundCloudItem: null,
      replacingIssue: false,
      boundRuntimeTaskAddress: null,
      deliveryItem: null,
    })
  const resolve = async (retry = false) => {
    const address = task()
    const scope = contextIdentity(address)
    const revision = ++lookupRevision
    const valid = () => current(scope) && revision === lookupRevision && input.active
    if (address && isRestoringLocalIssue(address)) return clearBound()
    if (!address || !input.active || input.runtimeTaskCreationPending) return
    if (needsLocalRestoration(address)) {
      const message = input.t('workbench.cloud_project_restore_failed')
      if (!retry) return clearBound(message)
      publish({ contextAvailabilityError: null })
      try {
        await retryLocalRestoration(address, input.services?.projectSpaceApis?.local)
        if (!valid()) return
      } catch {
        if (valid()) clearBound(message)
        return
      }
    }
    publish({ contextAvailabilityError: null })
    if (!contextApis().length && !address.projectSession && !projectSpaceForRuntimeTask(address)) {
      try {
        const items = await hydrateLocalWorkItems(input.userId)
        if (valid())
          publish({
            boundCloudProject: null,
            boundCloudItem: null,
            replacingIssue: false,
            deliveryItem:
              items.find(item =>
                item.runtimeRefs.some(ref => runtimeTaskKey(ref) === runtimeTaskKey(address))
              ) ?? null,
          })
      } catch {
        if (valid()) clearBound()
      }
      return
    }
    const started = performance.now()
    try {
      let context: Awaited<ReturnType<ProjectTaskRuntimeApi['findCloudContextForTask']>> | undefined
      for (let attempt = 0; attempt <= 50; attempt++) {
        if (!valid()) return
        try {
          context = await find(runtimeTaskAddressForBinding(address, task(), input.devices))
          break
        } catch (error) {
          if (
            retry ||
            attempt === 50 ||
            error instanceof ProjectSpaceTaskContextUnavailableError ||
            !valid() ||
            (!registry.has(address) && !isIncompleteProjectSpaceTaskContextLookup(error))
          )
            throw error
          await new Promise(done => setTimeout(done, 100))
        }
      }
      if (!context) return
      logRuntimeTaskCreateStage('project-space-context-resolved', {
        taskId: address.taskId,
        deviceId: address.deviceId,
        projectId: context.project.id,
        itemId: context.loop_item?.id ?? null,
        elapsedMs: Math.round(performance.now() - started),
        applied: valid(),
      })
      if (!valid()) return
      apply(
        address,
        context.project,
        context.loop_item,
        executionAddressFromContext(task() ?? address, context)
      )
      if (registry.has(address)) clearPending(address)
    } catch (error) {
      if (!valid()) return
      if (snapshot.replacingIssue) clearBound()
      if (
        error instanceof ProjectSpaceTaskContextUnavailableError ||
        isIncompleteProjectSpaceTaskContextLookup(error)
      )
        publish({
          contextAvailabilityError: contextLoadError(),
        })
      logRuntimeTaskCreateStage(
        'project-space-context-failed',
        {
          taskId: address.taskId,
          deviceId: address.deviceId,
          error: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
          elapsedMs: Math.round(performance.now() - started),
          causes:
            error instanceof AggregateError
              ? error.errors.map(cause =>
                  cause instanceof Error
                    ? { message: cause.message, stack: cause.stack }
                    : { message: String(cause) }
                )
              : undefined,
        },
        'warn'
      )
    }
  }
  const bindProjectTask = (
    value: PendingTodoBinding,
    address: RuntimeTaskAddress,
    frame: CloudProjectContextObservation,
    taskTitle?: string | null
  ) => {
    const project = value.project
    if (
      address.projectSession &&
      (project.project_store !== 'backend' ||
        String(project.id) !== String(address.projectSession.projectId) ||
        (value.item && String(value.item.id) !== String(address.projectSession.issueId)))
    )
      return
    const api = projectTaskRuntimeApiForProject(frame.services, project)
    if (!api || (isDefaultWorkItemProject(project) && !value.item)) return
    const title =
      taskTitle ||
      truncateRuntimeTaskTitle(value.description) ||
      frame.t('workbench.untitled_task', '未命名任务')
    return registry.bind(value, address, api, title)
  }
  const bindPendingTask = (
    value: PendingTodoBinding,
    address: RuntimeTaskAddress,
    frame: CloudProjectContextObservation,
    taskTitle?: string | null,
    onError?: (error: unknown) => void
  ) => {
    const request = bindProjectTask(value, address, frame, taskTitle)
    if (!request) return
    void request.catch(cause => {
      if (registry.get(address, value.paneKey) !== value) return
      registry.clear(value)
      if (onError) onError(cause)
      else
        registry.setBindingError(
          runtimeTaskKey(address),
          cause instanceof Error
            ? cause.message
            : frame.t('workbench.cloud_project_bind_failed', '关联项目空间失败')
        )
    })
    return request
  }
  const bindPending = () => {
    const address = task()
    const value = registry.get(address, input.paneKey)
    if (
      !address ||
      input.runtimeTaskCreationPending ||
      !value?.target ||
      runtimeTaskKey(value.target) !== runtimeTaskKey(address) ||
      value === binding
    )
      return
    const request = bindPendingTask(
      value,
      runtimeTaskAddressForBinding(address, task(), input.devices),
      input,
      input.runtimeTaskTitle
    )
    if (request) binding = value
  }
  const autoJoin = () => {
    const key = `${input.paneKey}:${input.currentProjectId ?? 'none'}`
    const address = task()
    const deferred = address ? registry.getDeferredAutoJoin(address) : pendingAutoJoin
    if (
      snapshot.pendingCloudProject ||
      snapshot.dismissedDefaultCloudProjectKey === key ||
      (address && (!deferred || input.runtimeTaskCreationPending))
    )
      return
    const project = deferred
      ? findDefaultProject(input.projectCatalog, deferred.projectSpace)
      : defaultWorkbenchCloudProject(input, snapshot)
    if (!project) {
      if (!address || !deferred) return
      const store = deferred.projectSpace?.projectStore
      if (store ? !input.catalogCompleteByStore[store] : !input.projectCatalog.complete) return
      const failures = store
        ? input.catalogFailuresByStore[store]
        : [...input.projectCatalog.failed.values()]
      if (failures.length) {
        const reported = (deferred.reportedCatalogFailures ??= new WeakSet<object>())
        const unreported = failures.filter(failure => !reported.has(failure))
        if (unreported.length) {
          unreported.forEach(failure => reported.add(failure))
          deferred.catalogError = contextLoadError()
          if (deferred.target)
            registry.setBindingError(runtimeTaskKey(deferred.target), deferred.catalogError)
          for (const taskKey of deferred.parallelTracking.keys())
            registry.setBindingError(taskKey, deferred.catalogError)
        }
        return
      }
    }
    const selected = project
      ? {
          paneKey: input.paneKey,
          project,
          item: null,
          target: deferred?.target ?? null,
          description: deferred?.description ?? '',
        }
      : null
    if (selected && (!address || selected.target)) registry.store(selected)
    if (deferred) {
      deferred.binding = selected
      if (!selected && deferred.projectSpace)
        deferred.error = new Error(
          input.t('workbench.cloud_project_bind_failed', '关联项目空间失败')
        )
      if (deferred.observerTaskKey)
        registry.clearDeferredAutoJoin(deferred.observerTaskKey, deferred)
      if (deferred.target) {
        const taskKey = runtimeTaskKey(deferred.target)
        registry.setBindingError(taskKey, deferred.error?.message ?? null)
      }
      for (const [taskKey, tracking] of deferred.parallelTracking) {
        registry.clearDeferredAutoJoin(taskKey, deferred)
        registry.setBindingError(taskKey, null)
        if (selected) tracking.bind(selected)
        else if (deferred.error) tracking.onError(deferred.error)
      }
      deferred.parallelTracking.clear()
    }
    pendingAutoJoin = null
    if (selected && (!address || (selected.target && matches(selected.target))))
      publish({ pendingCloudProject: project, pendingTodoItem: null })
    else if (selected?.target) {
      // Secondary tasks are registered only after the primary launch has settled.
      bindPendingTask(selected, selected.target, input)
    }
  }
  const mentions = () => {
    if (snapshot.replacingIssue) return
    const project = task() ? snapshot.boundCloudProject : snapshot.pendingCloudProject
    const item = task() ? snapshot.boundCloudItem : snapshot.pendingTodoItem
    const api = project ? projectApi(project) : undefined
    const scope = workbenchCloudMentionScope(project, item)
    const keys = [scope, api, input.t]
    if (mentionKeys && keys.every((value, index) => value === mentionKeys![index])) return
    mentionKeys = keys
    const revision = ++mentionRevision
    if (!project || !api || !scope) return
    void loadWorkbenchCloudMentions(project, item, api, input.t)
      .then(candidates => {
        if (listeners.size && revision === mentionRevision)
          publish({ mentions: { scope, candidates } })
      })
      .catch(() => {
        if (listeners.size && revision === mentionRevision) publish({ mentions: null })
      })
  }
  const observe = () => {
    const scope = contextIdentity(task())
    if (scope !== snapshot.taskScope) {
      lookupRevision++
      dialogRevision++
      binding = null
      const pending = registry.get(task(), input.paneKey)
      publish({
        taskScope: scope,
        taskBoardAssociation: null,
        deliveryDialogOpen: false,
        todoBindingError: null,
        boundCloudProject: null,
        boundCloudItem: null,
        replacingIssue: false,
        boundRuntimeTaskAddress: null,
        deliveryItem: null,
        contextAvailabilityError: null,
        pendingCloudProject: pending?.project ?? null,
        pendingTodoItem: pending?.item ?? null,
      })
    }
    const keys = [input.active, scope, task()?.deviceId, input.runtimeTaskCreationPending, input.t]
    if (!lookupKeys || keys.some((value, index) => value !== lookupKeys![index])) {
      lookupKeys = keys
      void resolve()
    }
    autoJoin()
    bindPending()
    mentions()
  }
  const openBound = (preferExecution: boolean) => {
    if (!listeners.size) return
    const project = snapshot.boundCloudProject,
      item = snapshot.boundCloudItem,
      address = task()
    const boundTarget =
      snapshot.taskScope === contextIdentity(address) &&
      project &&
      item &&
      item.cloud_project_id === project.id
        ? { ref: projectSpaceRef(project), itemId: item.id }
        : null
    // Explicit execution views can return to their source before context loads.
    // The destination still checks current access.
    const execution = address?.issueExecution
    const executionTarget: { ref: RuntimeProjectSpaceRef; itemId: string } | null = execution
      ? {
          ref: {
            projectId: execution.projectId,
            projectStore: address?.projectSession ? 'backend' : 'local',
          },
          itemId: execution.issueId,
        }
      : null
    const target = preferExecution
      ? (executionTarget ?? boundTarget)
      : (boundTarget ?? executionTarget)
    if (!target?.itemId) return
    const { ref, itemId } = target
    const route = projectSpaceContentRoute(ref, itemId)
    const options = {
      contentRoute: route,
      ...(project && sameProjectSpace(ref, projectSpaceRef(project))
        ? { title: project.name }
        : {}),
    }
    const tabs = input.readTabs?.()
    if (!tabs) {
      navigateTo(route)
      return
    }
    const board = tabs.tabs.find(
      tab =>
        tab.kind === 'board' && !tab.fixed && projectSpaceRouteMatchesProject(tab.contentRoute, ref)
    )
    if (board) tabs.selectTab(board.id, options)
    else tabs.openTab('board', options)
  }

  const associate = async (item: CloudLoopItem | null) => {
    if (!listeners.size) return
    const association = snapshot.taskBoardAssociation
    if (
      !association ||
      association.pending ||
      association.taskKey !== (task() ? runtimeTaskKey(task()!) : null)
    )
      return
    const { project } = association,
      address = task()
    if (!address) {
      setPending(project, item)
      publish({
        taskBoardAssociation: null,
        cloudActionNotice: item
          ? input.t('workbench.task_board_association_pending_existing', { title: item.title })
          : input.t('workbench.task_board_association_pending_new', { name: project.name }),
      })
      return
    }
    const api = projectTaskRuntimeApiForProject(input.services, project)
    if (!api) return
    const scope = contextIdentity(address)
    const revision = dialogRevision
    const title =
      input.runtimeTaskTitle ||
      truncateRuntimeTaskTitle(input.runtimeTaskDescription) ||
      input.t('workbench.untitled_task', '未命名任务')
    publish({ taskBoardAssociation: { ...association, pending: true }, todoBindingError: null })
    try {
      await registry.bindExplicit(
        {
          paneKey: input.paneKey,
          project,
          item,
          target: address,
          description: input.runtimeTaskDescription ?? '',
        },
        runtimeTaskAddressForBinding(address, task(), input.devices),
        api,
        title
      )
      if (!current(scope) || revision !== dialogRevision) return
      publish({
        taskBoardAssociation: null,
        cloudActionNotice: input.t('workbench.task_board_association_success', {
          name: project.name,
        }),
      })
    } catch (cause) {
      const currentAssociation = snapshot.taskBoardAssociation
      if (current(scope) && revision === dialogRevision && currentAssociation)
        publish({
          taskBoardAssociation: { ...currentAssociation, pending: false },
          todoBindingError:
            cause instanceof Error
              ? cause.message
              : input.t('workbench.cloud_project_bind_failed', '关联项目空间失败'),
        })
    }
  }
  const prepare = (description: string): CloudSubmissionContext => {
    const address = task(),
      scope = contextIdentity(address),
      frame = input
    if (!current(scope)) throw new Error('Project-space submission context changed')
    let project = address ? snapshot.boundCloudProject : snapshot.pendingCloudProject
    let item = address ? snapshot.boundCloudItem : snapshot.pendingTodoItem
    const selectionKey = `${frame.paneKey}:${frame.currentProjectId ?? 'none'}`
    if (!address && !project) project = defaultWorkbenchCloudProject(input, snapshot)
    if (!project) item = null
    if (!address) {
      setPending(project, item)
      pendingAutoJoin =
        !project &&
        (frame.defaultProjectSpace ||
          !frame.projectCatalog.complete ||
          frame.projectCatalog.failed.size > 0) &&
        snapshot.dismissedDefaultCloudProjectKey !== selectionKey &&
        contextApis().length
          ? {
              target: null,
              description,
              projectSpace: frame.defaultProjectSpace,
              parallelTracking: new Map(),
            }
          : null
    }
    let preparedBinding = registry.get(address, frame.paneKey)
    if (preparedBinding)
      preparedBinding = registry.store({ ...preparedBinding, description }, preparedBinding)
    const lateDefault = pendingAutoJoin
    let createdBinding: PendingTodoBinding | null = null
    let abandoned = false
    const awaitingDefault = (pending: PendingAutoJoinResolution) =>
      pending.binding === undefined &&
      (pendingAutoJoin === pending ||
        pending.target !== null ||
        pending.primaryBindingCancelled === true)
    const hasContext = projectHasModelContext(project, item)
    const selectedReference = hasContext && project ? projectSpaceRef(project) : undefined
    const session = address?.projectSession
    const knownReference = session
      ? { projectStore: 'backend' as const, projectId: session.projectId }
      : address
        ? projectSpaceForRuntimeTask(address)
        : undefined
    const reference =
      !session && knownReference?.projectId === DEFAULT_WORK_ITEM_PROJECT_ID
        ? (selectedReference ?? knownReference)
        : (knownReference ?? selectedReference)
    const itemId =
      session?.issueId ??
      (sameProjectSpace(reference, selectedReference) ? (item?.id ?? null) : null)
    const issueExecution = address?.issueExecution
    // Only untouched automatic projections carry an explicit false context flag.
    const implicitMyTasksProjection =
      reference?.projectStore === 'local' &&
      reference.projectId === DEFAULT_WORK_ITEM_PROJECT_ID &&
      (!item || item.id !== itemId || item.has_additional_context === false) &&
      !(issueExecution?.projectId === reference.projectId && issueExecution.issueId === itemId)
    return {
      additionalContext: implicitMyTasksProjection
        ? undefined
        : cloudProjectAdditionalContext(reference, itemId),
      cloudProjectId: reference?.projectStore === 'backend' ? reference.projectId : undefined,
      origin:
        reference && itemId && !(project && isDefaultWorkItemProject(project))
          ? {
              type: 'board_task',
              projectStore: reference.projectStore,
              cloudProjectId: reference.projectId,
              loopItemId: itemId,
            }
          : undefined,
      onParallelTaskReady(address, onError) {
        if (isRuntimeConversationArchived(address)) return
        const track = (selected: PendingTodoBinding) => {
          if (isRuntimeConversationArchived(address)) return
          const parallelBinding = registry.store({ ...selected, target: address, description })
          if (!bindPendingTask(parallelBinding, address, frame, null, onError))
            registry.clear(parallelBinding)
        }
        const selected = preparedBinding ?? lateDefault?.binding
        if (selected) track(selected)
        else if (lateDefault?.error) onError(lateDefault.error)
        else if (lateDefault && awaitingDefault(lateDefault)) {
          lateDefault.parallelTracking.set(runtimeTaskKey(address), { bind: track, onError })
          registry.storeDeferredAutoJoin(address, lateDefault)
          if (lateDefault.catalogError)
            registry.setBindingError(runtimeTaskKey(address), lateDefault.catalogError)
        }
      },
      onRuntimeTaskCreationAbandoned(address) {
        if (createdBinding && registry.get(address, frame.paneKey) === createdBinding)
          registry.clear(createdBinding)
        abandoned = true
        if (lateDefault && registry.getDeferredAutoJoin(address) === lateDefault)
          registry.discardDeferredAutoJoin(address)
      },
      onRuntimeTaskSubmissionRestored() {
        if (createdBinding) registry.restore(createdBinding)
      },
      onRuntimeTaskCreated(address) {
        const selected = preparedBinding ?? lateDefault?.binding
        if (
          selected &&
          (registry.get(null, frame.paneKey) === selected ||
            registry.get(address, frame.paneKey) === selected ||
            // A repeated launch still belongs to the project it was sent with.
            (abandoned && !registry.get(address, frame.paneKey)))
        )
          createdBinding = registry.store({ ...selected, target: address }, selected)
        if (
          lateDefault &&
          !selected &&
          !lateDefault.primaryBindingCancelled &&
          awaitingDefault(lateDefault)
        ) {
          // The runtime task uses a different context source from the blank pane.
          if (lateDefault.observerTaskKey)
            registry.clearDeferredAutoJoin(lateDefault.observerTaskKey, lateDefault)
          lateDefault.target = address
          lateDefault.observerTaskKey = runtimeTaskKey(address)
          registry.storeDeferredAutoJoin(address, lateDefault)
          if (pendingAutoJoin === lateDefault) pendingAutoJoin = null
        }
        if (matches(address) && current(contextIdentity(task()))) {
          autoJoin()
          bindPending()
        }
      },
    }
  }
  return {
    getSnapshot: () => snapshot,
    projectSpaceApiFor: projectApi,
    prepareSubmission: prepare,
    openBoundProjectSpaceTask: () => openBound(false),
    openIssueExecutionSource: () => openBound(true),
    finishDelivery() {
      publish({ deliveryDialogOpen: false })
      openBound(false)
    },
    openDelivery() {
      if (
        snapshot.deliveryItem &&
        task() &&
        snapshot.deliveryItem.runtimeRefs.some(
          ref => runtimeTaskKey(ref) === runtimeTaskKey(task()!)
        )
      ) {
        if (!snapshot.deliveryDialogOpen) track('delivery_dialog_opened', {})
        publish({ deliveryDialogOpen: true })
      }
    },
    closeDeliveryDialog() {
      publish({ deliveryDialogOpen: false })
    },
    clearCloudActionNotice() {
      publish({ cloudActionNotice: null })
    },
    clearTodoBindingError() {
      const address = task()
      if (address) registry.setBindingError(runtimeTaskKey(address), null)
      publish({ todoBindingError: null })
    },
    clearContextAvailabilityError() {
      publish({ contextAvailabilityError: null })
    },
    retryProjectSpaceContext() {
      if (
        snapshot.contextAvailabilityError &&
        current(snapshot.taskScope) &&
        input.active &&
        !input.runtimeTaskCreationPending
      )
        void resolve(true)
    },
    clearPendingProjectContext() {
      pendingAutoJoin = null
      publish({
        dismissedDefaultCloudProjectKey: `${input.paneKey}:${input.currentProjectId ?? 'none'}`,
      })
      setPending(null, null)
    },
    handleTodoBound(project: CloudProject | null, item: CloudLoopItem | null) {
      if (!task()) {
        setPending(project, item)
        return
      }
      lookupRevision++
      publish({
        boundCloudProject: project,
        boundCloudItem: item,
        replacingIssue: false,
        deliveryItem: item ? cloudItemAsLocalWorkItem(item, runtimeContextAddress(task()!)) : null,
      })
    },
    handleSelectCloudProject(project: CloudProject) {
      if (!listeners.size) return
      publish({ dismissedDefaultCloudProjectKey: null })
      if (isDefaultWorkItemProject(project)) {
        if (!task()) setPending(project, null)
        return
      }
      const api = projectApi(project)
      if (!api) return
      const revision = ++dialogRevision
      const associationTaskKey = task() ? runtimeTaskKey(task()!) : null
      publish({
        taskBoardAssociation: {
          taskKey: associationTaskKey,
          project,
          items: [],
          loading: true,
          pending: false,
        },
      })
      void api
        .listLoopItems(project.id)
        .then(response => {
          if (
            listeners.size &&
            revision === dialogRevision &&
            snapshot.taskBoardAssociation?.project === project &&
            snapshot.taskBoardAssociation.taskKey === associationTaskKey
          )
            publish({
              taskBoardAssociation: {
                ...snapshot.taskBoardAssociation,
                items: response.items,
                loading: false,
              },
            })
        })
        .catch(cause => {
          if (
            listeners.size &&
            revision === dialogRevision &&
            snapshot.taskBoardAssociation?.project === project
          )
            publish({
              taskBoardAssociation: { ...snapshot.taskBoardAssociation, loading: false },
              todoBindingError:
                cause instanceof Error
                  ? cause.message
                  : input.t('workbench.task_board_items_load_failed', '加载看板任务失败'),
            })
        })
    },
    closeTaskBoardAssociation() {
      if (!snapshot.taskBoardAssociation?.pending) {
        dialogRevision++
        publish({ taskBoardAssociation: null })
      }
    },
    associateRuntimeTaskWithNewItem() {
      void associate(null)
    },
    associateRuntimeTaskWithExistingItem(item: CloudLoopItem) {
      void associate(item)
    },
    removeCloudProjectContext() {
      if (!listeners.size || snapshot.replacingIssue) return
      const address = task(),
        project = snapshot.boundCloudProject
      if (!address) {
        pendingAutoJoin = null
        publish({
          dismissedDefaultCloudProjectKey: `${input.paneKey}:${input.currentProjectId ?? 'none'}`,
        })
        setPending(null, null)
        return
      }
      if (!project) return
      const api = projectTaskRuntimeApiForProject(input.services, project)
      if (!api) return
      const scope = contextIdentity(address)
      // A delayed second click must not remove the next Issue.
      const itemId = snapshot.boundCloudItem?.id
      const local = input.services?.projectSpaceApis?.local
      void unlinkProjectTaskContext(api, local, address, projectSpaceRef(project), itemId).catch(
        cause => {
          if (current(scope) && !isUncertainUnlink(cause))
            publish({
              todoBindingError:
                cause instanceof Error
                  ? cause.message
                  : input.t('workbench.cloud_project_unbind_failed', '从工作空间移除失败'),
            })
        }
      )
    },
    subscribe(next: CloudProjectContextObservation, listener: () => void) {
      input = next
      listeners.add(listener)
      if (!releases.length) {
        releases.push(
          registry.subscribe(update => {
            if (!listeners.size || !matches(update.task)) return
            registry.confirmBound(update)

            lookupRevision++
            apply(update.task, update.project, update.item)
            clearPending(update.task)
            void resolve()
          }),
          registry.subscribeRestored(({ paneKey, project, item }) => {
            if (!task() && paneKey === input.paneKey)
              publish({ pendingCloudProject: project, pendingTodoItem: item })
          }),
          subscribeProjectSpaceTaskContextChanged(
            ({ task: address, manualRetry }) => {
              if (matches(address)) void resolve(manualRetry)
            },
            (address, reason) => {
              if (!matches(address)) return
              lookupRevision++
              clearBound(reason === 'uncertain' ? contextLoadError() : undefined)
            }
          ),
          subscribeProjectSpaceTaskBindingChanged(change => {
            if (
              change === publication ||
              change === registry.getPublication() ||
              !matches(change.task)
            )
              return

            if (change.restorationFailed) {
              lookupRevision++
              clearBound(input.t('workbench.cloud_project_restore_failed'))
              return
            }
            const effect = projectTaskBindingEffect(change, snapshot)
            if (effect === 'clear') clearBound()
            if (effect === 'replace') {
              publish({ replacingIssue: true, boundCloudItem: null, deliveryItem: null })
            }
            void resolve()
          })
        )
      }
      observe()
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size) return
          lookupRevision++
          mentionRevision++
          dialogRevision++
          lookupKeys = undefined
          mentionKeys = undefined
          releases.forEach(release => release())
          releases = []
        })
      }
    },
  }
}
