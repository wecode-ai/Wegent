import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, onTestFinished, test, vi } from 'vitest'
import {
  DEFAULT_WORK_ITEM_PROJECT_ID,
  DEFAULT_WORK_ITEM_PROJECT_KEY,
  type CloudLoopItem,
} from '@/api/deliveries'
import { ApiError } from '@/api/http'
import {
  findProjectSpaceContextSourceForTask,
  projectSpaceForRuntimeTask,
  projectSpaceRef,
  publishProjectSpaceTaskBindingChanged,
  publishProjectSpaceTaskContextChanged,
} from '@/features/todo/projectSpaceSelection'
import type { DeliveryApi } from '@/features/workbench/workbenchServices'
import {
  archiveRuntimeConversation,
  unmarkRuntimeConversationArchived,
} from '@/features/workbench/runtimeConversationCache'
import type { DeviceInfo, RuntimeTaskAddress } from '@/types/api'
import * as navigation from '@/lib/navigation'
import { cloudRuntimePort, loopItem, project } from './workbenchCloudProjectContextTestFixtures'
import { useWorkbenchCloudProjectContext } from './useWorkbenchCloudProjectContext'

const systemProject = {
  ...project(DEFAULT_WORK_ITEM_PROJECT_ID, 'local'),
  project_key: DEFAULT_WORK_ITEM_PROJECT_KEY,
}

test.each([
  { label: 'untouched projection', enriched: false, expectedReference: false },
  { label: 'edited projection', enriched: true, expectedReference: true },
  { label: 'manually bound Issue', enriched: undefined, expectedReference: true },
])(
  'prepares a follow-up in My Tasks with $label',
  async ({ label, enriched, expectedReference }) => {
    const item = { ...loopItem(systemProject.id), has_additional_context: enriched }
    const task = { deviceId: 'my-tasks-device', taskId: `my-tasks-${label}` }
    const services = {
      workspaceRuntimePort: cloudRuntimePort({
        findCloudContextForTask: async () => ({ project: systemProject, loop_item: item }),
      }),
    }
    const { result } = renderHook(() =>
      useWorkbenchCloudProjectContext({
        active: true,
        currentRuntimeTask: task,
        defaultProjectSpace: null,
        paneKey: task.taskId,
        runtimeTaskTitle: 'My Tasks conversation',
        services,
      })
    )
    await waitFor(() => expect(result.current.boundCloudItem?.id).toBe(item.id))

    const submission = result.current.prepareSubmission('Follow up')
    const reference = submission.additionalContext?.cloudCollaboration?.value
    if (expectedReference) {
      expect(reference).toContain(
        JSON.stringify({ project_store: 'local', space_id: systemProject.id, item_id: item.id })
      )
      expect(reference).not.toContain(item.title)
      expect(reference).not.toContain(item.description)
    } else {
      expect(submission.additionalContext).toBeUndefined()
    }
    expect(submission.origin).toBeUndefined()
  }
)

test('defers project context lookup until optimistic task creation is accepted', async () => {
  const board = project('creation-board')
  const item = loopItem(board.id)
  const findCloudContextForTask = vi.fn(async () => ({ project: board, loop_item: item }))
  const services = { workspaceRuntimePort: cloudRuntimePort({ findCloudContextForTask }) }
  const address = { deviceId: 'creation-device', taskId: 'creation-task' }
  const { result, rerender } = renderHook(
    ({ creating }) =>
      useWorkbenchCloudProjectContext({
        active: true,
        currentRuntimeTask: address,
        runtimeTaskCreationPending: creating,
        defaultProjectSpace: null,
        paneKey: 'runtime:creation-device:creation-task',
        runtimeTaskTitle: 'New task',
        services,
        userId: 1,
      }),
    { initialProps: { creating: true } }
  )

  expect(findCloudContextForTask).not.toHaveBeenCalled()
  rerender({ creating: false })
  await waitFor(() => expect(result.current.boundCloudItem?.id).toBe(item.id))
  expect(findCloudContextForTask).toHaveBeenCalledTimes(1)
})

test('resolves an Issue binding that returns after the project selection window', async () => {
  vi.useFakeTimers()
  try {
    const board = project('slow-binding-board')
    const context = { project: board, loop_item: loopItem(board.id) }
    const response = Promise.withResolvers<typeof context>()
    const api = { findCloudContextForTask: () => response.promise }
    const lookup = findProjectSpaceContextSourceForTask(
      [api],
      { deviceId: 'local-device', taskId: 'bound-task' },
      5_000
    )
    const assertion = expect(lookup).resolves.toEqual({ api, context })
    await vi.advanceTimersByTimeAsync(5_001)
    response.resolve(context)
    await assertion
  } finally {
    vi.useRealTimers()
  }
})

