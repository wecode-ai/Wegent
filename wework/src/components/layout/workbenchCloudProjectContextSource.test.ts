import { expect, test, vi } from 'vitest'
import { act } from '@testing-library/react'
import { createCloudProjectTaskRuntimeApi } from '@/features/workbench/projectTaskTracking'
import { ApiError } from '@/api/http'
import { publishProjectSpaceTaskBindingChanged } from '@/features/todo/projectSpaceSelection'
import { clearTaskProjectSelection } from '@/features/todo/projectTaskSelectionState'
import type { CloudLoopItem, CloudProject } from '@/api/deliveries'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  createWorkbenchCloudProjectContextSource,
  type CloudProjectContextObservation,
} from './workbenchCloudProjectContextSource'
import { workbenchCloudProjectPendingBindings } from './workbenchCloudProjectPendingBindings'

function selectedItem() {
  const project = { id: 'project-1', name: 'Launch', project_store: 'backend' } as CloudProject
  const item = { id: 'item-1', cloud_project_id: project.id, title: 'Report' } as CloudLoopItem
  const task: RuntimeTaskAddress = { deviceId: 'cloud-device', taskId: 'task-1' }
  const registry = workbenchCloudProjectPendingBindings(1, undefined)
  registry.store({ paneKey: 'blank', project, item, target: null, description: '' })
  const observation = {
    active: true,
    currentRuntimeTask: null,
    defaultProjectSpace: null,
    paneKey: 'blank',
    runtimeTaskTitle: null,
    projectCatalog: { byKey: new Map(), defaultProject: null, complete: true, failed: new Map() },
    catalogCompleteByStore: { local: true, backend: true },
    catalogFailuresByStore: { local: [], backend: [] },
    t: (key: string) => key,
    tabs: null,
  } as unknown as CloudProjectContextObservation
  return { project, item, task, registry, observation }
}

test.each([
  ['before', true],
  ['after', false],
])('keeps the selected work item when input returns %s the pane updates', (_, restoreFirst) => {
  const { item, task, registry, observation } = selectedItem()
  const listener = vi.fn()
  const source = createWorkbenchCloudProjectContextSource(observation, registry)
  const show = (currentRuntimeTask: RuntimeTaskAddress | null) =>
    source.subscribe(
      {
        ...observation,
        currentRuntimeTask,
        runtimeTaskCreationPending: Boolean(currentRuntimeTask),
      },
      listener
    )
  show(null)

  const submission = source.prepareSubmission('Summarize')
  expect(submission.origin).toMatchObject({ type: 'board_task', loopItemId: item.id })
  submission.onRuntimeTaskCreated(task)
  show(task)
  if (!restoreFirst) show(null)
  submission.onRuntimeTaskCreationAbandoned?.(task)
  submission.onRuntimeTaskSubmissionRestored?.()
  if (restoreFirst) show(null)

  expect(registry.has(task)).toBe(false)
  expect(source.getSnapshot().pendingTodoItem).toBe(item)
  expect(source.prepareSubmission('Summarize').origin).toMatchObject({
    type: 'board_task',
    loopItemId: item.id,
  })
})

test('reactivating a task discards a missing project binding and can discover its replacement', async () => {
  const task = { deviceId: 'device', taskId: 'reactivate' }
  const project = { id: 'project', project_store: 'backend', name: 'Launch' }
  let linked: string | null = 'A'
  const read = vi.fn(async () => {
    if (!linked) throw new ApiError('missing', 404)
    return { project, issueId: linked }
  })
  const input = {
    active: true,
    paneKey: 'reactivate',
    currentRuntimeTask: task,
    t: (key: string) => key,
    services: {
      workspaceRuntimePort: {
        bindTask: vi.fn().mockResolvedValue(undefined),
        findCloudContextForTask: read,
        findIssueForTask: async () => ({ id: linked, cloud_project_id: project.id }),
      },
    },
  } as unknown as CloudProjectContextObservation
  const registry = workbenchCloudProjectPendingBindings(undefined, input.services)
  const source = createWorkbenchCloudProjectContextSource(input, registry)
  const listen = () => source.subscribe(input, vi.fn())
  let close = listen()
  try {
    await vi.waitFor(() => expect(source.prepareSubmission('first').origin?.loopItemId).toBe('A'))
    close()
    await Promise.resolve()
    linked = null
    close = listen()
    await vi.waitFor(() => expect(source.getSnapshot().boundCloudProject).toBeNull())
    expect(source.getSnapshot().deliveryItem).toBeNull()
    expect(source.prepareSubmission('next')).toMatchObject({
      origin: undefined,
      additionalContext: undefined,
    })
    expect(read).toHaveBeenCalledTimes(2)

    source.retryProjectSpaceContext()
    await vi.waitFor(() => expect(source.getSnapshot().contextAvailabilityError).toBeTruthy())
    linked = 'B'
    source.retryProjectSpaceContext()
    await vi.waitFor(() => expect(source.prepareSubmission('new').origin?.loopItemId).toBe('B'))
    expect(source.getSnapshot().contextAvailabilityError).toBeNull()

    // A successful write takes precedence over its immediate read-back.
    const api = createCloudProjectTaskRuntimeApi(input.services!.workspaceRuntimePort!)
    const select = async (id: string) => {
      const item = { id, title: 'Report', cloud_project_id: project.id } as CloudLoopItem
      await act(async () => {
        await registry.bindExplicit(
          {
            paneKey: input.paneKey,
            target: task,
            project: project as CloudProject,
            item,
            description: '',
          },
          task,
          api,
          'Report'
        )
      })
      expect(source.prepareSubmission('after write').origin?.loopItemId).toBe(id)
    }
    linked = null
    await select('C')
    linked = 'C'
    await select('D')

    // Another pane only sends the identity. Do not restore stale details on retry.
    linked = 'D'
    publishProjectSpaceTaskBindingChanged({
      type: 'bound',
      task,
      project: { projectId: project.id, projectStore: 'backend' },
      itemId: 'E',
    })
    await vi.waitFor(() => expect(source.getSnapshot().contextAvailabilityError).toBeTruthy())
    source.retryProjectSpaceContext()
    await vi.waitFor(() => expect(source.getSnapshot().contextAvailabilityError).toBeTruthy())
    expect(source.getSnapshot().boundCloudItem).toBeNull()
    linked = 'E'
    source.retryProjectSpaceContext()
    await vi.waitFor(() => expect(source.prepareSubmission('updated').origin?.loopItemId).toBe('E'))
  } finally {
    close()
    clearTaskProjectSelection(task)
  }
})

