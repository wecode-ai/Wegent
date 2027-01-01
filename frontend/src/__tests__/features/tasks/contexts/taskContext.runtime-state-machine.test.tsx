// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, render, waitFor } from '@testing-library/react'

import { setupTaskSession } from './taskSessionFixture'

const {
  mockSocketContext,
  callbacks,
  mockedTaskApis,
  sessionProbe: contextProbe,
  createTask,
  renderTree,
} = setupTaskSession(42)
const { joinTask: mockJoinTask } = mockSocketContext

async function openRuntimeTask() {
  const view = render(renderTree())
  await waitFor(() => expect(contextProbe.current).not.toBeNull())
  act(() => {
    contextProbe.current?.selectTask(createTask())
  })
  await waitFor(() => expect(mockedTaskApis.getTaskDetail).toHaveBeenCalledWith(42))
  return view
}

async function listenForStatus() {
  render(renderTree())
  await waitFor(() => expect(callbacks.task?.onTaskStatus).toBeDefined())
  act(() => {
    contextProbe.current?.selectTask(createTask())
  })
  await waitFor(() => expect(contextProbe.current?.taskState?.taskId).toBe(42))
}

describe('TaskSessionContext runtime state machine sync', () => {
  beforeEach(() => {
    mockedTaskApis.getTaskRuntimeCheck.mockResolvedValue({
      task_id: 42,
      task_status: 'RUNNING',
      status_updated_at: '2026-05-31T10:00:00.000Z',
      active_stream: null,
    })
  })

  it.each([0, 17])(
    'keeps websocket task project %i out of unrelated personal history',
    async projectId => {
      mockedTaskApis.getPersonalTasksLite.mockResolvedValue({ total: 0, items: [] })
      render(renderTree())
      await waitFor(() => expect(callbacks.task?.onTaskCreated).toBeDefined())
      await waitFor(() => expect(contextProbe.current?.taskLoading).toBe(false))

      act(() => {
        callbacks.task?.onTaskCreated?.({
          task_id: 99,
          title: 'API task',
          team_id: 3,
          team_name: 'Test agent',
          created_at: '2026-01-01T00:00:00Z',
          project_id: projectId,
        })
      })

      const expectedTask = expect.objectContaining({ id: 99, project_id: projectId })
      expect(contextProbe.current?.tasks).toEqual([expectedTask])
      expect(contextProbe.current?.personalTasks).toEqual(projectId ? [] : [expectedTask])
      expect(mockedTaskApis.getTaskDetail).not.toHaveBeenCalled()
    }
  )

  it('updates selected task runtime from task status websocket events', async () => {
    await listenForStatus()

    act(() => {
      callbacks.task?.onTaskStatus?.({
        task_id: 42,
        status: 'COMPLETED',
        progress: 100,
        completed_at: '2026-05-31T10:00:00.000Z',
      })
    })

    await waitFor(() => {
      expect(contextProbe.current?.taskState?.runtime.taskStatus).toBe('COMPLETED')
    })
    expect(contextProbe.current?.taskState?.runtime.lastStatusUpdatedAt).toBe(
      '2026-05-31T10:00:00.000Z'
    )
  })

  it('does not stamp active task runtime events with client time', async () => {
    await listenForStatus()

    act(() => {
      callbacks.task?.onTaskStatus?.({
        task_id: 42,
        status: 'RUNNING',
        progress: 50,
      })
    })

    await waitFor(() => {
      expect(contextProbe.current?.taskState?.runtime.taskStatus).toBe('RUNNING')
    })
    expect(contextProbe.current?.taskState?.runtime.lastStatusUpdatedAt).toBe(
      '2026-05-31T09:00:00.000Z'
    )
  })

  it('syncs selected task detail snapshots into the current state machine', async () => {
    await openRuntimeTask()

    expect(contextProbe.current?.taskState?.runtime.taskStatus).toBe('RUNNING')
  })

  it('checks runtime health and selected task detail when the socket reconnects', async () => {
    const { rerender } = await openRuntimeTask()

    mockedTaskApis.getTaskRuntimeCheck.mockClear()
    mockJoinTask.mockClear()
    mockedTaskApis.getPersonalTasksLite.mockClear()
    mockedTaskApis.getTaskDetail.mockClear()

    act(() => {
      mockSocketContext.isConnected = false
      rerender(renderTree())
    })

    act(() => {
      mockSocketContext.isConnected = true
      rerender(renderTree())
    })

    await waitFor(() => {
      expect(mockedTaskApis.getTaskRuntimeCheck).toHaveBeenCalledWith(42)
    })
    expect(mockedTaskApis.getPersonalTasksLite).toHaveBeenCalledWith({ page: 1, limit: 50 })
  })

  it('checks runtime health when the socket reconnect callback fires', async () => {
    await openRuntimeTask()

    mockedTaskApis.getTaskRuntimeCheck.mockClear()
    mockedTaskApis.getPersonalTasksLite.mockClear()

    act(() => {
      callbacks.reconnect?.()
    })

    await waitFor(() => {
      expect(mockedTaskApis.getTaskRuntimeCheck).toHaveBeenCalledWith(42)
    })
    expect(mockedTaskApis.getPersonalTasksLite).toHaveBeenCalledWith({ page: 1, limit: 50 })
  })

  it('uses the same health-check path when the page becomes visible after the hidden threshold', async () => {
    await openRuntimeTask()

    mockedTaskApis.getTaskRuntimeCheck.mockClear()
    mockJoinTask.mockClear()
    mockedTaskApis.getPersonalTasksLite.mockClear()
    mockedTaskApis.getTaskDetail.mockClear()

    act(() => {
      callbacks.visible?.(3000)
    })

    await waitFor(() => {
      expect(mockedTaskApis.getTaskRuntimeCheck).toHaveBeenCalledWith(42)
    })
    expect(mockedTaskApis.getPersonalTasksLite).toHaveBeenCalledWith({ page: 1, limit: 50 })
  })

  it('checks runtime before waking the socket when the page becomes visible while disconnected', async () => {
    mockedTaskApis.getTaskRuntimeCheck.mockResolvedValue({
      task_id: 42,
      task_status: 'RUNNING',
      status_updated_at: '2026-05-31T10:00:00.000Z',
      active_stream: {
        subtask_id: 77,
        cursor: 12,
        last_activity_at: '2026-05-31T10:00:01.000Z',
      },
    })
    const { rerender } = await openRuntimeTask()

    mockedTaskApis.getTaskRuntimeCheck.mockClear()
    mockSocketContext.ensureConnected.mockClear()
    mockJoinTask.mockClear()

    act(() => {
      mockSocketContext.isConnected = false
      rerender(renderTree())
    })

    act(() => {
      callbacks.visible?.(3000)
    })

    await waitFor(() => {
      expect(mockedTaskApis.getTaskRuntimeCheck).toHaveBeenCalledWith(42)
    })
    expect(mockSocketContext.ensureConnected).toHaveBeenCalledTimes(1)
    expect(mockedTaskApis.getTaskRuntimeCheck.mock.invocationCallOrder[0]).toBeLessThan(
      mockSocketContext.ensureConnected.mock.invocationCallOrder[0]
    )
    expect(mockJoinTask).not.toHaveBeenCalled()

    act(() => {
      mockSocketContext.isConnected = true
      rerender(renderTree())
    })

    await waitFor(() => {
      expect(mockedTaskApis.getTaskRuntimeCheck).toHaveBeenCalledTimes(2)
    })
    expect(mockJoinTask).toHaveBeenCalledWith(42, {
      forceRefresh: true,
      afterMessageId: undefined,
      resumeFromCursor: 0,
      activeStreamSubtaskId: 77,
    })
  })

  it('refreshes server snapshots even if runtime health check is still pending', async () => {
    mockedTaskApis.getTaskRuntimeCheck.mockImplementationOnce(() => new Promise(() => {}))

    await openRuntimeTask()

    mockedTaskApis.getPersonalTasksLite.mockClear()
    mockedTaskApis.getTaskDetail.mockClear()

    act(() => {
      callbacks.visible?.(3000)
    })

    await waitFor(() => {
      expect(mockedTaskApis.getPersonalTasksLite).toHaveBeenCalledWith({ page: 1, limit: 50 })
    })
    expect(mockedTaskApis.getTaskDetail).not.toHaveBeenCalled()
  })
})