// A discovery refresh must not blank a bound project while its new address is loading.
test('retains the same owner binding during alias refresh but isolates another device', async () => {
  const board = project('picker-board')
  const item = loopItem(board.id)
  let refresh = false
  const findCloudContextForTask = vi.fn(async () => {
    if (refresh) return new Promise<never>(() => {})
    return { project: board, loop_item: item }
  })
  const services = { workspaceRuntimePort: cloudRuntimePort({ findCloudContextForTask }) }
  const devices: DeviceInfo[] = [
    {
      id: 79,
      device_id: 'electron-local',
      socket_device_id: 'app-record-79',
      name: 'Local',
      status: 'online',
      device_type: 'local',
      is_default: true,
    },
  ]
  const address = (deviceId: string): RuntimeTaskAddress => ({ deviceId, taskId: 'task' })
  const { result, rerender } = renderHook(
    ({ task, knownDevices }) =>
      useWorkbenchCloudProjectContext({
        active: true,
        currentRuntimeTask: task,
        devices: knownDevices,
        defaultProjectSpace: null,
        paneKey: `runtime:${task.deviceId}:${task.taskId}`,
        runtimeTaskTitle: 'Picker task',
        services,
        userId: 1,
      }),
    { initialProps: { task: address('app-record-79'), knownDevices: [] as DeviceInfo[] } }
  )
  await waitFor(() => expect(result.current.boundCloudProject?.id).toBe(board.id))
  refresh = true
  rerender({ task: address('electron-local'), knownDevices: devices })
  expect(result.current.boundCloudProject?.id).toBe(board.id)
  expect(result.current.boundCloudItem?.id).toBe(item.id)
  rerender({ task: address('another-device'), knownDevices: devices })
  expect(result.current.boundCloudProject).toBeNull()
  expect(result.current.boundCloudItem).toBeNull()
})

test.each([false, true])(
  'recovers a persisted task association after a transient lookup timeout (system Issue: %s)',
  async hasSystemIssue => {
    vi.useFakeTimers()
    const board = project('persisted-board')
    const item = loopItem(board.id)
    const response = Promise.withResolvers<{ project: typeof board; loop_item: CloudLoopItem }>()
    try {
      const findCloudContextForTask = vi
        .fn()
        .mockReturnValueOnce(response.promise)
        .mockResolvedValue({ project: board, loop_item: item })
      const services = {
        workspaceRuntimePort: cloudRuntimePort({ findCloudContextForTask }),
        ...(hasSystemIssue
          ? {
              projectSpaceApis: {
                local: {
                  findCloudContextForTask: async () => ({
                    project: systemProject,
                    loop_item: loopItem(systemProject.id),
                  }),
                } as DeliveryApi,
              },
            }
          : {}),
      }
      const { result, unmount } = renderHook(() =>
        useWorkbenchCloudProjectContext({
          active: true,
          currentRuntimeTask: {
            deviceId: 'persisted-device',
            taskId: `persisted-task-${hasSystemIssue}`,
          },
          defaultProjectSpace: null,
          paneKey: 'runtime:persisted-device:persisted-task',
          runtimeTaskTitle: 'Persisted task',
          services,
          userId: 1,
        })
      )

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_200)
      })
      expect(result.current.boundCloudProject?.id).toBe(board.id)
      expect(result.current.boundCloudItem?.id).toBe(item.id)
      await act(async () => {
        response.resolve({ project: systemProject, loop_item: loopItem(systemProject.id) })
      })
      expect(result.current.boundCloudProject?.id).toBe(board.id)
      expect(result.current.boundCloudItem?.id).toBe(item.id)
      unmount()
    } finally {
      response.resolve({ project: board, loop_item: item })
      vi.useRealTimers()
    }
  }
)

test.each([false, true])(
  'reopening a task resolves its remote Issue when opened from system Issue: %s',
  async explicit => {
    const board = project('reopened-board')
    const item = { ...loopItem(board.id), id: 'REMOTE-42' }
    const systemItem = { ...loopItem(systemProject.id), has_additional_context: false }
    let linked = false
    const services = {
      projectSpaceApis: {
        local: {
          findCloudContextForTask: async () => ({
            project: systemProject,
            loop_item: systemItem,
          }),
        } as DeliveryApi,
      },
      workspaceRuntimePort: cloudRuntimePort({
        async findCloudContextForTask() {
          if (!linked) throw new ApiError('Not bound to a cloud project', 404)
          return { project: board, loop_item: item }
        },
      }),
    }
    const options = {
      active: true,
      currentRuntimeTask: {
        deviceId: 'reopened-device',
        taskId: `reopened-task-${explicit}`,
        ...(explicit
          ? { issueExecution: { projectId: systemProject.id, issueId: systemItem.id } }
          : {}),
      },
      defaultProjectSpace: null,
      paneKey: `runtime:reopened-device:reopened-task-${explicit}`,
      runtimeTaskTitle: 'Reopened task',
      services,
      userId: 1,
    }
    const original = renderHook(() => useWorkbenchCloudProjectContext(options))
    await waitFor(() =>
      expect(original.result.current.boundCloudProject?.id).toBe(systemProject.id)
    )
    const originalContext = original.result.current.prepareSubmission('Follow up').additionalContext
    if (explicit) {
      expect(originalContext?.cloudCollaboration?.value).toContain(
        JSON.stringify({
          project_store: 'local',
          space_id: systemProject.id,
          item_id: systemItem.id,
        })
      )
    } else {
      expect(originalContext).toBeUndefined()
    }
    original.unmount()

    linked = true
    const navigate = vi.spyOn(navigation, 'navigateTo').mockImplementation(() => {})
    try {
      const reopened = renderHook(() => useWorkbenchCloudProjectContext(options))
      await waitFor(() => expect(reopened.result.current.boundCloudItem?.id).toBe(item.id))
      expect(reopened.result.current.boundCloudProject?.id).toBe(board.id)
      expect(
        reopened.result.current.prepareSubmission('Follow up').additionalContext?.cloudCollaboration
          ?.value
      ).toContain(
        JSON.stringify({ project_store: 'backend', space_id: board.id, item_id: item.id })
      )
      act(() => reopened.result.current.openBoundProjectSpaceTask())
      expect(navigate).toHaveBeenCalledWith(
        `/todo?projectStore=backend&projectId=${board.id}&itemId=${item.id}`
      )
      reopened.unmount()
    } finally {
      navigate.mockRestore()
    }
  }
)

