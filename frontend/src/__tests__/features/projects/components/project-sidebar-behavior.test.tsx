// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ApiError, apiClient } from '@/apis/client'
import { projectApis } from '@/apis/projects'
import { taskApis } from '@/apis/tasks'
import { ProjectDeleteDialog } from '@/features/projects/components/ProjectDeleteDialog'
import { ProjectSection } from '@/features/projects/components/ProjectSection'
import TaskMenu from '@/features/tasks/components/sidebar/TaskMenu'
import type { ProjectTask, ProjectWithTasks } from '@/types/api'

const pushMock = jest.fn()
const replaceMock = jest.fn()
const addTaskToProjectMock = jest.fn()
const removeTaskFromProjectMock = jest.fn()
const refreshProjectsMock = jest.fn()
const refreshTasksMock = jest.fn()
const deleteProjectMock = jest.fn()
const toggleProjectExpandedMock = jest.fn()
const setProjectSectionCollapsedMock = jest.fn()
const setSelectedProjectTaskIdMock = jest.fn()
const setSelectedTaskMock = jest.fn()
const loadProjectTasksMock = jest.fn()
const reloadProjectTasksMock = jest.fn()
let selectedProjectTaskMock: ProjectTask | null = null
let projectTaskPagesMock: Record<
  number,
  { loading: boolean; loaded: boolean; hasMore: boolean; error?: string }
> = {}
let isWorkspaceEnabledMock = true

const pathlessProject: ProjectWithTasks = {
  id: 1,
  user_id: 7,
  name: 'pathless-project',
  description: '',
  color: null,
  sort_order: 1,
  is_expanded: true,
  task_count: 1,
  config: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  tasks: [
    {
      task_id: 101,
      task_title: 'pathless task',
      task_status: 'COMPLETED',
      device_id: 'device-2',
      is_group_chat: false,
      project_id: 1,
    },
  ],
}

const workspaceProject: ProjectWithTasks = {
  id: 2,
  user_id: 7,
  name: 'workspace-project',
  description: '',
  color: null,
  sort_order: 2,
  is_expanded: true,
  task_count: 1,
  config: {
    mode: 'workspace',
    execution: {
      targetType: 'local',
      deviceId: 'device-1',
    },
    workspace: {
      source: 'local_path',
      localPath: '/Users/example/workspace-project',
    },
  },
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  tasks: [
    {
      task_id: 202,
      task_title: 'workspace task',
      task_status: 'COMPLETED',
      is_group_chat: false,
      project_id: 2,
    },
  ],
}

const projects = [pathlessProject, workspaceProject]
const originalPathlessTasks = pathlessProject.tasks

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: pushMock,
    replace: replaceMock,
  }),
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      key === 'delete.progressCount' || key === 'delete.unconfirmed'
        ? `${key}:${options?.count}`
        : key,
  }),
}))

jest.mock('@/contexts/DeviceContext', () => ({
  useDevices: () => ({
    devices: [],
  }),
}))

