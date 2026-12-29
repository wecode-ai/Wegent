import {
  DEFAULT_WORK_ITEM_PROJECT_ID,
  isDefaultWorkItemProject,
  type CloudLoopItem,
  type CloudProject,
  type CloudTaskContext,
} from '@/api/deliveries'
import { canEditCollaborationIssue } from '@wegent/collaboration'
import { ApiError } from '@/api/http'
import { isUncertainUnlink, UncertainCloudUnlink } from '@/api/cloudTaskUnlink'
import { DshExecutorTransportError } from '@/api/dsh/executorTransport'
import {
  ProjectSpaceTaskContextIncompleteError,
  type ProjectTaskRuntimeApi,
  type CheckTaskBinding,
} from '@/features/workbench/projectTaskTracking'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { RuntimeProjectSpaceRef, RuntimeTaskAddress } from '@/types/api'

import {
  UnlinkQueue,
  cancelPendingUnlinks,
  clearedTaskSelections,
  setSelectionCleared,
  isSelectionCleared,
  selectionRevision,
  forgetSelectionRevision,
  pendingVerification,
  stageUnlink,
  forgetUnlink,
  pendingUnlinks,
  uncertainUnlinks,
  projectSpaceByRuntimeTask,
  runtimeTaskKey,
} from './projectTaskSelectionState'

export type ProjectSpaceApi = NonNullable<WorkbenchServices['deliveryApi']>
export interface ProjectSpaceTaskContextApi {
  findCloudContextForTask(
    task: RuntimeTaskAddress,
    check?: CheckTaskBinding
  ): Promise<{
    project: CloudProject
    linked_at?: string | null
    loop_item: CloudLoopItem | null
    modelSelection?: CloudTaskContext['modelSelection']
    executionContext?: CloudTaskContext['executionContext']
  }>
}
export interface ProjectSpaceTaskContextSource<TApi extends ProjectSpaceTaskContextApi> {
  api: TApi
  context: Awaited<ReturnType<ProjectSpaceTaskContextApi['findCloudContextForTask']>>
}
export type LocatedProjectSpace = CloudProject & {
  location: 'local' | 'cloud'
}

export interface ProjectSpaceOption {
  key: string
  project: CloudProject
  api: ProjectSpaceApi
}

export { isDefaultWorkItemProject }

export function canEditProjectSpaceIssue(issue: {
  can_edit?: boolean
  project_store?: 'local' | 'backend'
}): boolean {
  return issue.project_store === 'local' ? true : canEditCollaborationIssue(issue)
}

export function projectStoreLocation(
  projectStore: RuntimeProjectSpaceRef['projectStore']
): 'local' | 'cloud' {
  return projectStore === 'local' ? 'local' : 'cloud'
}

export interface ProjectSpaceTaskChange {
  manualRetry?: boolean
  task: RuntimeTaskAddress
  project: RuntimeProjectSpaceRef
}

export interface ProjectSpaceTaskBindingChange extends ProjectSpaceTaskChange {
  type: 'bound' | 'unbound'
  selectedProject?: RuntimeProjectSpaceRef
  itemId?: string | null
}

type InvalidateContext = (task: RuntimeTaskAddress) => void
const invalidationListeners = new Set<InvalidateContext>()
const projectSpaceTaskContextListeners = new Set<(change: ProjectSpaceTaskChange) => void>()
const projectSpaceTaskBindingListeners = new Set<(change: ProjectSpaceTaskBindingChange) => void>()

export function rememberProjectSpaceTaskBinding(
  task: RuntimeTaskAddress,
  project: RuntimeProjectSpaceRef
): boolean {
  const key = runtimeTaskKey(task)
  if (pendingUnlinks.has(key) || uncertainUnlinks.has(key)) return false
  if (sameProjectSpace(projectSpaceByRuntimeTask.get(key), project)) return false
  projectSpaceByRuntimeTask.set(key, project)
  return true
}