test.each(['changed', 'missing', 'failed'] as const)(
  'retries an incomplete cloud association after the Issue read is %s',
  async issueRead => {
    vi.useFakeTimers()
    const previous = project('previous-board')
    const latest = project('changed-board')
    const latestItem = { ...loopItem(latest.id), id: 'CHANGED-42' }
    const expectedItem = issueRead === 'missing' ? null : latestItem
    const issueReadStarted = Promise.withResolvers<void>()
    const issueResponse = Promise.withResolvers<CloudLoopItem>()
    try {
      let context: { project: typeof previous; loop_item: CloudLoopItem | null } = {
        project: previous,
        loop_item: loopItem(previous.id),
      }
      const port = cloudRuntimePort({ findCloudContextForTask: async () => context })
      vi.spyOn(port, 'findIssueForTask').mockImplementationOnce(() => {
        issueReadStarted.resolve()
        return issueResponse.promise
      })
      const services = {
        projectSpaceApis: {
          local: {
            findCloudContextForTask: async () => ({
              project: systemProject,
              loop_item: loopItem(systemProject.id),
            }),
          } as DeliveryApi,
        },
        workspaceRuntimePort: port,
      }
      const { result, unmount } = renderHook(() =>
        useWorkbenchCloudProjectContext({
          active: true,
          currentRuntimeTask: { deviceId: 'changed-device', taskId: `changed-task-${issueRead}` },
          defaultProjectSpace: null,
          paneKey: `runtime:changed-device:changed-task-${issueRead}`,
          runtimeTaskTitle: 'Changed task',
          services,
        })
      )
      await act(async () => {
        await issueReadStarted.promise
        context = { project: latest, loop_item: expectedItem }
        if (issueRead === 'changed') issueResponse.resolve(latestItem)
        else if (issueRead === 'missing') issueResponse.reject(new ApiError('Issue not found', 404))
        else issueResponse.reject(new Error('Issue read failed'))
      })
      expect(result.current.boundCloudProject).toBeNull()
      await act(async () => vi.advanceTimersByTimeAsync(100))
      expect(result.current.boundCloudProject?.id).toBe(latest.id)
      expect(result.current.boundCloudItem?.id ?? null).toBe(expectedItem?.id ?? null)
      unmount()
    } finally {
      issueResponse.resolve(latestItem)
      vi.useRealTimers()
    }
  }
)

