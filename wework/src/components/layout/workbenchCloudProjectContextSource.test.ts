import { expect, test, vi } from 'vitest'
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
