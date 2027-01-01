// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, render, waitFor } from '@testing-library/react'

import { setupTaskSession } from './taskSessionFixture'
import { ApiError } from '@/apis/client'
import type { taskApis } from '@/apis/tasks'
import type { Task, TaskDetail } from '@/types/api'

const {
  mockedTaskApis,
  mockSocketContext,
  callbacks,
  sessionProbe,
  createTask,
  createTaskDetail,
  renderTree,
  renderSession,
  openTask,
} = setupTaskSession(713)
const { joinTask: mockJoinTask, leaveTask: mockLeaveTask } = mockSocketContext

describe('TaskSessionProvider', () => {
  beforeEach(() => {
    mockedTaskApis.getTaskRuntimeCheck.mockResolvedValue({
      task_id: 713,
      task_status: 'RUNNING',
      status_updated_at: '2026-06-01T10:00:00.000Z',
      active_stream: {
        subtask_id: 77,
        cursor: 10,
        last_activity_at: '2026-06-01T10:00:01.000Z',
      },
    })
  })

  it('opens the task room immediately when selecting a task without runtime check gating', async () => {
    await openTask()

    await waitFor(() => {
      expect(mockJoinTask).toHaveBeenCalledWith(
        713,
        expect.objectContaining({ forceRefresh: true })
      )
    })

    expect(mockedTaskApis.getTaskDetail).toHaveBeenCalledWith(713)
    expect(mockedTaskApis.getTaskRuntimeCheck).not.toHaveBeenCalled()
  })

  it('stores bot_name from chat start events in the current streaming message', async () => {
    mockJoinTask.mockImplementation(() => new Promise(() => {}))
    mockedTaskApis.getTaskDetail.mockImplementation(() => new Promise(() => {}))

    render(renderTree())

    await waitFor(() => {
      expect(sessionProbe.current).not.toBeNull()
      expect(callbacks.chat?.onChatStart).toBeDefined()
    })

    act(() => {
      sessionProbe.current?.selectTask(createTask())
    })

    act(() => {
      callbacks.chat?.onChatStart?.({
        task_id: 713,
        subtask_id: 714,
        bot_name: 'Planner Bot',
        shell_type: 'Chat',
        message_id: 2,
      })
    })

    expect(sessionProbe.current?.messages.get('ai-714')?.botName).toBe('Planner Bot')
  })

  it('loads task detail after a new chat message resolves to a real task id', async () => {
    mockSocketContext.sendChatMessage.mockResolvedValue({
      task_id: 713,
      subtask_id: 714,
      message_id: 1,
    })

    await renderSession()

    mockedTaskApis.getTaskDetail.mockClear()

    await act(async () => {
      await sessionProbe.current?.sendMessage(
        {
          message: 'hello',
          team_id: 1,
          task_type: 'task',
        },
        {
          immediateTaskId: -1,
        }
      )
    })

    await waitFor(() => {
      expect(mockedTaskApis.getTaskDetail).toHaveBeenCalledWith(713)
    })
  })

  it('uses runtime check only for later consistency recovery', async () => {
    await openTask()

    await waitFor(() => {
      expect(mockJoinTask).toHaveBeenCalledTimes(1)
    })

    mockedTaskApis.getTaskRuntimeCheck.mockClear()
    mockJoinTask.mockClear()

    act(() => {
      callbacks.visible?.(3000)
    })

    await waitFor(() => {
      expect(mockedTaskApis.getTaskRuntimeCheck).toHaveBeenCalledWith(713)
    })

    await waitFor(() => {
      expect(mockJoinTask).toHaveBeenCalledWith(
        713,
        expect.objectContaining({
          forceRefresh: true,
          activeStreamSubtaskId: 77,
        })
      )
    })
  })

  it('keeps pending recovery and joins after the socket connects', async () => {
    mockSocketContext.isConnected = false

    const { rerender } = render(renderTree())

    await waitFor(() => {
      expect(sessionProbe.current).not.toBeNull()
    })

    act(() => {
      sessionProbe.current?.selectTask(createTask())
    })

    await waitFor(() => {
      expect(sessionProbe.current?.taskState?.phase).toBe('waiting_socket')
    })
    expect(mockJoinTask).not.toHaveBeenCalled()

    act(() => {
      mockSocketContext.isConnected = true
      rerender(renderTree())
    })

    await waitFor(() => {
      expect(mockJoinTask).toHaveBeenCalledWith(
        713,
        expect.objectContaining({ forceRefresh: true })
      )
    })
  })

  it('clears stale task detail immediately when switching tasks', async () => {
    const nextTask = createTask({ id: 714, title: 'Next task' })
    let resolveNextDetail: (detail: TaskDetail) => void = () => {}

    mockedTaskApis.getTaskDetail.mockImplementation(taskId => {
      if (taskId === 714) {
        return new Promise<TaskDetail>(resolve => {
          resolveNextDetail = resolve
        })
      }
      return Promise.resolve(createTaskDetail())
    })

    await openTask()

    await waitFor(() => {
      expect(sessionProbe.current?.selectedTaskDetail?.id).toBe(713)
    })

    act(() => {
      sessionProbe.current?.selectTask(nextTask)
    })

    await waitFor(() => {
      expect(sessionProbe.current?.taskState?.taskId).toBe(714)
    })
    expect(sessionProbe.current?.selectedTaskDetail).toBeNull()

    act(() => {
      resolveNextDetail(createTaskDetail({ id: 714, title: 'Next task' }))
    })

    await waitFor(() => {
      expect(sessionProbe.current?.selectedTaskDetail?.id).toBe(714)
    })
  })

  it('clears all current task state when selecting no task', async () => {
    mockedTaskApis.getTaskRuntimeCheck.mockResolvedValue({
      task_id: 713,
      task_status: 'RUNNING',
      status_updated_at: '2026-05-31T10:00:00.000Z',
      active_stream: { subtask_id: 88, cursor: 12 },
    })

    await openTask()

    await waitFor(() => {
      expect(sessionProbe.current?.selectedTaskDetail?.id).toBe(713)
    })

    await act(async () => {
      await sessionProbe.current?.recoverCurrentTask('manual-refresh')
    })

    expect(sessionProbe.current?.taskRuntimeSnapshot?.task_id).toBe(713)

    act(() => {
      sessionProbe.current?.selectTask(null)
    })

    expect(sessionProbe.current?.selectedTask).toBeNull()
    expect(sessionProbe.current?.selectedTaskDetail).toBeNull()
    expect(sessionProbe.current?.taskRuntimeSnapshot).toBeNull()
    expect(sessionProbe.current?.taskState).toBeNull()
  })

  it('ignores stale task detail when a task load finishes after starting a new conversation', async () => {
    let resolveDetail: (detail: TaskDetail) => void = () => {}
    mockedTaskApis.getTaskDetail.mockImplementation(
      () =>
        new Promise<TaskDetail>(resolve => {
          resolveDetail = resolve
        })
    )

    await openTask()

    await waitFor(() => {
      expect(sessionProbe.current?.taskState?.taskId).toBe(713)
    })

    act(() => {
      sessionProbe.current?.selectTask(null)
    })

    await act(async () => {
      resolveDetail(createTaskDetail())
    })

    expect(sessionProbe.current?.selectedTask).toBeNull()
    expect(sessionProbe.current?.selectedTaskDetail).toBeNull()
    expect(sessionProbe.current?.taskState).toBeNull()
  })

  it('ignores stale runtime snapshots when runtime check finishes after starting a new conversation', async () => {
    let resolveRuntime: (
      snapshot: Awaited<ReturnType<typeof taskApis.getTaskRuntimeCheck>>
    ) => void = () => {}
    mockedTaskApis.getTaskRuntimeCheck.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveRuntime = resolve
        })
    )

    await openTask()

    await waitFor(() => {
      expect(sessionProbe.current?.selectedTaskDetail?.id).toBe(713)
    })

    let recoveryPromise: Promise<void> | undefined
    act(() => {
      recoveryPromise = sessionProbe.current?.recoverCurrentTask('manual-refresh')
    })

    act(() => {
      sessionProbe.current?.selectTask(null)
    })

    await act(async () => {
      resolveRuntime({
        task_id: 713,
        task_status: 'COMPLETED',
        status_updated_at: '2026-06-01T10:00:00.000Z',
        active_stream: null,
      })
      await recoveryPromise
    })

    expect(sessionProbe.current?.selectedTask).toBeNull()
    expect(sessionProbe.current?.selectedTaskDetail).toBeNull()
    expect(sessionProbe.current?.taskRuntimeSnapshot).toBeNull()
    expect(sessionProbe.current?.taskState).toBeNull()
  })

  it('clears access denied state when selecting no task', async () => {
    mockedTaskApis.getTaskDetail.mockRejectedValue(new ApiError('Forbidden', 403))

    await openTask()

    await waitFor(() => {
      expect(sessionProbe.current?.accessDenied).toBe(true)
    })

    act(() => {
      sessionProbe.current?.selectTask(null)
    })

    expect(sessionProbe.current?.selectedTask).toBeNull()
    expect(sessionProbe.current?.selectedTaskDetail).toBeNull()
    expect(sessionProbe.current?.taskRuntimeSnapshot).toBeNull()
    expect(sessionProbe.current?.taskState).toBeNull()
    expect(sessionProbe.current?.accessDenied).toBe(false)
  })

  it('ignores stale join results from the previous selected task', async () => {
    const previousTask = createTask({ id: 711, title: 'Previous task' })
    const nextTask = createTask({ id: 713, title: 'Next task' })
    let resolvePreviousJoin: (value: {
      subtasks: Array<Record<string, unknown>>
    }) => void = () => {}

    mockJoinTask.mockImplementation(taskId => {
      if (taskId === 711) {
        return new Promise(resolve => {
          resolvePreviousJoin = resolve
        })
      }
      return Promise.resolve({
        subtasks: [
          {
            id: 99,
            role: 'TEAM',
            status: 'COMPLETED',
            result: { value: 'next task answer' },
            message_id: 9,
            created_at: '2026-06-01T10:00:00.000Z',
            updated_at: '2026-06-01T10:00:00.000Z',
            completed_at: '2026-06-01T10:00:00.000Z',
            bots: [],
          },
        ],
      })
    })

    await renderSession()

    act(() => {
      sessionProbe.current?.selectTask(previousTask)
    })

    await waitFor(() => {
      expect(mockJoinTask).toHaveBeenCalledWith(
        711,
        expect.objectContaining({ forceRefresh: true })
      )
    })

    act(() => {
      sessionProbe.current?.selectTask(nextTask)
    })

    await waitFor(() => {
      expect(sessionProbe.current?.taskState?.taskId).toBe(713)
    })

    act(() => {
      resolvePreviousJoin({
        subtasks: [
          {
            id: 88,
            role: 'TEAM',
            status: 'COMPLETED',
            result: { value: 'previous task answer' },
            message_id: 8,
            created_at: '2026-06-01T09:00:00.000Z',
            updated_at: '2026-06-01T09:00:00.000Z',
            completed_at: '2026-06-01T09:00:00.000Z',
            bots: [],
          },
        ],
      })
    })

    await waitFor(() => {
      expect(sessionProbe.current?.messages.get('ai-99')?.content).toBe('next task answer')
    })
    expect(sessionProbe.current?.taskState?.taskId).toBe(713)
    expect(sessionProbe.current?.messages.has('ai-88')).toBe(false)
    expect(mockLeaveTask).toHaveBeenCalledWith(711)
  })

  it('does not reopen the current task when URL sync selects the same task again', async () => {
    let resolveJoin: (value: { subtasks: Array<Record<string, unknown>> }) => void = () => {}
    mockJoinTask.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveJoin = resolve
        })
    )

    await renderSession()

    act(() => {
      sessionProbe.current?.selectTask(createTask({ id: 713, title: 'Full task' }))
    })

    await waitFor(() => {
      expect(mockJoinTask).toHaveBeenCalledTimes(1)
    })

    act(() => {
      sessionProbe.current?.selectTask({ id: 713 } as Task)
    })

    act(() => {
      resolveJoin({ subtasks: [] })
    })

    await waitFor(() => {
      expect(sessionProbe.current?.taskState?.phase).toBe('ready')
    })
    expect(mockJoinTask).toHaveBeenCalledTimes(1)
  })

  it('keeps selectTask stable after selecting a task', async () => {
    await renderSession()

    const initialSelectTask = sessionProbe.current?.selectTask

    act(() => {
      sessionProbe.current?.selectTask(createTask())
    })

    await waitFor(() => {
      expect(sessionProbe.current?.taskState?.taskId).toBe(713)
    })

    expect(sessionProbe.current?.selectTask).toBe(initialSelectTask)
  })
})