test.each([
  { failure: 'issue read', confirmed: false },
  { failure: 'timeout', confirmed: false },
  { failure: 'issue read', confirmed: true },
  { failure: 'timeout', confirmed: true },
] as const)(
  'exposes a retry after exhausted $failure failures (confirmed: $confirmed)',
  async ({ failure, confirmed }) => {
    vi.useFakeTimers()
    const board = project('retry-board')
    const item = { ...loopItem(board.id), id: 'RETRY-42' }
    let currentItem = item
    const delayed = Promise.withResolvers<{ project: typeof board; loop_item: CloudLoopItem }>()
    let recovered = confirmed
    const findCloudContextForTask = vi.fn(async () =>
      !recovered && failure === 'timeout'
        ? delayed.promise
        : { project: board, loop_item: currentItem }
    )
    const port = cloudRuntimePort({ findCloudContextForTask })
    const readIssue = port.findIssueForTask
    if (failure === 'issue read')
      vi.spyOn(port, 'findIssueForTask').mockImplementation(async task => {
        if (!recovered) throw new ApiError('Issue not found', 404)
        return readIssue(task)
      })
    const services = {
      projectSpaceApis: {
        local: {
          findCloudContextForTask: async () => ({
            project: systemProject,
            loop_item: loopItem(systemProject.id),
          }),
        } as DeliveryApi,
      },
      workspaceRuntimePort: port,
    }
    const task = { deviceId: 'retry-device', taskId: `retry-task-${failure}-${confirmed}` }
    const { result, unmount } = renderHook(() =>
      useWorkbenchCloudProjectContext({
        active: true,
        currentRuntimeTask: task,
        defaultProjectSpace: null,
        paneKey: `runtime:retry-device:${task.taskId}`,
        runtimeTaskTitle: 'Retry task',
        services,
      })
    )
    try {
      if (confirmed) {
        await act(async () => {})
        expect(result.current.boundCloudItem?.id).toBe(item.id)
        recovered = false
        await act(async () =>
          publishProjectSpaceTaskContextChanged({ task, project: projectSpaceRef(board) })
        )
        currentItem = { ...item, id: 'RETRY-43' }
      }
      await act(async () =>
        vi.advanceTimersByTimeAsync(51 * 100 + (failure === 'timeout' ? 51 * 5_000 : 0))
      )
      expect(findCloudContextForTask).toHaveBeenCalledTimes(confirmed ? 52 : 51)
      expect(result.current.boundCloudProject?.id ?? null).toBe(confirmed ? board.id : null)
      expect(result.current.boundCloudItem?.id ?? null).toBe(confirmed ? item.id : null)
      expect(result.current.activeDeliveryItem?.id ?? null).toBe(confirmed ? item.id : null)
      expect(result.current.todoBindingError).toBeTruthy()
      const retry = result.current.projectSpaceContextRetryAction
      expect(retry?.onClick).toBeTypeOf('function')

      recovered = true
      await act(async () => {
        retry?.onClick()
        retry?.onClick()
      })
      expect(findCloudContextForTask).toHaveBeenCalledTimes(confirmed ? 53 : 52)
      expect(result.current.boundCloudProject?.id).toBe(board.id)
      expect(result.current.boundCloudItem?.id).toBe(currentItem.id)
      expect(result.current.todoBindingError).toBeNull()
      expect(result.current.projectSpaceContextRetryAction).toBeUndefined()

      await act(async () => {
        delayed.resolve({ project: systemProject, loop_item: loopItem(systemProject.id) })
      })
      expect(result.current.boundCloudProject?.id).toBe(board.id)
    } finally {
      unmount()
      delayed.resolve({ project: board, loop_item: item })
      vi.useRealTimers()
    }
  }
)

test.each(['remapped project', 'remapped item', 'same item', 'unbound', 'system bound'] as const)(
  'handles a confirmed project context when the task is %s during an incomplete lookup',
  async change => {
    vi.useFakeTimers()
    const board = project('confirmed-board')
    const item = loopItem(board.id)
    const task = { deviceId: 'confirmed-device', taskId: `confirmed-task-${change}` }
    let currentBoard = board
    let currentItem = item
    const port = cloudRuntimePort({
      findCloudContextForTask: async () => ({
        project: currentBoard,
        loop_item: currentItem,
      }),
    })
    const services = { workspaceRuntimePort: port }
    const { result, unmount } = renderHook(() =>
      useWorkbenchCloudProjectContext({
        active: true,
        currentRuntimeTask: task,
        defaultProjectSpace: null,
        paneKey: `runtime:confirmed-device:${task.taskId}`,
        runtimeTaskTitle: 'Confirmed task',
        services,
      })
    )
    try {
      await act(async () => {})
      expect(result.current.boundCloudItem?.id).toBe(item.id)
      vi.spyOn(port, 'findIssueForTask').mockRejectedValue(new ApiError('Issue not found', 404))
      const changedProject =
        change === 'remapped project'
          ? project('new-board')
          : change === 'system bound'
            ? systemProject
            : board
      if (change === 'remapped project') {
        currentBoard = changedProject
        currentItem = loopItem(currentBoard.id)
      } else if (change === 'remapped item') {
        currentItem = { ...item, id: 'todo-2' }
      }
      await act(async () =>
        publishProjectSpaceTaskBindingChanged({
          task,
          project: projectSpaceRef(changedProject),
          type: change === 'unbound' ? 'unbound' : 'bound',
          itemId: currentItem.id,
        })
      )
      const retains = change === 'same item' || change === 'system bound'
      const expectedProject = retains ? board.id : null
      const expectedItem = retains ? item.id : null
      const assertRetainedSubmission = () => {
        expect(projectSpaceForRuntimeTask(task)).toEqual(projectSpaceRef(systemProject))
        const submission = result.current.prepareSubmission('Follow up')
        expect(submission.additionalContext?.cloudCollaboration?.value).toContain(
          JSON.stringify({ project_store: 'backend', space_id: board.id, item_id: item.id })
        )
        expect(submission.cloudProjectId).toBe(board.id)
        expect(submission.origin).toEqual({
          type: 'board_task',
          projectStore: 'backend',
          cloudProjectId: board.id,
          loopItemId: item.id,
        })
      }
      expect(result.current.boundCloudProject?.id ?? null).toBe(expectedProject)
      expect(result.current.boundCloudItem?.id ?? null).toBe(expectedItem)
      if (change === 'system bound') assertRetainedSubmission()
      await act(async () => vi.advanceTimersByTimeAsync(51 * 100))
      expect(result.current.boundCloudProject?.id ?? null).toBe(expectedProject)
      expect(result.current.boundCloudItem?.id ?? null).toBe(expectedItem)
      expect(result.current.activeDeliveryItem?.id ?? null).toBe(expectedItem)
      expect(result.current.projectSpaceContextRetryAction?.onClick).toBeTypeOf('function')
      if (change === 'system bound') assertRetainedSubmission()
    } finally {
      unmount()
      vi.useRealTimers()
    }
  }
)

