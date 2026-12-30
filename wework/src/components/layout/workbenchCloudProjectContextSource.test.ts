import { expect, test, vi } from 'vitest'
import type { CloudLoopItem, CloudProject } from '@/api/deliveries'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  createWorkbenchCloudProjectContextSource,
  type CloudProjectContextObservation,
} from './workbenchCloudProjectContextSource'
import { workbenchCloudProjectPendingBindings } from './workbenchCloudProjectPendingBindings'

test.each([
  ['before', true],
  ['after', false],
])('keeps the selected work item when input returns %s the pane updates', (_, restoreFirst) => {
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