test('returns the selected work item to a blank pane that mounted before the input returned', () => {
  const { item, task, registry, observation } = selectedItem()
  const submitting = createWorkbenchCloudProjectContextSource(observation, registry)
  const leave = submitting.subscribe(observation, vi.fn())
  const submission = submitting.prepareSubmission('Summarize')
  submission.onRuntimeTaskCreated(task)
  leave()

  submission.onRuntimeTaskCreationAbandoned?.(task)
  const visible = createWorkbenchCloudProjectContextSource(observation, registry)
  const listener = vi.fn()
  visible.subscribe(observation, listener)
  submission.onRuntimeTaskSubmissionRestored?.()

  expect(visible.getSnapshot().pendingTodoItem).toBe(item)
  expect(listener).toHaveBeenCalled()
  expect(visible.prepareSubmission('Summarize').origin).toMatchObject({ loopItemId: item.id })
})

test('keeps a newer work item chosen before the earlier input returned', () => {
  const { project, item, task, registry, observation } = selectedItem()
  const submitting = createWorkbenchCloudProjectContextSource(observation, registry)
  const leave = submitting.subscribe(observation, vi.fn())
  const submission = submitting.prepareSubmission('Summarize')
  submission.onRuntimeTaskCreated(task)
  leave()

  const newer = { ...item, id: 'item-2', title: 'Budget' }
  const visible = createWorkbenchCloudProjectContextSource(observation, registry)
  visible.subscribe(observation, vi.fn())
  visible.handleTodoBound(project, newer)
  submission.onRuntimeTaskCreationAbandoned?.(task)
  submission.onRuntimeTaskSubmissionRestored?.()

  expect(visible.getSnapshot().pendingTodoItem).toBe(newer)
  expect(visible.prepareSubmission('Summarize').origin).toMatchObject({ loopItemId: newer.id })
})

test('returns the selected work item in place of an automatically joined default project', () => {
  const { item, task, registry, observation } = selectedItem()
  const submitting = createWorkbenchCloudProjectContextSource(observation, registry)
  const leave = submitting.subscribe(observation, vi.fn())
  const submission = submitting.prepareSubmission('Summarize')
  submission.onRuntimeTaskCreated(task)
  leave()

  const defaultProject = { id: 'default', name: 'Default', project_store: 'backend' }
  const withDefault = {
    ...observation,
    defaultProjectSpace: { projectStore: 'backend', projectId: defaultProject.id },
    projectCatalog: {
      ...observation.projectCatalog,
      byKey: new Map([[`backend:${defaultProject.id}`, defaultProject]]),
      defaultProject,
    },
  } as unknown as CloudProjectContextObservation
  const visible = createWorkbenchCloudProjectContextSource(withDefault, registry)
  visible.subscribe(withDefault, vi.fn())
  expect(registry.get(null, 'blank')).toMatchObject({ project: { id: 'default' }, item: null })
  submission.onRuntimeTaskCreationAbandoned?.(task)
  submission.onRuntimeTaskSubmissionRestored?.()

  expect(visible.getSnapshot().pendingTodoItem).toBe(item)
  expect(visible.prepareSubmission('Summarize').origin).toMatchObject({ loopItemId: item.id })
})

test('links the task to its work item again when a failed launch is repeated', () => {
  const { item, task, registry, observation } = selectedItem()
  const source = createWorkbenchCloudProjectContextSource(observation, registry)
  source.subscribe(observation, vi.fn())

  const submission = source.prepareSubmission('Summarize')
  submission.onRuntimeTaskCreated(task)
  submission.onRuntimeTaskCreationAbandoned?.(task)
  expect(registry.has(task)).toBe(false)

  submission.onRuntimeTaskCreated(task)

  expect(registry.get(task, 'blank')).toMatchObject({ item, target: task })
})