test.each(['local', 'backend'] as const)(
  'opens the current association while an explicit %s execution can return to its source',
  async projectStore => {
    const execution = { projectId: 'source-project', issueId: 'source-issue' }
    const board = project('latest-board')
    const item = { ...loopItem(board.id), id: 'LATEST-42' }
    const response = Promise.withResolvers<{ project: typeof board; loop_item: CloudLoopItem }>()
    const services = {
      workspaceRuntimePort: cloudRuntimePort({ findCloudContextForTask: () => response.promise }),
    }
    const navigate = vi.spyOn(navigation, 'navigateTo').mockImplementation(() => {})
    try {
      const { result, unmount } = renderHook(() =>
        useWorkbenchCloudProjectContext({
          active: true,
          currentRuntimeTask: {
            deviceId: 'execution-device',
            taskId: `execution-task-${projectStore}`,
            issueExecution: execution,
            ...(projectStore === 'backend' ? { projectSession: execution } : {}),
          },
          defaultProjectSpace: null,
          paneKey: `execution-pane-${projectStore}`,
          runtimeTaskTitle: 'Execution',
          services,
        })
      )
      const sourceRoute = `/todo?projectStore=${projectStore}&projectId=source-project&itemId=source-issue`
      act(() => result.current.openIssueExecutionSource())
      expect(navigate).toHaveBeenLastCalledWith(sourceRoute)
      act(() => result.current.openBoundProjectSpaceTask())
      expect(navigate).toHaveBeenLastCalledWith(sourceRoute)

      await act(async () => response.resolve({ project: board, loop_item: item }))
      expect(result.current.boundCloudItem?.id).toBe(item.id)
      const submission = result.current.prepareSubmission('Follow up')
      const submissionProjectId = projectStore === 'backend' ? execution.projectId : board.id
      const submissionItemId = projectStore === 'backend' ? execution.issueId : item.id
      expect(submission.additionalContext?.cloudCollaboration?.value).toContain(
        JSON.stringify({
          project_store: 'backend',
          space_id: submissionProjectId,
          item_id: submissionItemId,
        })
      )
      expect(submission.cloudProjectId).toBe(submissionProjectId)
      expect(submission.origin).toEqual({
        type: 'board_task',
        projectStore: 'backend',
        cloudProjectId: submissionProjectId,
        loopItemId: submissionItemId,
      })
      act(() => result.current.openBoundProjectSpaceTask())
      expect(navigate).toHaveBeenLastCalledWith(
        `/todo?projectStore=backend&projectId=${board.id}&itemId=${item.id}`
      )

      act(() => result.current.openIssueExecutionSource())
      expect(navigate).toHaveBeenLastCalledWith(sourceRoute)
      unmount()
    } finally {
      response.resolve({ project: board, loop_item: item })
      navigate.mockRestore()
    }
  }
)

test('tracks accepted parallel tasks separately when only the optimistic primary is rejected', async () => {
  const board = project('parallel-tracking')
  const tracked = new Map<string, string>()
  const services = {
    deliveryApi: { listLoopItems: async () => ({ items: [] }) } as DeliveryApi,
    workspaceRuntimePort: cloudRuntimePort({
      trackProjectTask: async (projectId, task) => {
        tracked.set(task.taskId, projectId)
        return { item: { ...loopItem(projectId), id: task.taskId } }
      },
    }),
  }
  const primary = { deviceId: 'local', taskId: 'rejected-primary' }
  const { result, rerender } = renderHook(
    ({ task, creating }: { task: RuntimeTaskAddress | null; creating: boolean }) =>
      useWorkbenchCloudProjectContext({
        active: true,
        currentRuntimeTask: task,
        runtimeTaskCreationPending: creating,
        defaultProjectSpace: null,
        paneKey: task ? 'runtime:rejected-primary' : 'blank:parallel-tracking',
        runtimeTaskTitle: null,
        services,
        userId: 1,
      }),
    { initialProps: { task: null, creating: false } }
  )
  act(() => result.current.handleSelectCloudProject(board))
  await waitFor(() => expect(result.current.taskBoardAssociation?.loading).toBe(false))
  act(() => result.current.associateRuntimeTaskWithNewItem())
  expect(result.current.pendingCloudProject?.id).toBe(board.id)
  const onError = vi.fn()
  const submission = result.current.prepareSubmission('Compare models')
  expect(submission.cloudProjectId).toBe(board.id)
  act(() => submission.onRuntimeTaskCreated(primary))
  rerender({ task: primary, creating: true })
  expect(tracked.size).toBe(0)
  act(() => submission.onRuntimeTaskCreationAbandoned?.(primary))
  rerender({ task: primary, creating: false })
  await act(async () => {
    submission.onParallelTaskReady?.({ deviceId: 'local', taskId: 'secondary-a' }, onError)
    submission.onParallelTaskReady?.({ deviceId: 'local', taskId: 'secondary-b' }, onError)
  })
  expect(tracked).toEqual(
    new Map([
      ['secondary-a', board.id],
      ['secondary-b', board.id],
    ])
  )
  expect(onError).not.toHaveBeenCalled()
})