export function forgetProjectSpaceTaskBinding(
  task: RuntimeTaskAddress,
  project: RuntimeProjectSpaceRef
): boolean {
  const key = runtimeTaskKey(task)
  if (!sameProjectSpace(projectSpaceByRuntimeTask.get(key), project)) return false
  return projectSpaceByRuntimeTask.delete(key)
}

export function projectSpaceForRuntimeTask(
  task: RuntimeTaskAddress
): RuntimeProjectSpaceRef | undefined {
  return projectSpaceByRuntimeTask.get(runtimeTaskKey(task))
}

function rememberedUserProjectSpace(task: RuntimeTaskAddress | null) {
  const project = task ? projectSpaceForRuntimeTask(task) : undefined
  // The system Issue remains linked even when a user selects another project.
  return project?.projectId === DEFAULT_WORK_ITEM_PROJECT_ID ? undefined : project
}

export function projectSpaceTaskContextApisForTask<TApi extends ProjectSpaceTaskContextApi>(
  task: RuntimeTaskAddress | null,
  local: TApi | undefined,
  backend: TApi | undefined
): TApi[] {
  const store = task?.projectSession ? 'backend' : rememberedUserProjectSpace(task)?.projectStore
  const candidates =
    store === 'local' ? [local] : store === 'backend' ? [backend] : [local, backend]
  return candidates.filter(
    (api, index): api is TApi => Boolean(api) && candidates.indexOf(api) === index
  )
}

export class ProjectSpaceTaskContextUnavailableError extends Error {
  constructor(store: RuntimeProjectSpaceRef['projectStore']) {
    super(`Project-space task context API is unavailable for ${store}`)
    this.name = 'ProjectSpaceTaskContextUnavailableError'
  }
}

export class ProjectSpaceTaskContextLookupTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Project-space context lookup timed out after ${timeoutMs}ms`)
    this.name = 'ProjectSpaceTaskContextLookupTimeoutError'
  }
}

export function isIncompleteProjectSpaceTaskContextLookup(error: unknown): boolean {
  return (
    error instanceof ProjectSpaceTaskContextIncompleteError ||
    error instanceof ProjectSpaceTaskContextLookupTimeoutError ||
    (error instanceof AggregateError &&
      error.errors.some(isIncompleteProjectSpaceTaskContextLookup))
  )
}

function isMissingProjectTaskContext(error: unknown): boolean {
  if (error instanceof AggregateError)
    return error.errors.length > 0 && error.errors.every(isMissingProjectTaskContext)
  return (
    (error instanceof ApiError && error.status === 404) ||
    (error instanceof DshExecutorTransportError &&
      (error.code === 'not_found' || error.code === 'http_404'))
  )
}

async function findSelectionAfterClear(
  task: RuntimeTaskAddress,
  apis: ProjectSpaceTaskContextApi[],
  local: ProjectSpaceTaskContextApi | undefined
) {
  const stale = new Error('Task binding predates the cleared selection')
  const candidates: ProjectSpaceTaskContextApi[] = []
  for (const api of apis) {
    const newer = selectionRevision(task, api === local ? 'local' : 'backend')
    if (!newer) continue
    const check: CheckTaskBinding = (projectId, linkedAt) => {
      if (projectId === DEFAULT_WORK_ITEM_PROJECT_ID || !newer(linkedAt)) throw stale
    }
    candidates.push({
      async findCloudContextForTask(address: RuntimeTaskAddress) {
        // Adapters can reject a stale binding before fetching Issue details.
        const context = await api.findCloudContextForTask(address, check)
        check(context.project.id, context.linked_at)
        return context
      },
    })
  }
  if (!candidates.length) return null
  try {
    return await findProjectSpaceContextForTask(candidates, task, 5_000, {
      waitForLateResult: false,
    })
  } catch (error) {
    if (
      error instanceof AggregateError &&
      error.errors.every(reason => reason === stale || isMissingProjectTaskContext(reason))
    )
      return null
    throw new ProjectSpaceTaskContextIncompleteError('Could not confirm the cleared selection', {
      cause: error,
    })
  }
}

export async function findProjectSpaceContextForTaskInStores<
  TApi extends ProjectSpaceTaskContextApi,
>(
  task: RuntimeTaskAddress,
  local: TApi | undefined,
  backend: TApi | undefined
): Promise<Awaited<ReturnType<ProjectSpaceTaskContextApi['findCloudContextForTask']>> | null> {
  if (isSelectionCleared(task)) {
    return findSelectionAfterClear(
      task,
      projectSpaceTaskContextApisForTask(null, local, backend),
      local
    )
  }
  const expected = task.projectSession ? undefined : rememberedUserProjectSpace(task)
  const store = task.projectSession ? 'backend' : expected?.projectStore
  const apis = projectSpaceTaskContextApisForTask(task, local, backend)
  if (store && apis.length === 0) throw new ProjectSpaceTaskContextUnavailableError(store)
  let context: Awaited<ReturnType<ProjectSpaceTaskContextApi['findCloudContextForTask']>>
  try {
    context = await findProjectSpaceContextForTask(apis, task, 5_000, { waitForLateResult: false })
  } catch (error) {
    if (
      !expected ||
      !isMissingProjectTaskContext(error) ||
      !forgetProjectSpaceTaskBinding(task, expected)
    )
      throw error
    return findProjectSpaceContextForTask(
      projectSpaceTaskContextApisForTask(null, local, backend),
      task,
      5_000,
      { waitForLateResult: false }
    )
  }
  if (
    !expected ||
    sameProjectSpace(expected, projectSpaceRef(context.project)) ||
    !forgetProjectSpaceTaskBinding(task, expected)
  )
    return context
  return findProjectSpaceContextForTask(
    projectSpaceTaskContextApisForTask(null, local, backend),
    task,
    5_000,
    { waitForLateResult: false }
  )
}

export function reconcileProjectSpaceTaskBindings(
  project: RuntimeProjectSpaceRef,
  tasks: readonly RuntimeTaskAddress[]
): boolean {
  const snapshotTaskKeys = new Set(tasks.map(runtimeTaskKey))
  let changed = false

  for (const [key, mappedProject] of projectSpaceByRuntimeTask) {
    if (!sameProjectSpace(mappedProject, project) || snapshotTaskKeys.has(key)) continue
    projectSpaceByRuntimeTask.delete(key)
    changed = true
  }

  for (const task of tasks) {
    const key = runtimeTaskKey(task)
    if (!clearedTaskSelections.has(key) && !projectSpaceByRuntimeTask.has(key))
      changed = rememberProjectSpaceTaskBinding(task, project) || changed
  }

  return changed
}

export function publishProjectSpaceTaskContextChanged(change: ProjectSpaceTaskChange) {
  cancelPendingUnlinks(runtimeTaskKey(change.task))
  forgetUnlink(runtimeTaskKey(change.task))
  if (!change.manualRetry || !isSelectionCleared(change.task)) {
    setSelectionCleared(runtimeTaskKey(change.task), false)
    rememberProjectSpaceTaskBinding(change.task, change.project)
  }
  for (const listener of projectSpaceTaskContextListeners) listener(change)
}

export function subscribeProjectSpaceTaskContextChanged(
  listener: (change: ProjectSpaceTaskChange) => void,
  invalidate?: InvalidateContext
) {
  projectSpaceTaskContextListeners.add(listener)
  if (invalidate) invalidationListeners.add(invalidate)
  return () => {
    projectSpaceTaskContextListeners.delete(listener)
    if (invalidate) invalidationListeners.delete(invalidate)
  }
}

export function needsCloudUnlinkVerification(task: RuntimeTaskAddress) {
  try {
    return Boolean(pendingVerification(runtimeTaskKey(task)))
  } catch (error) {
    // Keep the pane unbound until the pending target can be verified.
    console.warn('[Wework] Cannot load pending unlink', error)
    return true
  }
}

export async function verifyCloudUnlink(task: RuntimeTaskAddress, api?: ProjectTaskRuntimeApi) {
  const key = runtimeTaskKey(task)
  const pending = pendingVerification(key)
  if (!pending) return
  if (pending.retry) return pending.retry
  const recover = async () => {
    const verification = api?.verifyCloudSelection
      ? api.verifyCloudSelection(task)
      : pending.uncertain?.verify()
    if (!verification) throw new ProjectSpaceTaskContextUnavailableError('backend')
    const surviving = await verification
    if (uncertainUnlinks.get(key) !== pending) return
    if (surviving) {
      publishProjectSpaceTaskContextChanged({
        task,
        manualRetry: true,
        project: { projectId: surviving, projectStore: 'backend' },
      })
    } else {
      applyBindingChange({
        type: 'unbound',
        task,
        project: pending.project,
        itemId: pending.itemId,
      })
    }
  }
  pending.retry = recover().finally(() => {
    pending.retry = undefined
  })
  return pending.retry
}

export function unlinkProjectTaskContext(
  api: ProjectTaskRuntimeApi,
  task: RuntimeTaskAddress,
  project: RuntimeProjectSpaceRef,
  itemId?: string
) {
  const key = runtimeTaskKey(task)
  if (project.projectStore === 'backend' && needsCloudUnlinkVerification(task))
    return Promise.reject(
      uncertainUnlinks.get(key)?.uncertain ?? new Error('Verify the previous cloud unlink first')
    )
  const target = JSON.stringify([project.projectStore, project.projectId, itemId])
  let queue = pendingUnlinks.get(key)
  if (!queue) {
    queue = new UnlinkQueue()
    pendingUnlinks.set(key, queue)
  }
  const existing = queue.requests.get(target)
  if (existing) return existing
  const current = () => pendingUnlinks.get(key) === queue
  const change = { type: 'unbound', task, project, itemId } as const
  const remove = async () => {
    if (queue.failure) throw queue.failure
    if (!current()) return
    const issue = itemId ? { itemId, projectId: project.projectId } : undefined
    if (project.projectStore === 'backend') stageUnlink(key, project.projectId, itemId)
    const surviving = await api.unbindCloudContext(task, issue).catch(error => {
      if (current() && isUncertainUnlink(error)) {
        queue.failure = error
        if (error instanceof UncertainCloudUnlink)
          uncertainUnlinks.set(key, { uncertain: error, project, itemId })
        pendingUnlinks.delete(key)
        for (const listener of invalidationListeners) listener(task)
      } else if (current() && project.projectStore === 'backend') forgetUnlink(key)
      throw error
    })
    if (!current()) return
    const selectedProject = surviving
      ? { projectId: surviving, projectStore: project.projectStore }
      : undefined
    applyBindingChange({ ...change, selectedProject })
  }
  // A failed request must not prevent the next independently targeted removal.
  const start = queue.tail ? queue.tail.then(remove, remove) : remove()
  const request = Promise.race([start, queue.cancelled]).finally(() => {
    queue.requests.delete(target)
    if (current() && !queue.requests.size) pendingUnlinks.delete(key)
  })
  queue.requests.set(target, request)
  queue.tail = request
  return request
}

export function publishProjectSpaceTaskBindingChanged(
  change: ProjectSpaceTaskBindingChange,
  source: 'write' | 'lookup' = 'write'
) {
  // Only a selection confirmed outside this queue can supersede queued receipts.
  const key = runtimeTaskKey(change.task)
  if (source === 'write' && change.type === 'bound')
    forgetSelectionRevision(key, change.project.projectStore)
  cancelPendingUnlinks(key)
  applyBindingChange(change)
}

function applyBindingChange(change: ProjectSpaceTaskBindingChange) {
  const key = runtimeTaskKey(change.task)
  forgetUnlink(key)
  const selected = change.type === 'bound' ? change.project : change.selectedProject
  if (selected) {
    // A surviving cloud link may predate a local clear. Let the context
    // lookup verify its linked_at before accepting an unlink receipt.
    if (change.type === 'bound' || !isSelectionCleared(change.task)) {
      setSelectionCleared(key, false)
      projectSpaceByRuntimeTask.set(key, selected)
    }
  } else if (
    !projectSpaceByRuntimeTask.has(key) ||
    sameProjectSpace(projectSpaceByRuntimeTask.get(key), change.project)
  ) {
    projectSpaceByRuntimeTask.delete(key)
    setSelectionCleared(key, true)
  }
  for (const listener of projectSpaceTaskBindingListeners) listener(change)
}

export function projectTaskBindingEffect(
  change: ProjectSpaceTaskBindingChange,
  {
    boundCloudProject: project,
    boundCloudItem: item,
    replacingIssue,
  }: {
    boundCloudProject: CloudProject | null
    boundCloudItem: CloudLoopItem | null
    replacingIssue: boolean
  }
): 'clear' | 'replace' | 'refresh' | 'unbound' | 'ignore' {
  if (!project) return change.type === 'unbound' && !change.selectedProject ? 'unbound' : 'refresh'
  const matches = sameProjectSpace(projectSpaceRef(project), change.project)
  const itemChanged = change.itemId !== undefined && change.itemId !== (item?.id ?? null)
  if (change.type === 'unbound') {
    // A committed removal without a current selection is final. Re-reading
    // either store here can reattach an older Issue or a stale replica row.
    if (!change.selectedProject)
      return replacingIssue || (matches && (!change.itemId || !itemChanged)) ? 'unbound' : 'ignore'
    if (!matches) return 'refresh'
    if (!change.itemId) return 'clear'
    return itemChanged ? 'refresh' : 'replace'
  }
  return (matches ? itemChanged : change.project.projectId !== DEFAULT_WORK_ITEM_PROJECT_ID)
    ? 'clear'
    : 'refresh'
}

export function subscribeProjectSpaceTaskBindingChanged(
  listener: (change: ProjectSpaceTaskBindingChange) => void
) {
  projectSpaceTaskBindingListeners.add(listener)
  return () => {
    projectSpaceTaskBindingListeners.delete(listener)
  }
}

export function projectSpaceRef(project: CloudProject): RuntimeProjectSpaceRef {
  return {
    projectStore: project.project_store,
    projectId: project.id,
  }
}

export function projectSpaceKey(ref: RuntimeProjectSpaceRef): string {
  return `${ref.projectStore}:${ref.projectId}`
}

export function projectKey(project: Pick<CloudProject, 'id' | 'project_store'>): string {
  return projectSpaceKey({
    projectStore: project.project_store,
    projectId: project.id,
  })
}

export function sameProjectSpace(
  left: RuntimeProjectSpaceRef | null | undefined,
  right: RuntimeProjectSpaceRef | null | undefined
): boolean {
  if (!left || !right) return left === right
  return left.projectStore === right.projectStore && left.projectId === right.projectId
}

export function runtimeCloudProjectId(project: CloudProject | null): string | undefined {
  return project?.project_store === 'backend' ? project.id : undefined
}

export function projectSpaceApis(
  services: WorkbenchServices | null | undefined
): ProjectSpaceApi[] {
  if (!services) return []
  const candidates = [
    services.projectSpaceApis?.local,
    services.projectSpaceApis?.cloud,
    services.deliveryApi,
  ]
  return candidates.filter(
    (api, index): api is ProjectSpaceApi => Boolean(api) && candidates.indexOf(api) === index
  )
}

/** Robot execution is supported for the local Issue store and issue-based
 * providers (GitHub/GitLab). Record providers such as DingTalk AI Table keep
 * their data outside the Wegent execution model for now. */
export function projectSupportsRobotAutomation(project: CloudProject): boolean {
  return ['local', 'github', 'gitlab'].includes(project.task_provider)
}

export async function findProjectSpaceContextSourceForTask<TApi extends ProjectSpaceTaskContextApi>(
  apis: TApi[],
  task: RuntimeTaskAddress,
  timeoutMs = 5_000,
  { waitForLateResult = true }: { waitForLateResult?: boolean } = {}
): Promise<ProjectSpaceTaskContextSource<TApi>> {
  type TaskContextSource = ProjectSpaceTaskContextSource<TApi>
  const results: Array<PromiseSettledResult<TaskContextSource> | undefined> = new Array(apis.length)
  let resolveUserContext: ((source: TaskContextSource) => void) | undefined
  const userContextFound = new Promise<TaskContextSource>(resolve => {
    resolveUserContext = resolve
  })
  const requests = apis.map((api, index) =>
    api.findCloudContextForTask(task).then(
      context => {
        const source = { api, context }
        results[index] = { status: 'fulfilled', value: source }
        if (!isDefaultWorkItemProject(context.project)) resolveUserContext?.(source)
      },
      reason => {
        results[index] = { status: 'rejected', reason }
      }
    )
  )
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const lookup = Promise.race([
    Promise.all(requests).then(() => ({ kind: 'settled' as const })),
    userContextFound.then(context => ({ kind: 'user-context' as const, context })),
  ])
  let outcome = await Promise.race([
    lookup,
    new Promise<void>(resolve => {
      timeoutId = setTimeout(resolve, timeoutMs)
    }).then(() => ({ kind: 'timeout' as const })),
  ])
  if (timeoutId !== undefined) clearTimeout(timeoutId)
  // A system Issue is only conclusive once the other stores have responded.
  // An incomplete lookup remains transient so the caller can retry.
  if (outcome.kind === 'timeout' && waitForLateResult) outcome = await lookup
  if (outcome.kind === 'user-context') return outcome.context
  const settledResults = results.filter(result => result !== undefined)
  const sources = settledResults.flatMap(result =>
    result.status === 'fulfilled' ? [result.value] : []
  )
  const userContext = sources.find(source => !isDefaultWorkItemProject(source.context.project))
  if (userContext) return userContext
  const errors = settledResults.flatMap(result =>
    result.status === 'rejected' ? [result.reason] : []
  )
  if (settledResults.length < apis.length) {
    errors.push(new ProjectSpaceTaskContextLookupTimeoutError(timeoutMs))
  }
  const incomplete = errors.some(isIncompleteProjectSpaceTaskContextLookup)
  if (sources[0] && !incomplete) return sources[0]
  throw new AggregateError(
    errors,
    incomplete
      ? 'Project-space task context lookup incomplete'
      : 'Task is not linked to a project space'
  )
}

export async function findProjectSpaceContextForTask(
  apis: ProjectSpaceTaskContextApi[],
  task: RuntimeTaskAddress,
  timeoutMs = 5_000,
  options?: { waitForLateResult?: boolean }
): ReturnType<ProjectSpaceTaskContextApi['findCloudContextForTask']> {
  return (await findProjectSpaceContextSourceForTask(apis, task, timeoutMs, options)).context
}

export async function loadProjectSpaceOptions(
  apis: ProjectSpaceApi[]
): Promise<ProjectSpaceOption[]> {
  const results = await Promise.allSettled(
    apis.map(async api => {
      const projects = await api.listCloudProjects()
      return projects.items.map(project => ({
        key: projectSpaceKey(projectSpaceRef(project)),
        project,
        api,
      }))
    })
  )
  const options = new Map<string, ProjectSpaceOption>()
  for (const result of results) {
    if (result.status !== 'fulfilled') continue
    for (const option of result.value) {
      if (isDefaultWorkItemProject(option.project)) continue
      if (!options.has(option.key)) options.set(option.key, option)
    }
  }
  return Array.from(options.values()).sort((left, right) =>
    left.project.name.localeCompare(right.project.name)
  )
}