jest.mock('@/components/ui/dropdown', () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  DropdownMenuPortal: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuSub: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSubContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuSubTrigger: ({ children }: { children: React.ReactNode }) => (
    <button type="button">{children}</button>
  ),
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

jest.mock('@/features/tasks/session/TaskSession', () => ({
  useTaskSession: () => ({
    selectTask: setSelectedTaskMock,
    refreshTasks: refreshTasksMock,
  }),
}))

jest.mock('@/features/projects/contexts/projectContext', () => ({
  useProjectContext: () => ({
    projects,
    isLoading: false,
    expandedProjects: new Set(projects.map(project => project.id)),
    toggleProjectExpanded: toggleProjectExpandedMock,
    isProjectSectionCollapsed: false,
    setProjectSectionCollapsed: setProjectSectionCollapsedMock,
    selectedProjectTaskId: selectedProjectTaskMock?.task_id ?? null,
    selectedProjectTask: selectedProjectTaskMock,
    setSelectedProjectTaskId: setSelectedProjectTaskIdMock,
    refreshProjects: refreshProjectsMock,
    createProject: jest.fn(),
    updateProject: jest.fn(),
    deleteProject: deleteProjectMock,
    addTaskToProject: addTaskToProjectMock,
    removeTaskFromProject: removeTaskFromProjectMock,
    projectTaskIds: new Set([101, 202]),
    isWorkspaceEnabled: isWorkspaceEnabledMock,
    projectTaskPages: projectTaskPagesMock,
    loadProjectTasks: loadProjectTasksMock,
    reloadProjectTasks: reloadProjectTasksMock,
  }),
}))

jest.mock('@/features/projects/components/DroppableProject', () => ({
  DroppableProject: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@/features/projects/components/DraggableProjectTask', () => ({
  DraggableProjectTask: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@/features/projects/components/ProjectCreateDialog', () => ({
  ProjectCreateDialog: ({ open, mode }: { open: boolean; mode?: 'group' | 'workspace' }) =>
    open ? <div data-testid="project-create-dialog-mode">{mode}</div> : null,
}))

jest.mock('@/features/tasks/components/sidebar/SearchDialog', () => ({
  __esModule: true,
  default: ({
    open,
    projectId,
    projectName,
    onOpenChange,
    onProjectTaskSelect,
  }: {
    open: boolean
    projectId: number
    projectName: string
    onOpenChange: (open: boolean) => void
    onProjectTaskSelect: (task: ProjectTask) => void
  }) =>
    open ? (
      <div data-testid="project-search-dialog" data-project-id={projectId}>
        {projectName}
        <button
          type="button"
          data-testid="select-project-search-result"
          onClick={() => {
            onOpenChange(false)
            onProjectTaskSelect({
              task_id: 909,
              task_title: 'Task outside the loaded group page',
              task_status: 'COMPLETED',
              project_id: projectId,
              device_id: projectId === 1 ? 'device-2' : undefined,
              is_group_chat: false,
            })
          }}
        >
          Select result
        </button>
      </div>
    ) : null,
}))

jest.mock('@/components/common/TaskInlineRename', () => ({
  TaskInlineRename: () => <input aria-label="rename task" />,
}))

describe('project sidebar behavior', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    deleteProjectMock.mockResolvedValue(true)
    isWorkspaceEnabledMock = true
    selectedProjectTaskMock = null
    loadProjectTasksMock.mockResolvedValue(undefined)
    projectTaskPagesMock = {
      1: { loading: false, loaded: true, hasMore: false },
      2: { loading: false, loaded: true, hasMore: false },
    }
    pathlessProject.tasks = originalPathlessTasks
  })

  test('renders the unified project section expanded by default', () => {
    render(<ProjectSection onTaskSelect={jest.fn()} />)

    expect(screen.getByTestId('project-section-header')).toHaveClass('h-6')
    expect(screen.getByText('workspaceSection.title')).toBeInTheDocument()
    expect(screen.queryByText('section.title')).not.toBeInTheDocument()
    expect(screen.queryByText('(2)')).not.toBeInTheDocument()
    expect(screen.getByTestId('project-section-list')).toHaveClass('mt-1', 'space-y-0.5')
    expect(screen.getByText('pathless-project')).toBeInTheDocument()
    expect(screen.getByText('workspace-project')).toBeInTheDocument()
    expect(screen.getByTestId('conversation-group-icon')).toHaveClass('lucide-folder-open')
    expect(screen.getByTestId('workspace-project-icon')).toHaveClass('lucide-folder-kanban')

    fireEvent.click(screen.getByTestId('project-section-toggle'))
    expect(setProjectSectionCollapsedMock).toHaveBeenCalledTimes(1)
  })

  test('keeps workspace projects and creation available regardless of the workspace whitelist', () => {
    isWorkspaceEnabledMock = false

    render(<ProjectSection onTaskSelect={jest.fn()} />)

    expect(screen.getByText('pathless-project')).toBeInTheDocument()
    expect(screen.getByText('workspace-project')).toBeInTheDocument()
    expect(screen.getByTestId('create-workspace-project-button')).toBeInTheDocument()
    expect(screen.getByTestId('create-workspace-project-menu-item')).toBeInTheDocument()
  })

  test('opens group and workspace creation from the shared create menu', () => {
    render(<ProjectSection onTaskSelect={jest.fn()} />)

    expect(screen.getByTestId('create-workspace-project-menu-item')).toHaveTextContent(
      'workspaceCreate.title'
    )
    expect(screen.getByTestId('create-group-button')).toHaveTextContent('create.title')

    fireEvent.click(screen.getByTestId('create-group-button'))
    expect(screen.getByTestId('project-create-dialog-mode')).toHaveTextContent('group')

    fireEvent.click(screen.getByTestId('create-workspace-project-menu-item'))
    expect(screen.getByTestId('project-create-dialog-mode')).toHaveTextContent('workspace')
  })

  test.each([
    [1, 'pathless-project', '/devices/chat?taskId=909'],
    [2, 'workspace-project', '/devices/chat?taskId=909&projectId=2&deviceId=device-1'],
  ])('searches only project %s and keeps its task navigation', (id, name, target) => {
    const onTaskSelect = jest.fn()
    render(<ProjectSection onTaskSelect={onTaskSelect} />)

    fireEvent.click(screen.getByTestId(`project-search-tasks-${id}`))
    expect(screen.getByTestId('project-search-dialog')).toHaveAttribute(
      'data-project-id',
      String(id)
    )
    expect(screen.getByTestId('project-search-dialog')).toHaveTextContent(String(name))
    fireEvent.click(screen.getByTestId('select-project-search-result'))

    expect(setSelectedProjectTaskIdMock).toHaveBeenCalledWith(909)
    expect(pushMock).toHaveBeenCalledWith(target)
    expect(onTaskSelect).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('project-search-dialog')).not.toBeInTheDocument()
  })

  test('keeps a task awaiting cleanup visible without opening it', () => {
    pathlessProject.tasks = [{ ...originalPathlessTasks[0], pending_cleanup: true }]
    const onTaskSelect = jest.fn()
    render(<ProjectSection onTaskSelect={onTaskSelect} />)

    expect(screen.getByText('delete.pendingTask')).toBeInTheDocument()
    fireEvent.click(screen.getByText('pathless task'))
    expect(onTaskSelect).not.toHaveBeenCalled()
    expect(pushMock).not.toHaveBeenCalled()
  })

  test('loads an expanded group without mistaking unloaded tasks for an empty group', () => {
    pathlessProject.tasks = []
    projectTaskPagesMock[1] = { loading: false, loaded: false, hasMore: false }

    render(<ProjectSection />)

    expect(loadProjectTasksMock).toHaveBeenCalledWith(1)
    expect(screen.queryByText('section.noTasks')).not.toBeInTheDocument()
  })

  test('loads the next page using one load more control', () => {
    projectTaskPagesMock[1] = { loading: false, loaded: true, hasMore: true }

    render(<ProjectSection />)
    fireEvent.click(screen.getByTestId('project-tasks-load-more-1'))

    expect(loadProjectTasksMock).toHaveBeenCalledWith(1, true)
    expect(screen.getByText('pathless task')).toBeInTheDocument()
    expect(screen.queryByTestId('project-tasks-load-more-2')).not.toBeInTheDocument()
  })

  test('shows a selected task outside the loaded page without duplicating fetched tasks', () => {
    selectedProjectTaskMock = {
      task_id: 151,
      task_title: 'older selected task',
      task_status: 'COMPLETED',
      project_id: 1,
      is_group_chat: false,
    }
    const { rerender } = render(<ProjectSection />)

    expect(screen.getByText('older selected task').parentElement).toHaveClass('bg-primary/10')
    expect(screen.getByText('pathless task')).toBeInTheDocument()

    pathlessProject.tasks = [...originalPathlessTasks, selectedProjectTaskMock]
    rerender(<ProjectSection />)
    expect(screen.getAllByText('older selected task')).toHaveLength(1)
  })

  test('retries the failed page and disables the control during loading', () => {
    projectTaskPagesMock[1] = {
      loading: false,
      loaded: true,
      hasMore: true,
      error: 'Request failed',
    }
    const { rerender } = render(<ProjectSection />)

    fireEvent.click(screen.getByText('section.retryTasks'))
    expect(loadProjectTasksMock).toHaveBeenCalledWith(1, true)

    projectTaskPagesMock[1] = { loading: true, loaded: true, hasMore: true }
    rerender(<ProjectSection />)
    expect(screen.getByTestId('project-tasks-load-more-1')).toBeDisabled()
  })

  test('starts a new conversation inside either a group or a workspace project', () => {
    render(<ProjectSection onTaskSelect={jest.fn()} />)

    const newConversationButtons = screen.getAllByTestId('project-new-conversation-btn')
    expect(newConversationButtons).toHaveLength(2)
    expect(newConversationButtons[0]).toHaveClass('opacity-100')
    expect(screen.getAllByTestId('project-menu-new-conversation-btn')).toHaveLength(2)

    fireEvent.click(screen.getAllByTestId('project-menu-new-conversation-btn')[0])
    expect(pushMock).toHaveBeenLastCalledWith('/chat?conversationGroupId=1')

    fireEvent.click(newConversationButtons[1])
    expect(pushMock).toHaveBeenLastCalledWith('/devices/chat?projectId=2&deviceId=device-1')
    expect(setSelectedProjectTaskIdMock).toHaveBeenCalledWith(null)
    expect(setSelectedTaskMock).toHaveBeenCalledWith(null)
  })

  test('opens workspace project tasks in device chat from the unified section', () => {
    render(<ProjectSection onTaskSelect={jest.fn()} />)

    fireEvent.click(screen.getByText('workspace task'))

    expect(pushMock).toHaveBeenCalledWith('/devices/chat?taskId=202&projectId=2&deviceId=device-1')
  })

  test('keeps a grouped device conversation on the device chat page', () => {
    render(<ProjectSection onTaskSelect={jest.fn()} />)

    fireEvent.click(screen.getByText('pathless task'))

    expect(pushMock).toHaveBeenCalledWith('/devices/chat?taskId=101')
    expect(toggleProjectExpandedMock).not.toHaveBeenCalled()
  })

  test('ordinary task menu imports only into pathless projects', () => {
    render(
      <TaskMenu
        taskId={303}
        handleCopyTaskId={jest.fn()}
        handleDeleteTask={jest.fn()}
        isGroupChat={false}
      />
    )

    expect(screen.getByText('pathless-project')).toBeInTheDocument()
    expect(screen.queryByText('workspace-project')).not.toBeInTheDocument()
  })

  test('ordinary task menu starts bulk deletion from the current task', () => {
    const onSelectMultiple = jest.fn()

    render(
      <TaskMenu
        taskId={303}
        handleCopyTaskId={jest.fn()}
        handleDeleteTask={jest.fn()}
        onSelectMultiple={onSelectMultiple}
        isGroupChat={false}
      />
    )

    const deleteTaskAction = screen.getByText('common:tasks.delete_task')
    const bulkDeleteAction = screen.getByText('history:actions.bulk_delete')

    expect(
      deleteTaskAction.compareDocumentPosition(bulkDeleteAction) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    fireEvent.click(bulkDeleteAction)

    expect(onSelectMultiple).toHaveBeenCalledWith(303)
  })

  test('closes the delete dialog after deleting a project', async () => {
    const handleOpenChange = jest.fn()

    render(
      <ProjectDeleteDialog open={true} onOpenChange={handleOpenChange} project={pathlessProject} />
    )

    fireEvent.click(screen.getByText('delete.confirm'))

    await waitFor(() => {
      expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id)
      expect(handleOpenChange).toHaveBeenCalledWith(false)
    })
  })

  test.each([
    ['incomplete', { task_ids: ['1'], count: 2, next_cursor: 'page-two' }],
    ['string instead of IDs', { task_ids: '42', count: 2 }],
    ['invalid scope flag', { task_ids: ['1', '2'], count: 2, has_more_tasks: 'true' }],
  ])('does not send a delete request for a scope with %s', async (_label, response) => {
    const taskIds = ['1', '2']
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: taskIds.length })
    jest
      .spyOn(apiClient, 'get')
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce({ task_ids: taskIds, count: taskIds.length })
    const bulkDelete = jest.spyOn(taskApis, 'bulkDeleteProjectTasks').mockResolvedValue({
      deleted_task_ids: taskIds,
      failed_task_ids: [],
    })
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
      const confirm = screen.getByTestId('project-delete-confirm')
      await waitFor(() => expect(confirm).toBeEnabled())
      fireEvent.click(confirm)
      await screen.findByText('delete.requestFailed')
      expect(bulkDelete).not.toHaveBeenCalled()
      expect(deleteProjectMock).not.toHaveBeenCalled()

      fireEvent.click(screen.getByTestId('project-delete-confirm'))
      await waitFor(() => expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true))
      expect(bulkDelete).toHaveBeenCalledWith(pathlessProject.id, taskIds)
    } finally {
      jest.restoreAllMocks()
    }
  })

  test('requires reconfirmation on scope growth, then deletes later batches before retrying failures', async () => {
    jest.useFakeTimers()
    const taskIds = Array.from({ length: 13 }, (_, index) => String(index + 1))
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: taskIds.length - 1 })
    const scope = jest
      .spyOn(projectApis, 'getTaskDeletionScope')
      .mockResolvedValue({ task_ids: taskIds, count: taskIds.length })
    const bulkDelete = jest
      .spyOn(taskApis, 'bulkDeleteProjectTasks')
      .mockResolvedValueOnce({
        deleted_task_ids: taskIds.slice(1, 10),
        failed_task_ids: [taskIds[0]],
      })
      .mockImplementation(async (_projectId, ids) => ({
        deleted_task_ids: ids,
        failed_task_ids: [],
      }))
    const handleOpenChange = jest.fn()
    try {
      render(<ProjectDeleteDialog open onOpenChange={handleOpenChange} project={pathlessProject} />)
      fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
      const confirm = screen.getByTestId('project-delete-confirm')
      await waitFor(() => expect(confirm).toBeEnabled())
      expect(scope).not.toHaveBeenCalled()
      fireEvent.click(confirm)
      await screen.findByText('delete.previewChanged')
      expect(bulkDelete).not.toHaveBeenCalled()

      await act(async () => fireEvent.click(screen.getByTestId('project-delete-confirm')))
      expect(bulkDelete).toHaveBeenCalledTimes(1)
      expect(bulkDelete).toHaveBeenCalledWith(pathlessProject.id, taskIds.slice(0, 10))
      expect(scope).toHaveBeenCalledTimes(2)
      await act(async () => jest.advanceTimersByTimeAsync(50))
      expect(bulkDelete).toHaveBeenNthCalledWith(2, pathlessProject.id, taskIds.slice(10))
      expect(deleteProjectMock).not.toHaveBeenCalled()
      expect(handleOpenChange).not.toHaveBeenCalled()

      await act(async () => jest.advanceTimersByTimeAsync(5000))
      expect(handleOpenChange).toHaveBeenCalledWith(false)
      expect(scope).toHaveBeenCalledTimes(2)
      expect(bulkDelete).toHaveBeenLastCalledWith(pathlessProject.id, [taskIds[0]])
      expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true)
    } finally {
      jest.useRealTimers()
      jest.restoreAllMocks()
    }
  })

  test('continues after busy and queued tasks and retries only those tasks', async () => {
    jest.useFakeTimers()
    const ids = Array.from({ length: 11 }, (_, index) => String(index + 1))
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: ids.length })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({
      count: ids.length,
      task_ids: ids,
    })
    const bulkDelete = jest
      .spyOn(taskApis, 'bulkDeleteProjectTasks')
      .mockResolvedValueOnce({
        deleted_task_ids: ids.slice(2, 10),
        failed_task_ids: [],
        busy_task_ids: [ids[0]],
        queued_task_ids: [ids[1]],
      })
      .mockImplementation(async (_project, taskIds) => ({
        deleted_task_ids: taskIds,
        failed_task_ids: [],
      }))
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
      const confirm = screen.getByTestId('project-delete-confirm')
      await waitFor(() => expect(confirm).toBeEnabled())
      await act(async () => fireEvent.click(confirm))
      await act(async () => jest.advanceTimersByTimeAsync(5000))
      expect(screen.getByText('delete.retryPending')).toBeInTheDocument()
      expect(bulkDelete).toHaveBeenNthCalledWith(2, pathlessProject.id, ids.slice(10))
      expect(deleteProjectMock).not.toHaveBeenCalled()
      await act(async () => jest.advanceTimersByTimeAsync(50))
      expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true)
      expect(bulkDelete).toHaveBeenLastCalledWith(pathlessProject.id, ids.slice(0, 2))
    } finally {
      jest.useRealTimers()
      jest.restoreAllMocks()
    }
  })

  test('asks for confirmation again when the latest scope can delete the folder', async () => {
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: 10_001 })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({ task_ids: ['1'], count: 1 })
    const bulkDelete = jest.spyOn(taskApis, 'bulkDeleteProjectTasks').mockResolvedValue({
      deleted_task_ids: ['1'],
      failed_task_ids: [],
    })
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
      const confirm = screen.getByTestId('project-delete-confirm')
      await waitFor(() => expect(confirm).toHaveTextContent('delete.confirmLimited'))
      fireEvent.click(confirm)
      await screen.findByText('delete.previewChanged')
      expect(screen.getByTestId('project-delete-confirm')).toHaveTextContent('delete.confirmAll')
      expect(bulkDelete).not.toHaveBeenCalled()
      expect(deleteProjectMock).not.toHaveBeenCalled()

      fireEvent.click(screen.getByTestId('project-delete-confirm'))
      await waitFor(() => expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true))
      expect(bulkDelete).toHaveBeenCalledWith(pathlessProject.id, ['1'])
    } finally {
      jest.restoreAllMocks()
    }
  })

  test.each([10_000, 10_001])(
    'keeps the folder after a limited cleanup with a preview of %i tasks',
    async count => {
      jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count })
      jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({
        task_ids: ['10'],
        count: 10_000,
        has_more_tasks: true,
      })
      const bulkDelete = jest.spyOn(taskApis, 'bulkDeleteProjectTasks').mockResolvedValue({
        deleted_task_ids: ['10'],
        failed_task_ids: [],
      })
      try {
        render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
        fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
        const confirm = screen.getByTestId('project-delete-confirm')
        await waitFor(() => expect(confirm).toBeEnabled())
        if (count === 10_000) {
          fireEvent.click(confirm)
          await waitFor(() =>
            expect(screen.getByRole('status')).toHaveTextContent('delete.scopeLimited')
          )
          expect(bulkDelete).not.toHaveBeenCalled()
        }
        expect(screen.getByTestId('project-delete-confirm')).toHaveTextContent(
          'delete.confirmLimited'
        )
        fireEvent.click(screen.getByTestId('project-delete-confirm'))

        await screen.findByText('delete.limitedComplete')
        expect(bulkDelete).toHaveBeenCalledTimes(1)
        expect(bulkDelete).toHaveBeenCalledWith(pathlessProject.id, ['10'])
        expect(deleteProjectMock).not.toHaveBeenCalled()
        expect(screen.queryByTestId('project-delete-confirm')).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'common:actions.close' })).toHaveFocus()
      } finally {
        jest.restoreAllMocks()
      }
    }
  )

  test('loads one task list, spaces deletion requests and finishes immediately after the last batch', async () => {
    jest.useFakeTimers()
    const taskIds = Array.from({ length: 51 }, (_, index) => String(index + 1))
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: taskIds.length })
    const scope = jest
      .spyOn(projectApis, 'getTaskDeletionScope')
      .mockResolvedValueOnce({ task_ids: taskIds, count: taskIds.length })
    const bulkDelete = jest
      .spyOn(taskApis, 'bulkDeleteProjectTasks')
      .mockImplementationOnce(
        (_projectId, ids) =>
          new Promise(resolve =>
            setTimeout(() => resolve({ deleted_task_ids: ids, failed_task_ids: [] }), 100)
          )
      )
      .mockImplementation(async (_projectId, ids) => ({
        deleted_task_ids: ids,
        failed_task_ids: [],
      }))
    const advance = async (ms: number) => {
      await act(async () => jest.advanceTimersByTimeAsync(ms))
    }
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      await act(async () => {
        fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
      })
      await act(async () => {
        fireEvent.click(screen.getByTestId('project-delete-confirm'))
      })
      expect(bulkDelete).toHaveBeenCalledTimes(1)
      await advance(100)

      for (let batch = 1; batch <= 5; batch++) {
        await advance(49)
        expect(bulkDelete).toHaveBeenCalledTimes(batch)
        expect(deleteProjectMock).not.toHaveBeenCalled()
        await advance(1)
        expect(bulkDelete).toHaveBeenCalledTimes(batch + 1)
      }
      expect(bulkDelete).toHaveBeenLastCalledWith(pathlessProject.id, taskIds.slice(50))
      expect(scope).toHaveBeenCalledTimes(1)
      expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true)
    } finally {
      jest.useRealTimers()
      jest.restoreAllMocks()
    }
  })

  test('continues after a timeout and reconciles committed deletions before retrying', async () => {
    jest.useFakeTimers()
    const ids = Array.from({ length: 11 }, (_, index) => String(index + 1))
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: ids.length })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({
      task_ids: ids,
      count: ids.length,
    })
    let finishCheck!: (deleted: string[]) => void
    const pendingCheck = new Promise<string[]>(resolve => {
      finishCheck = resolve
    })
    const checkDeleted = jest
      .spyOn(projectApis, 'getDeletedProjectTaskIds')
      .mockReturnValue(pendingCheck)
    const bulkDelete = jest
      .spyOn(taskApis, 'bulkDeleteProjectTasks')
      .mockRejectedValueOnce(new ApiError('Gateway timeout', 504))
      .mockImplementation(async (_projectId, batch) => ({
        deleted_task_ids: batch,
        failed_task_ids: [],
      }))
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      await act(async () => {
        fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
      })
      await act(async () => {
        fireEvent.click(screen.getByTestId('project-delete-confirm'))
      })
      expect(bulkDelete).toHaveBeenCalledTimes(1)

      await act(async () => jest.advanceTimersByTimeAsync(50))
      expect(bulkDelete).toHaveBeenNthCalledWith(2, pathlessProject.id, ids.slice(10))
      expect(checkDeleted).not.toHaveBeenCalled()
      await act(async () => jest.advanceTimersByTimeAsync(4950))
      expect(bulkDelete).toHaveBeenCalledTimes(2)
      expect(checkDeleted).toHaveBeenCalledWith(
        pathlessProject.id,
        ids.slice(0, 10),
        expect.any(AbortSignal)
      )
      expect(screen.getByText('delete.retryPending')).toBeInTheDocument()
      expect(deleteProjectMock).not.toHaveBeenCalled()

      await act(async () => jest.advanceTimersByTimeAsync(50))
      expect(bulkDelete).toHaveBeenCalledTimes(2)
      await act(async () => finishCheck(ids.slice(0, 4)))
      expect(bulkDelete).toHaveBeenCalledTimes(3)
      expect(bulkDelete).toHaveBeenLastCalledWith(pathlessProject.id, ids.slice(4, 10))
      expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true)
    } finally {
      jest.useRealTimers()
      jest.restoreAllMocks()
    }
  })

  test('finishes during backoff when the progress check confirms the last deletion', async () => {
    jest.useFakeTimers()
    const ids = ['1']
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: 1 })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({ task_ids: ids, count: 1 })
    const checkDeleted = jest
      .spyOn(projectApis, 'getDeletedProjectTaskIds')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(ids)
    const bulkDelete = jest
      .spyOn(taskApis, 'bulkDeleteProjectTasks')
      .mockRejectedValue(new ApiError('Gateway timeout', 504))
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-include-tasks')))
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-confirm')))
      await act(async () => jest.advanceTimersByTimeAsync(5000))
      expect(bulkDelete).toHaveBeenCalledTimes(2)
      expect(deleteProjectMock).not.toHaveBeenCalled()
      await act(async () => jest.advanceTimersByTimeAsync(5000))
      expect(checkDeleted).toHaveBeenCalledTimes(2)
      expect(bulkDelete).toHaveBeenCalledTimes(2)
      expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true)
    } finally {
      jest.useRealTimers()
      jest.restoreAllMocks()
    }
  })

  test.each([
    ['legacy', { message: 'Tasks deleted', count: 2 }],
    ['conflicting IDs', { deleted_task_ids: ['1'], failed_task_ids: ['1'] }],
  ])(
    'retries after a %s batch response without accepting a malformed status check',
    async (_label, response) => {
      jest.useFakeTimers()
      const ids = ['1', '2']
      jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: ids.length })
      jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({
        task_ids: ids,
        count: ids.length,
      })
      const statusRead = jest.spyOn(apiClient, 'get').mockResolvedValue({ deleted_task_ids: '12' })
      const bulkDelete = jest
        .spyOn(apiClient, 'delete')
        .mockResolvedValueOnce(response)
        .mockResolvedValueOnce({ deleted_task_ids: ids, failed_task_ids: [] })
      try {
        render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
        await act(async () => fireEvent.click(screen.getByTestId('project-delete-include-tasks')))
        await act(async () => fireEvent.click(screen.getByTestId('project-delete-confirm')))
        expect(deleteProjectMock).not.toHaveBeenCalled()
        await act(async () => jest.advanceTimersByTimeAsync(5000))
        expect(statusRead).toHaveBeenCalledTimes(1)
        expect(bulkDelete).toHaveBeenNthCalledWith(
          2,
          '/tasks/bulk',
          { project_id: pathlessProject.id, task_ids: ids },
          expect.anything()
        )
        expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true)
      } finally {
        jest.useRealTimers()
        jest.restoreAllMocks()
      }
    }
  )

  test('checks a newer timeout even if an older status read has just returned', async () => {
    jest.useFakeTimers()
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: 1 })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({ count: 1, task_ids: ['1'] })
    let finishOldCheck!: (deleted: string[]) => void
    let finishNewCheck!: (deleted: string[]) => void
    const checkDeleted = jest
      .spyOn(projectApis, 'getDeletedProjectTaskIds')
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(
        new Promise(resolve => {
          finishOldCheck = resolve
        })
      )
      .mockReturnValueOnce(
        new Promise(resolve => {
          finishNewCheck = resolve
        })
      )
    let rejectRetry!: (error: Error) => void
    const bulkDelete = jest
      .spyOn(taskApis, 'bulkDeleteProjectTasks')
      .mockRejectedValueOnce(new ApiError('Gateway timeout', 504))
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectRetry = reject
        })
      )
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-include-tasks')))
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-confirm')))
      await act(async () => jest.advanceTimersByTimeAsync(10_000))
      expect(bulkDelete).toHaveBeenCalledTimes(2)
      expect(checkDeleted).toHaveBeenCalledTimes(2)

      await act(async () => rejectRetry(new ApiError('Gateway timeout', 504)))
      await act(async () => jest.advanceTimersByTimeAsync(10_000))
      expect(bulkDelete).toHaveBeenCalledTimes(2)
      await act(async () => finishOldCheck([]))
      expect(checkDeleted).toHaveBeenCalledTimes(3)
      expect(bulkDelete).toHaveBeenCalledTimes(2)

      await act(async () => finishNewCheck(['1']))
      expect(bulkDelete).toHaveBeenCalledTimes(2)
      expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true)
    } finally {
      jest.useRealTimers()
      jest.restoreAllMocks()
    }
  })

  test('publishes progress every five seconds and stops after the in-flight batch', async () => {
    jest.useFakeTimers()
    const ids = Array.from({ length: 40 }, (_, index) => String(index + 1))
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: ids.length })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({
      task_ids: ids,
      count: ids.length,
    })
    type BatchResult = Awaited<ReturnType<typeof taskApis.bulkDeleteProjectTasks>>
    let finishBatch!: (result: BatchResult) => void
    const inFlight = new Promise<BatchResult>(resolve => {
      finishBatch = resolve
    })
    const bulkDelete = jest
      .spyOn(taskApis, 'bulkDeleteProjectTasks')
      .mockResolvedValueOnce({ deleted_task_ids: ids.slice(0, 10), failed_task_ids: [] })
      .mockReturnValueOnce(inFlight)
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-include-tasks')))
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-confirm')))

      await act(async () => jest.advanceTimersByTimeAsync(4999))
      expect(bulkDelete).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0')
      expect(screen.getByTestId('project-delete-stop')).toHaveFocus()
      await act(async () => jest.advanceTimersByTimeAsync(1))
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25')
      expect(screen.getByText('delete.currentBatch')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('project-delete-stop'))
      expect(screen.getByText('delete.stopping')).toBeInTheDocument()
      expect(screen.getByTestId('project-delete-stop')).toBeDisabled()
      await act(async () =>
        finishBatch({ deleted_task_ids: ids.slice(10, 20), failed_task_ids: [] })
      )
      expect(screen.getByText('delete.stopped')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'common:actions.close' })).toHaveFocus()
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50')
      await act(async () => jest.advanceTimersByTimeAsync(30_000))
      expect(bulkDelete).toHaveBeenCalledTimes(2)
      expect(deleteProjectMock).not.toHaveBeenCalled()
      expect(reloadProjectTasksMock).toHaveBeenCalledWith(pathlessProject.id)
    } finally {
      jest.useRealTimers()
      jest.restoreAllMocks()
    }
  })

  test('reports the stopped batch separately when its deletion result is unknown', async () => {
    const ids = Array.from({ length: 11 }, (_, index) => String(index + 1))
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: ids.length })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({
      task_ids: ids,
      count: ids.length,
    })
    let failBatch!: (error: Error) => void
    const bulkDelete = jest.spyOn(taskApis, 'bulkDeleteProjectTasks').mockReturnValue(
      new Promise((_resolve, reject) => {
        failBatch = reject
      })
    )
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-include-tasks')))
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-confirm')))
      expect(bulkDelete).toHaveBeenCalledWith(pathlessProject.id, ids.slice(0, 10))
      fireEvent.click(screen.getByTestId('project-delete-stop'))
      await act(async () => failBatch(new ApiError('Gateway timeout', 504)))

      expect(screen.getByText('delete.stoppedUnconfirmed')).toBeInTheDocument()
      expect(screen.getByText('delete.unconfirmed:10')).toBeInTheDocument()
      expect(screen.getByText('delete.progressCount:1')).toBeInTheDocument()
      expect(bulkDelete).toHaveBeenCalledTimes(1)
      expect(deleteProjectMock).not.toHaveBeenCalled()
    } finally {
      jest.restoreAllMocks()
    }
  })

  test.each([false, true])(
    'times out a stalled folder delete (requireEmpty=%s)',
    async requireEmpty => {
      jest.useFakeTimers()
      const deleteRequest = jest.spyOn(apiClient, 'delete').mockImplementation(
        (_endpoint, _data, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => reject(new Error('Request aborted')))
          })
      )
      try {
        const result = expect(
          projectApis.deleteProject(pathlessProject.id, requireEmpty)
        ).rejects.toThrow('Request aborted')
        const signal = deleteRequest.mock.calls[0][2]?.signal
        expect(signal).toBeDefined()
        jest.advanceTimersByTime(59_999)
        expect(signal?.aborted).toBe(false)
        jest.advanceTimersByTime(1)
        await result
      } finally {
        jest.useRealTimers()
        jest.restoreAllMocks()
      }
    }
  )

  test('does not expand the confirmed scope when retrying folder removal', async () => {
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: 1 })
    const scope = jest
      .spyOn(projectApis, 'getTaskDeletionScope')
      .mockResolvedValueOnce({ count: 1, task_ids: ['1'] })
      .mockResolvedValueOnce({ count: 1, task_ids: ['2'] })
    const bulkDelete = jest
      .spyOn(taskApis, 'bulkDeleteProjectTasks')
      .mockResolvedValue({ deleted_task_ids: ['1'], failed_task_ids: [] })
    deleteProjectMock
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new ApiError('Project still contains tasks', 409))
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
      const confirm = screen.getByTestId('project-delete-confirm')
      await waitFor(() => expect(confirm).toBeEnabled())
      fireEvent.click(confirm)
      await screen.findByText('delete.folderRemovalFailed')
      expect(screen.getByText('delete.deletedLabel')).toBeInTheDocument()
      expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')

      expect(screen.getByTestId('project-delete-confirm')).toHaveTextContent('delete.retryFolder')
      fireEvent.click(screen.getByTestId('project-delete-confirm'))
      await screen.findByText('delete.newTasks')
      expect(scope).toHaveBeenCalledTimes(1)
      expect(bulkDelete).toHaveBeenCalledTimes(1)
      expect(deleteProjectMock).toHaveBeenCalledTimes(2)
    } finally {
      jest.restoreAllMocks()
    }
  })

  test('stops while loading the confirmed scope and discards a late response', async () => {
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: 1 })
    type Scope = Awaited<ReturnType<typeof projectApis.getTaskDeletionScope>>
    let finishScope!: (value: Scope) => void
    const pendingScope = new Promise<Scope>(resolve => {
      finishScope = resolve
    })
    const getScope = jest.spyOn(projectApis, 'getTaskDeletionScope').mockReturnValue(pendingScope)
    const bulkDelete = jest.spyOn(taskApis, 'bulkDeleteProjectTasks')
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
      const confirm = screen.getByTestId('project-delete-confirm')
      await waitFor(() => expect(confirm).toBeEnabled())
      fireEvent.click(confirm)
      const stop = screen.getByTestId('project-delete-stop')
      expect(stop).toHaveFocus()
      fireEvent.click(stop)

      expect(getScope.mock.calls[0]?.[1].aborted).toBe(true)
      expect(screen.getByText('delete.stopped')).toBeInTheDocument()
      await act(async () => finishScope({ count: 1, task_ids: ['1'] }))
      expect(bulkDelete).not.toHaveBeenCalled()
      expect(deleteProjectMock).not.toHaveBeenCalled()
    } finally {
      jest.restoreAllMocks()
    }
  })

  test.each(['transport errors', 'failed task results'])(
    'paces consecutive %s and terminates on a rejected request',
    async failure => {
      jest.useFakeTimers()
      const taskIds = Array.from({ length: 31 }, (_, index) => String(index + 1))
      jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: taskIds.length })
      jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({
        task_ids: taskIds,
        count: taskIds.length,
      })
      const bulkDelete = jest.spyOn(taskApis, 'bulkDeleteProjectTasks')
      if (failure === 'transport errors') {
        bulkDelete
          .mockRejectedValueOnce(new ApiError('Rate limited', 429))
          .mockRejectedValueOnce(new ApiError('Service unavailable', 503))
      } else {
        bulkDelete
          .mockResolvedValueOnce({ deleted_task_ids: [], failed_task_ids: taskIds.slice(0, 10) })
          .mockResolvedValueOnce({ deleted_task_ids: [], failed_task_ids: taskIds.slice(10, 20) })
      }
      bulkDelete.mockRejectedValueOnce(
        failure === 'transport errors'
          ? new ApiError('Endpoint not found', 404)
          : new ApiError('Forbidden', 403)
      )
      try {
        render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
        await act(async () => fireEvent.click(screen.getByTestId('project-delete-include-tasks')))
        await act(async () => fireEvent.click(screen.getByTestId('project-delete-confirm')))
        await act(async () => jest.advanceTimersByTimeAsync(50))
        expect(bulkDelete).toHaveBeenCalledTimes(2)
        await act(async () => jest.advanceTimersByTimeAsync(999))
        expect(bulkDelete).toHaveBeenCalledTimes(2)
        await act(async () => jest.advanceTimersByTimeAsync(1))
        expect(bulkDelete).toHaveBeenNthCalledWith(3, pathlessProject.id, taskIds.slice(20, 30))
        if (failure === 'transport errors') {
          expect(screen.getByText('delete.requestRejectedUnconfirmed')).toBeInTheDocument()
          expect(screen.getByText('delete.unconfirmed:20')).toBeInTheDocument()
        } else {
          expect(screen.getByText('delete.requestRejected')).toBeInTheDocument()
        }
        await act(async () => jest.advanceTimersByTimeAsync(30_000))
        expect(bulkDelete).toHaveBeenCalledTimes(3)
        expect(deleteProjectMock).not.toHaveBeenCalled()
      } finally {
        jest.useRealTimers()
        jest.restoreAllMocks()
      }
    }
  )

  test('keeps retry batches at ten and preserves the folder after three unsuccessful rounds', async () => {
    jest.useFakeTimers()
    const ids = Array.from({ length: 10 }, (_, index) => String(index + 1))
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: ids.length })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({
      task_ids: ids,
      count: ids.length,
    })
    const bulkDelete = jest
      .spyOn(taskApis, 'bulkDeleteProjectTasks')
      .mockImplementation(async (_projectId, batch) => ({
        deleted_task_ids: [],
        failed_task_ids: batch,
      }))
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-include-tasks')))
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-confirm')))
      expect(bulkDelete).toHaveBeenNthCalledWith(1, pathlessProject.id, ids)
      await act(async () => jest.advanceTimersByTimeAsync(5000))
      expect(bulkDelete).toHaveBeenNthCalledWith(2, pathlessProject.id, ids)
      await act(async () => jest.advanceTimersByTimeAsync(10_000))
      expect(bulkDelete).toHaveBeenNthCalledWith(3, pathlessProject.id, ids, true)
      expect(screen.getByText('delete.retryExhausted')).toBeInTheDocument()
      expect(screen.getByText('delete.progressCount:10')).toBeInTheDocument()
      await act(async () => jest.advanceTimersByTimeAsync(30_000))
      expect(bulkDelete).toHaveBeenCalledTimes(3)
      expect(deleteProjectMock).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
      jest.restoreAllMocks()
    }
  })

  test('checks the final uncertain batch and removes the empty folder without a fourth delete', async () => {
    jest.useFakeTimers()
    const ids = ['1']
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: 1 })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({ task_ids: ids, count: 1 })
    const checkDeleted = jest.spyOn(projectApis, 'getDeletedProjectTaskIds').mockResolvedValue(ids)
    const bulkDelete = jest
      .spyOn(taskApis, 'bulkDeleteProjectTasks')
      .mockResolvedValueOnce({ deleted_task_ids: [], failed_task_ids: ids })
      .mockResolvedValueOnce({ deleted_task_ids: [], failed_task_ids: ids })
      .mockRejectedValueOnce(new ApiError('Gateway timeout', 504))
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-include-tasks')))
      await act(async () => fireEvent.click(screen.getByTestId('project-delete-confirm')))
      await act(async () => jest.advanceTimersByTimeAsync(15_000))
      expect(bulkDelete).toHaveBeenCalledTimes(3)
      expect(checkDeleted).toHaveBeenCalledTimes(1)
      expect(checkDeleted).toHaveBeenCalledWith(pathlessProject.id, ids, expect.any(AbortSignal))
      expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true)
    } finally {
      jest.useRealTimers()
      jest.restoreAllMocks()
    }
  })

  test('shows the retry path when reopening a folder with pending cleanup', async () => {
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({
      count: 1,
      has_pending_cleanup: true,
    })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({ count: 1, task_ids: ['1'] })
    const bulkDelete = jest.spyOn(taskApis, 'bulkDeleteProjectTasks').mockResolvedValue({
      deleted_task_ids: ['1'],
      failed_task_ids: [],
    })
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
      await screen.findByText('delete.pendingCleanup')
      fireEvent.click(screen.getByTestId('project-delete-confirm'))
      await waitFor(() => expect(deleteProjectMock).toHaveBeenCalledWith(pathlessProject.id, true))
      expect(bulkDelete).toHaveBeenCalledWith(pathlessProject.id, ['1'])
    } finally {
      jest.restoreAllMocks()
    }
  })

  test.each([
    ['failed request', new Error('request failed')],
    ['missing count', {}],
    ['non-integer count', { count: 1.5 }],
    ['invalid cleanup flag', { count: 1, has_pending_cleanup: 'true' }],
  ])('keeps confirmation disabled until a valid count after %s', async (_label, response) => {
    const get = jest.spyOn(apiClient, 'get')
    if (response instanceof Error) get.mockRejectedValueOnce(response)
    else get.mockResolvedValueOnce(response)
    get.mockResolvedValueOnce({ count: 1 })
    try {
      render(<ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />)
      const includeTasks = screen.getByTestId('project-delete-include-tasks')
      const confirm = screen.getByTestId('project-delete-confirm')
      fireEvent.click(includeTasks)

      expect(await screen.findByText('delete.previewFailed')).toBeInTheDocument()
      expect(confirm).toBeDisabled()
      fireEvent.click(screen.getByTestId('project-delete-preview-retry'))
      expect(confirm).toBeDisabled()

      await waitFor(() => expect(confirm).toBeEnabled())
      expect(includeTasks).toBeChecked()
    } finally {
      jest.restoreAllMocks()
    }
  })

  test.each([
    ['unmount', 'the request'],
    ['account change', 'the request'],
    ['unmount', 'the batch delay'],
    ['account change', 'the batch delay'],
  ])('stops deletion batches after %s during %s', async (change, phase) => {
    jest.useFakeTimers()
    const taskIds = Array.from({ length: 11 }, (_, index) => String(index + 1))
    const account = jest.spyOn(apiClient, 'getCacheScope').mockReturnValue('account-a')
    jest.spyOn(projectApis, 'getTaskDeletionCount').mockResolvedValue({ count: taskIds.length })
    jest.spyOn(projectApis, 'getTaskDeletionScope').mockResolvedValue({
      task_ids: taskIds,
      count: taskIds.length,
    })
    type BatchResult = Awaited<ReturnType<typeof taskApis.bulkDeleteProjectTasks>>
    let finishBatch!: (value: BatchResult) => void
    const batch = new Promise<BatchResult>(resolve => {
      finishBatch = resolve
    })
    const bulkDelete = jest.spyOn(taskApis, 'bulkDeleteProjectTasks').mockReturnValue(batch)
    try {
      const { unmount } = render(
        <ProjectDeleteDialog open onOpenChange={jest.fn()} project={pathlessProject} />
      )
      await act(async () => {
        fireEvent.click(screen.getByTestId('project-delete-include-tasks'))
      })
      const confirm = screen.getByTestId('project-delete-confirm')
      expect(confirm).toBeEnabled()
      await act(async () => {
        fireEvent.click(confirm)
      })
      expect(bulkDelete).toHaveBeenCalledTimes(1)

      const finishRequest = async () => {
        await act(async () => {
          finishBatch({ deleted_task_ids: taskIds.slice(0, 10), failed_task_ids: [] })
        })
      }

      if (phase === 'the batch delay') {
        await finishRequest()
        await act(async () => jest.advanceTimersByTimeAsync(49))
        expect(bulkDelete).toHaveBeenCalledTimes(1)
      }
      if (change === 'unmount') unmount()
      else account.mockReturnValue('account-b')
      if (phase === 'the request') await finishRequest()
      await act(async () => jest.advanceTimersByTimeAsync(50))

      expect(bulkDelete).toHaveBeenCalledTimes(1)
      expect(deleteProjectMock).not.toHaveBeenCalled()
      if (change === 'unmount') {
        expect(reloadProjectTasksMock).toHaveBeenCalledWith(pathlessProject.id)
      } else {
        expect(reloadProjectTasksMock).not.toHaveBeenCalled()
      }
    } finally {
      jest.useRealTimers()
      jest.restoreAllMocks()
    }
  })
})