test.each([
  {
    name: 'binds both accepted tasks after the blank pane becomes a task',
    primaryAbandoned: false,
    available: true,
    configured: true,
  },
  {
    name: 'binds accepted secondary tasks when the provisional primary is abandoned',
    primaryAbandoned: true,
    available: true,
    configured: true,
  },
  {
    name: 'binds the primary when only the secondary pane has loaded the project catalog',
    primaryAbandoned: false,
    secondaryActive: true,
    available: true,
    configured: true,
  },
  {
    name: 'waits for another backend catalog before reporting a configured project missing',
    primaryAbandoned: false,
    multipleCatalogs: true,
    available: true,
    configured: true,
  },
  {
    name: 'retains the primary binding error when that task is reopened after the secondary resolves',
    primaryAbandoned: false,
    secondaryActive: true,
    primaryBindingFails: true,
    available: true,
    configured: true,
  },
  {
    name: 'retries a failed project catalog without discarding the accepted tasks',
    primaryAbandoned: false,
    catalogRecovery: 'retry',
    available: true,
    configured: true,
  },
  {
    name: 'resumes accepted project bindings when a pane is reopened after the catalog fails',
    primaryAbandoned: false,
    catalogRecovery: 'reopen',
    available: true,
    configured: true,
  },
  {
    name: 'shows another catalog failure after the notice is dismissed during retry',
    primaryAbandoned: false,
    catalogRecovery: 'retry-again',
    available: true,
    configured: true,
  },
  {
    name: 'keeps the explicit primary association and recovers the secondary default binding',
    primaryAbandoned: false,
    catalogRecovery: 'retry',
    explicitAssociation: 'primary',
    available: true,
    configured: true,
  },
  {
    name: 'keeps the explicit secondary association and recovers the primary default binding',
    primaryAbandoned: false,
    catalogRecovery: 'retry',
    explicitAssociation: 'secondary',
    available: true,
    configured: true,
  },
  {
    name: 'skips deferred project tracking after the secondary task is archived',
    primaryAbandoned: false,
    archiveSecondary: true,
    available: true,
    configured: true,
  },
  {
    name: 'reports missing configured projects to each accepted task',
    primaryAbandoned: false,
    available: false,
    configured: true,
  },
  {
    name: 'leaves standalone launches alone when the catalog contains no default',
    primaryAbandoned: false,
    available: false,
    configured: false,
  },
])(
  '$name',
  async ({
    primaryAbandoned,
    secondaryActive,
    multipleCatalogs,
    primaryBindingFails,
    catalogRecovery,
    explicitAssociation,
    archiveSecondary,
    available,
    configured,
  }) => {
    const board = project('late-parallel-board')
    const explicitBoard = project('explicit-parallel-board')
    const catalog = Promise.withResolvers<{ items: (typeof board)[] }>()
    const failedCatalog = Promise.withResolvers<{ items: (typeof board)[] }>()
    const failedRetry = Promise.withResolvers<{ items: (typeof board)[] }>()
    const otherCatalog = Promise.withResolvers<{ items: (typeof board)[] }>()
    const explicitTracking = Promise.withResolvers<void>()
    const error = new Error('Tracking failed')
    const onError = vi.fn()
    const trackProjectTask = vi.fn(async (projectId: string, task: RuntimeTaskAddress) => {
      if (projectId === explicitBoard.id) await explicitTracking.promise
      if (task.taskId === 'late-failure' || (primaryBindingFails && task.taskId === 'late-primary'))
        throw error
      return { item: { ...loopItem(projectId), id: task.taskId } }
    })
    const listCloudProjects = vi.fn(() => catalog.promise)
    if (catalogRecovery) listCloudProjects.mockImplementationOnce(() => failedCatalog.promise)
    if (catalogRecovery === 'retry-again')
      listCloudProjects.mockImplementationOnce(() => failedRetry.promise)
    const deliveryApi = {
      listCloudProjects,
      listLoopItems: async () => ({ items: [] }),
    } as unknown as DeliveryApi
    const services = {
      deliveryApi,
      projectSpaceApis: {
        cloud: multipleCatalogs
          ? { ...deliveryApi, listCloudProjects: () => otherCatalog.promise }
          : { ...deliveryApi },
      },
      workspaceRuntimePort: cloudRuntimePort({ trackProjectTask }),
    }
    const primary = { deviceId: 'local', taskId: 'late-primary' }
    const secondary = { deviceId: 'local', taskId: 'late-secondary' }
    const failure = { deviceId: 'local', taskId: 'late-failure' }
    const { result, rerender } = renderHook(
      ({
        submitted,
        reopened,
        reopenFailure,
        paused,
      }: {
        submitted: boolean
        reopened?: boolean
        reopenFailure?: boolean
        paused?: boolean
      }) => {
        const options = {
          active: true,
          defaultProjectSpace: configured ? projectSpaceRef(board) : null,
          runtimeTaskTitle: null,
          services,
          userId: 1,
        }
        const source = useWorkbenchCloudProjectContext({
          ...options,
          active:
            !paused && (Boolean(reopened) || !submitted || !(primaryAbandoned || secondaryActive)),
          currentRuntimeTask:
            submitted && !paused && (!primaryBindingFails || reopened) ? primary : null,
          paneKey: submitted ? 'runtime:late-primary' : 'blank:late-parallel',
        })
        const second = useWorkbenchCloudProjectContext({
          ...options,
          active: submitted && Boolean(primaryAbandoned || secondaryActive),
          currentRuntimeTask: submitted ? secondary : null,
          paneKey: 'runtime:late-secondary',
        })
        const failed = useWorkbenchCloudProjectContext({
          ...options,
          active: false,
          currentRuntimeTask: submitted && reopenFailure !== false ? failure : null,
          paneKey: 'runtime:late-failure',
        })
        return { source, second, failed }
      },
      { initialProps: { submitted: false } }
    )
    expect(listCloudProjects).toHaveBeenCalledTimes(1)
    let onParallelTaskReady: ReturnType<
      typeof result.current.source.prepareSubmission
    >['onParallelTaskReady']
    act(() => {
      const submission = result.current.source.prepareSubmission('Compare models')
      submission.onRuntimeTaskCreated(primary)
      if (primaryAbandoned) submission.onRuntimeTaskCreationAbandoned?.(primary)
      onParallelTaskReady = submission.onParallelTaskReady
    })
    rerender({ submitted: true })
    act(() => {
      onParallelTaskReady?.(secondary, onError)
      onParallelTaskReady?.(failure, onError)
    })
    if (archiveSecondary) {
      archiveRuntimeConversation(secondary)
      onTestFinished(() => unmarkRuntimeConversationArchived(secondary))
    }
    expect(trackProjectTask).not.toHaveBeenCalled()
    if (multipleCatalogs) {
      await act(async () => otherCatalog.resolve({ items: [] }))
      expect(result.current.source.todoBindingError).toBeNull()
      expect(onError).not.toHaveBeenCalled()
    }
    if (catalogRecovery) {
      await act(async () => failedCatalog.reject(new Error('Project list unavailable')))
      expect(result.current.source.todoBindingError).toBeTruthy()
      expect(result.current.second.todoBindingError).toBeTruthy()
      expect(onError).not.toHaveBeenCalled()
      if (catalogRecovery !== 'reopen') {
        const retryAction = result.current.source.projectSpaceContextRetryAction
        expect(retryAction?.onClick).toBeTypeOf('function')
        act(() => retryAction?.onClick())
      } else {
        rerender({ submitted: true, paused: true })
        rerender({ submitted: true })
      }
      expect(listCloudProjects).toHaveBeenCalledTimes(2)
      if (catalogRecovery === 'retry-again') {
        act(() => result.current.source.clearTodoBindingError())
        expect(result.current.source.todoBindingError).toBeNull()
        await act(async () => failedRetry.reject(new Error('Still unavailable')))
        expect(result.current.source.todoBindingError).toBeTruthy()
        expect(result.current.source.projectSpaceContextRetryAction).toBeDefined()
        act(() => result.current.source.projectSpaceContextRetryAction?.onClick())
        expect(listCloudProjects).toHaveBeenCalledTimes(3)
      }
      if (explicitAssociation) {
        const selected = () =>
          explicitAssociation === 'primary' ? result.current.source : result.current.second
        act(() => selected().handleSelectCloudProject(explicitBoard))
        await waitFor(() => expect(selected().taskBoardAssociation?.loading).toBe(false))
        act(() => {
          void selected().associateRuntimeTaskWithNewItem()
        })
        expect(selected().taskBoardAssociation?.pending).toBe(true)
      }
    }

    await act(async () => catalog.resolve({ items: available ? [board] : [] }))
    if (explicitAssociation) {
      const explicitAddress = explicitAssociation === 'primary' ? primary : secondary
      const otherAddress = explicitAssociation === 'primary' ? secondary : primary
      await waitFor(() => {
        expect(
          trackProjectTask.mock.calls.some(
            ([id, address]) => id === board.id && address.taskId === otherAddress.taskId
          )
        ).toBe(true)
      })
      expect(
        trackProjectTask.mock.calls.some(
          ([id, address]) => id === board.id && address.taskId === explicitAddress.taskId
        )
      ).toBe(false)
      await act(async () => explicitTracking.resolve())
    }
    if (!available) {
      expect(trackProjectTask).not.toHaveBeenCalled()
      if (configured) {
        expect(result.current.source.todoBindingError).toBeTruthy()
        expect(onError).toHaveBeenCalledTimes(2)
      } else {
        expect(result.current.source.todoBindingError).toBeNull()
        expect(onError).not.toHaveBeenCalled()
      }
      return
    }
    if (primaryBindingFails) {
      await waitFor(() => expect(trackProjectTask).toHaveBeenCalledTimes(3))
      expect(result.current.second.todoBindingError).toBeNull()
      rerender({ submitted: true, reopened: true })
      await waitFor(() => expect(result.current.source.todoBindingError).toBe(error.message))
      act(() => result.current.source.clearTodoBindingError())
      expect(result.current.source.todoBindingError).toBeNull()
      expect(trackProjectTask).toHaveBeenCalledTimes(3)
      return
    }
    await waitFor(() => {
      expect(result.current.source.boundCloudItem?.id).toBe(
        primaryAbandoned ? undefined : primary.taskId
      )
      expect(result.current.second.boundCloudItem?.id).toBe(
        archiveSecondary ? undefined : secondary.taskId
      )
      expect(onError).toHaveBeenCalledExactlyOnceWith(error)
    })
    expect(result.current.source.todoBindingError).toBeNull()
    expect(result.current.second.todoBindingError).toBeNull()
    if (explicitAssociation) {
      expect(result.current.source.boundCloudProject?.id).toBe(
        explicitAssociation === 'primary' ? explicitBoard.id : board.id
      )
      expect(result.current.second.boundCloudProject?.id).toBe(
        explicitAssociation === 'secondary' ? explicitBoard.id : board.id
      )
    }
    const expectedTracks = primaryAbandoned || archiveSecondary ? 2 : 3
    expect(trackProjectTask).toHaveBeenCalledTimes(expectedTracks)
    rerender({ submitted: true, reopenFailure: false })
    rerender({ submitted: true, reopenFailure: true })
    expect(trackProjectTask).toHaveBeenCalledTimes(expectedTracks)
  }
)

