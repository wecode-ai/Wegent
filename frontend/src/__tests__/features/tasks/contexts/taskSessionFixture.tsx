// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, render, waitFor } from '@testing-library/react'
import { runtimeTask, taskListResponse } from './taskListFixtures'
import { taskApis } from '@/apis/tasks'
import { TaskSessionProvider, useTaskSession } from '@/features/tasks/session/TaskSession'
import type { Task, TaskDetail } from '@/types/api'
import type { TaskCreatedPayload, TaskStatusPayload } from '@/types/socket'

const mockCallbacks: {
  task?: {
    onTaskCreated?: (payload: TaskCreatedPayload) => void
    onTaskStatus?: (payload: TaskStatusPayload) => void
  }
  chat?: {
    onChatStart?: (payload: {
      task_id: number
      subtask_id: number
      bot_name?: string
      shell_type?: string
      message_id?: number
    }) => void
  }
  visible?: (wasHiddenFor: number) => void
  reconnect?: () => void
} = {}

const mockSocketContext = {
  registerTaskHandlers: jest.fn(handlers => {
    mockCallbacks.task = handlers
    return jest.fn()
  }),
  isConnected: true,
  joinTask: jest.fn(),
  leaveTask: jest.fn(),
  sendChatMessage: jest.fn(),
  cancelChatStream: jest.fn(),
  registerChatHandlers: jest.fn(handlers => {
    mockCallbacks.chat = handlers
    return jest.fn()
  }),
  registerSkillHandlers: jest.fn(() => jest.fn()),
  sendSkillResponse: jest.fn(),
  ensureConnected: jest.fn(),
  onReconnect: jest.fn((callback: () => void) => {
    mockCallbacks.reconnect = callback
    return jest.fn()
  }),
}

jest.mock('@/contexts/SocketContext', () => ({
  useSocket: () => mockSocketContext,
}))

jest.mock('@/apis/tasks', () => ({
  taskApis: {
    getTasksLite: jest.fn(),
    getGroupTasksLite: jest.fn(),
    getPersonalTasksLite: jest.fn(),
    searchTasks: jest.fn(),
    getTaskDetail: jest.fn(),
    getTaskRuntimeCheck: jest.fn(),
  },
}))

jest.mock('@/hooks/usePageVisibility', () => ({
  usePageVisibility: jest.fn(options => {
    mockCallbacks.visible = options.onVisible
    return {
      isVisible: true,
      wasHidden: false,
      hiddenAt: null,
      lastHiddenDuration: null,
    }
  }),
}))

const sessionProbe: {
  current: ReturnType<typeof useTaskSession> | null
} = {
  current: null,
}

function SessionProbe() {
  sessionProbe.current = useTaskSession()
  return null
}

export function setupTaskSession(id: number) {
  const mockedTaskApis = jest.mocked(taskApis)
  const createTask = (overrides?: Partial<Task>) => runtimeTask(id, overrides)
  const createTaskDetail = (overrides: Partial<TaskDetail> = {}): TaskDetail =>
    ({
      ...createTask(overrides),
      user: {
        id: 1,
        user_name: 'user',
        email: 'user@example.com',
        is_active: true,
        created_at: '2026-05-31T09:00:00.000Z',
        updated_at: '2026-05-31T09:00:00.000Z',
        git_info: [],
      },
      team: {
        id: 1,
        name: 'team',
        description: '',
        bots: [],
        workflow: {},
        is_active: true,
        user_id: 1,
        created_at: '2026-05-31T09:00:00.000Z',
        updated_at: '2026-05-31T09:00:00.000Z',
      },
      ...overrides,
    }) as TaskDetail

  beforeEach(() => {
    jest.clearAllMocks()
    sessionProbe.current = null
    mockCallbacks.task = undefined
    mockCallbacks.chat = undefined
    mockCallbacks.visible = undefined
    mockCallbacks.reconnect = undefined
    mockSocketContext.isConnected = true
    mockSocketContext.joinTask.mockResolvedValue({ subtasks: [] })
    mockedTaskApis.getGroupTasksLite.mockResolvedValue(taskListResponse([]))
    mockedTaskApis.getPersonalTasksLite.mockResolvedValue(taskListResponse([createTask()]))
    mockedTaskApis.getTasksLite.mockResolvedValue(taskListResponse([]))
    mockedTaskApis.searchTasks.mockResolvedValue(taskListResponse([]))
    mockedTaskApis.getTaskDetail.mockResolvedValue(createTaskDetail())
  })

  const renderTree = () => (
    <TaskSessionProvider>
      <SessionProbe />
    </TaskSessionProvider>
  )

  async function renderSession() {
    render(renderTree())

    await waitFor(() => {
      expect(sessionProbe.current).not.toBeNull()
    })
  }

  async function openTask() {
    await renderSession()
    act(() => {
      sessionProbe.current?.selectTask(createTask())
    })
  }

  return {
    mockedTaskApis,
    mockSocketContext,
    callbacks: mockCallbacks,
    sessionProbe,
    createTask,
    createTaskDetail,
    renderTree,
    renderSession,
    openTask,
  }
}
