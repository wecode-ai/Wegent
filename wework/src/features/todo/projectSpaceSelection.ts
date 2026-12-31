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
  setSelectionIntent,
  isSelectionCleared,
  selectionIntent,
  selectionRevision,
  forgetSelectionRevision,
  pendingVerification,
  stageUnlink,
  supersedeUnlink,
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

type InvalidateContext = (task: RuntimeTaskAddress, keepSelection: boolean) => void
const invalidationListeners = new Set<InvalidateContext>()
const projectSpaceTaskContextListeners = new Set<(change: ProjectSpaceTaskChange) => void>()
const projectSpaceTaskBindingListeners = new Set<(change: ProjectSpaceTaskBindingChange) => void>()

export function rememberProjectSpaceTaskBinding(
  task: RuntimeTaskAddress,
  project: RuntimeProjectSpaceRef
): boolean {
  const key = runtimeTaskKey(task)
  const pending = uncertainUnlinks.get(key)
  if (pendingUnlinks.has(key) || (pending && !pending.superseded)) return false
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

export function isMissingProjectTaskContext(error: unknown): boolean {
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
  local: ProjectSpaceTaskContextApi | undefined,
  intent: 'cleared' | 'local'
) {
  const stale = new Error('Task binding predates the cleared selection')
  const candidates: ProjectSpaceTaskContextApi[] = []
  for (const api of apis) {
    const accept = selectionRevision(
      task,
      api === local ? 'local' : 'backend',
      api === local && intent === 'local'
    )
    if (!accept) continue
    const check: CheckTaskBinding = (projectId, linkedAt) => {
      if (projectId === DEFAULT_WORK_ITEM_PROJECT_ID || !accept(linkedAt)) throw stale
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
  backend: TApi | undefined,
  canInvalidate: () => boolean = () => true
): Promise<Awaited<ReturnType<ProjectSpaceTaskContextApi['findCloudContextForTask']>> | null> {
  const intent = selectionIntent(task)
  if (intent) {
    const localConfirmed =
      intent === 'local' && rememberedUserProjectSpace(task)?.projectStore === 'local'
    if (localConfirmed && !local) throw new ProjectSpaceTaskContextUnavailableError('local')
    return findSelectionAfterClear(
      task,
      projectSpaceTaskContextApisForTask(null, local, localConfirmed ? undefined : backend),
      local,
      intent
    )
  }
  const expected = task.projectSession ? undefined : rememberedUserProjectSpace(task)
  const store = task.projectSession ? 'backend' : expected?.projectStore
  const apis = projectSpaceTaskContextApisForTask(task, local, backend)
  if (store && apis.length === 0) throw new ProjectSpaceTaskContextUnavailableError(store)
  const lookup = (sources: TApi[]) =>
    findProjectSpaceContextForTask(sources, task, 5_000, { waitForLateResult: false })
  if (!expected) return lookup(apis)
  let projection: Awaited<ReturnType<typeof lookup>> | undefined
  let missing: unknown
  try {
    const context = await lookup(apis)
    if (!isDefaultWorkItemProject(context.project) || !canInvalidate()) return context
    projection = context
  } catch (error) {
    if (!isMissingProjectTaskContext(error) || !canInvalidate()) throw error
    missing = error
  }
  // Only the system projection or a definitive miss requires consulting
  // the other store. Keep the selection until that read has settled.
  const remaining = projectSpaceTaskContextApisForTask(null, local, backend).filter(
    api => !apis.includes(api)
  )
  if (remaining.length) {
    try {
      return await lookup(remaining)
    } catch (other) {
      if (isIncompleteProjectSpaceTaskContextLookup(other)) throw other
      if (!projection && !isMissingProjectTaskContext(other)) throw other
    }
  }
  if (projection) return projection
  if (canInvalidate()) forgetProjectSpaceTaskBinding(task, expected)
  throw missing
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
  const key = runtimeTaskKey(change.task)
  cancelPendingUnlinks(key)
  supersedeUnlink(key)
  if (!change.manualRetry || !isSelectionCleared(change.task)) {
    setSelectionIntent(key, change.project.projectStore)
    projectSpaceByRuntimeTask.set(key, change.project)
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

export function needsCloudUnlinkVerification(task: RuntimeTaskAddress, blockingOnly = false) {
  try {
    const pending = pendingVerification(runtimeTaskKey(task))
    return Boolean(pending && (!blockingOnly || !pending.superseded))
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
    forgetUnlink(key)
    if (pending.superseded || pendingUnlinks.has(key)) return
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

function requireUnlinkVerification(task: RuntimeTaskAddress) {
  const pending = uncertainUnlinks.get(runtimeTaskKey(task))
  if (pending?.superseded) {
    for (const listener of invalidationListeners) listener(task, true)
  }
  return pending?.uncertain ?? new Error('Verify the previous cloud unlink first')
}

async function sendUnlink(
  api: ProjectTaskRuntimeApi,
  change: ProjectSpaceTaskBindingChange,
  queue: UnlinkQueue
) {
  const { task, project, itemId } = change
  const key = runtimeTaskKey(task)
  const cloud = project.projectStore === 'backend'
  const current = () => pendingUnlinks.get(key) === queue
  // A cancelled queue may still have a DELETE on the wire. Only a
  // definitive outcome lets the next request replace its durable target.
  const previous = cloud && uncertainUnlinks.get(key)
  if (previous) {
    if (previous.sending) await Promise.allSettled([previous.sending])
    if (!current()) return
    if (uncertainUnlinks.has(key)) throw requireUnlinkVerification(task)
  }
  const pending = cloud ? stageUnlink(key, project, itemId ?? undefined) : undefined
  try {
    const issue = itemId ? { itemId, projectId: project.projectId } : undefined
    const sending = api.unbindCloudContext(task, issue)
    if (pending) pending.sending = sending
    const surviving = await sending
    if (pending && uncertainUnlinks.get(key) === pending) forgetUnlink(key)
    return surviving
  } catch (error) {
    const uncertain = isUncertainUnlink(error)
    if (pending && uncertainUnlinks.get(key) === pending) {
      pending.sending = undefined
      if (!uncertain) forgetUnlink(key)
      else if (error instanceof UncertainCloudUnlink) pending.uncertain = error
    }
    if (uncertain && current()) {
      queue.failure = error
      pendingUnlinks.delete(key)
      for (const listener of invalidationListeners) listener(task, false)
    } else if (uncertain && pending?.superseded && uncertainUnlinks.get(key) === pending) {
      for (const listener of invalidationListeners) listener(task, true)
    }
    throw error
  }
}

export function unlinkProjectTaskContext(
  api: ProjectTaskRuntimeApi,
  task: RuntimeTaskAddress,
  project: RuntimeProjectSpaceRef,
  itemId?: string
) {
  const key = runtimeTaskKey(task)
  if (project.projectStore === 'backend' && needsCloudUnlinkVerification(task))
    return Promise.reject(requireUnlinkVerification(task))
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
    const surviving = await sendUnlink(api, change, queue)
    if (!current()) return
    if (project.projectStore === 'local') supersedeUnlink(key)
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
  if (source === 'write') {
    if (change.type === 'bound') forgetSelectionRevision(key, change.project.projectStore)
    cancelPendingUnlinks(key)
    supersedeUnlink(key)
  }
  applyBindingChange(change, source === 'write' && change.type === 'bound')
}

function applyBindingChange(change: ProjectSpaceTaskBindingChange, explicit = false) {
  const key = runtimeTaskKey(change.task)
  const selected = change.type === 'bound' ? change.project : change.selectedProject
  if (selected) {
    // A surviving cloud link may predate a local clear. Let the context
    // lookup verify its linked_at before accepting an unlink receipt.
    if (change.type === 'bound' || !selectionIntent(change.task)) {
      setSelectionIntent(key, selected.projectStore, explicit)
      projectSpaceByRuntimeTask.set(key, selected)
    }
  } else if (
    !projectSpaceByRuntimeTask.has(key) ||
    sameProjectSpace(projectSpaceByRuntimeTask.get(key), change.project)
  ) {
    projectSpaceByRuntimeTask.delete(key)
    setSelectionIntent(key, 'cleared')
  }
  for (const listener of projectSpaceTaskBindingListeners) listener(change)
}

export function matchesProjectTaskBinding(
  context: Awaited<ReturnType<ProjectSpaceTaskContextApi['findCloudContextForTask']>>,
  receipt: Pick<ProjectSpaceTaskBindingChange, 'project' | 'itemId'>
): boolean {
  // A system projection coexists with the user's selected project.
  if (
    receipt.project.projectId === DEFAULT_WORK_ITEM_PROJECT_ID &&
    !isDefaultWorkItemProject(context.project)
  )
    return true
  return (
    sameProjectSpace(receipt.project, projectSpaceRef(context.project)) &&
    (receipt.itemId === undefined || receipt.itemId === (context.loop_item?.id ?? null))
  )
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