test('completes task association when the board items load during tracking', async () => {
  const board = project('tracking-board')
  const item = loopItem(board.id)
  const items = Promise.withResolvers<{ items: CloudLoopItem[] }>()
  const tracking = Promise.withResolvers<{ item: CloudLoopItem }>()
  const services = {
    deliveryApi: { listLoopItems: () => items.promise } as DeliveryApi,
    workspaceRuntimePort: cloudRuntimePort({ trackProjectTask: () => tracking.promise }),
  }
  const { result } = renderHook(() =>
    useWorkbenchCloudProjectContext({
      active: true,
      currentRuntimeTask: { deviceId: 'tracking-device', taskId: 'tracking-task' },
      defaultProjectSpace: null,
      paneKey: 'runtime:tracking-device:tracking-task',
      runtimeTaskTitle: 'Tracking task',
      services,
      userId: 1,
    })
  )

  act(() => result.current.handleSelectCloudProject(board))
  act(() => result.current.associateRuntimeTaskWithNewItem())
  await act(async () => items.resolve({ items: [item] }))
  expect(result.current.taskBoardAssociation).toMatchObject({ items: [item], pending: true })

  await act(async () => tracking.resolve({ item }))

  expect(result.current.taskBoardAssociation).toBeNull()
  expect(result.current.boundCloudItem?.id).toBe(item.id)
})

test('loads mention candidates once when the same project and issue are resolved again', async () => {
  const task = { deviceId: 'mention-device', taskId: 'mention-task' }
  const board = project('mention-board', 'local')
  let item = loopItem(board.id)
  const listLoopItems = vi.fn(async () => ({ items: [item] }))
  const services = {
    projectSpaceApis: {
      local: {
        listCloudFiles: async () => ({ items: [] }),
        listLoopItems,
        listDeliveries: async () => ({ items: [] }),
        findCloudContextForTask: async () => ({ project: { ...board }, loop_item: { ...item } }),
      } as DeliveryApi,
    },
  }
  const { result } = renderHook(() =>
    useWorkbenchCloudProjectContext({
      active: true,
      currentRuntimeTask: task,
      defaultProjectSpace: null,
      paneKey: 'runtime:mention-device:mention-task',
      runtimeTaskTitle: 'Mention task',
      services,
      userId: 1,
    })
  )
  await waitFor(() =>
    expect(result.current.visibleCloudMentionCandidates).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: `cloud-todo:${item.id}` })])
    )
  )

  item = { ...item, title: 'Updated issue title' }
  await act(async () =>
    publishProjectSpaceTaskContextChanged({ task, project: projectSpaceRef(board) })
  )
  expect(result.current.boundCloudItem?.title).toBe(item.title)
  expect(listLoopItems).toHaveBeenCalledTimes(1)

  item = { ...item, id: 'todo-2' }
  await act(async () =>
    publishProjectSpaceTaskContextChanged({ task, project: projectSpaceRef(board) })
  )
  expect(result.current.visibleCloudMentionCandidates).toEqual(
    expect.arrayContaining([expect.objectContaining({ key: `cloud-todo:${item.id}` })])
  )
  expect(listLoopItems).toHaveBeenCalledTimes(2)
})
