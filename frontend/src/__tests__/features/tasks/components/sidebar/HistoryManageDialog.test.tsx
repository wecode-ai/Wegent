// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { taskApis } from '@/apis/tasks'
import HistoryManageDialog from '@/features/tasks/components/sidebar/HistoryManageDialog'
import type { Task } from '@/types/api'

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: jest.fn(),
  }),
}))

const mockRefreshPersonalTasks = jest.fn()

jest.mock('@/features/tasks/session/TaskSession', () => ({
  useTaskSession: () => ({
    refreshPersonalTasks: mockRefreshPersonalTasks,
  }),
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

jest.mock('@/apis/tasks', () => ({
  taskApis: {
    getPersonalTasksLite: jest.fn(),
    bulkDeleteTasks: jest.fn(),
    deleteAllPersonalTasks: jest.fn(),
    deleteTask: jest.fn(),
  },
}))

const mockedTaskApis = taskApis as jest.Mocked<typeof taskApis>

const createTask = (id: number): Task => ({
  id,
  title: `Task ${id}`,
  team_id: 1,
  git_url: '',
  git_repo: '',
  git_repo_id: 0,
  git_domain: '',
  branch_name: '',
  prompt: '',
  status: 'COMPLETED',
  progress: 100,
  batch: 0,
  result: {},
  error_message: '',
  user_id: 1,
  user_name: 'user',
  created_at: '2026-08-10T08:00:00.000Z',
  updated_at: '2026-08-10T08:00:00.000Z',
  completed_at: '2026-08-10T08:00:00.000Z',
})

describe('HistoryManageDialog', () => {
  async function renderHistory(initialTaskId?: number) {
    await act(async () => {
      render(
        <HistoryManageDialog open={true} onOpenChange={jest.fn()} initialTaskId={initialTaskId} />
      )
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    window.localStorage.clear()
    mockedTaskApis.getPersonalTasksLite.mockResolvedValue({
      items: [createTask(1), createTask(2)],
      total: 2,
    })
    mockedTaskApis.bulkDeleteTasks.mockResolvedValue({
      message: 'deleted',
      count: 1,
    })
    mockedTaskApis.deleteAllPersonalTasks.mockResolvedValue({
      message: 'deleted',
      count: 0,
    })
    mockedTaskApis.deleteTask.mockResolvedValue({ message: 'deleted' })
  })

  it('requires confirmation before deleting selected tasks', async () => {
    await renderHistory()

    const firstCheckbox = await screen.findByTestId('history-task-checkbox-1')
    fireEvent.click(firstCheckbox)
    await act(async () => {
      fireEvent.click(screen.getByTestId('history-delete-selected-button'))
    })

    expect(mockedTaskApis.bulkDeleteTasks).not.toHaveBeenCalled()
    expect(screen.getByText('history:confirm.delete_selected')).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByTestId('history-confirm-delete-selected-button'))
    })

    await waitFor(() => {
      expect(mockedTaskApis.bulkDeleteTasks).toHaveBeenCalledWith([1])
    })
    expect(screen.getByTestId('history-task-checkbox-1')).toBeInTheDocument()
    expect(screen.queryByTestId('history-delete-selected-button')).not.toBeInTheDocument()
  })

  it.each(['clear-all', 'delete-selected'])(
    'refreshes remaining history and allows retry after a later batch fails via %s',
    async action => {
      mockedTaskApis.getPersonalTasksLite
        .mockResolvedValueOnce({
          items: Array.from({ length: 20 }, (_, index) => createTask(index + 1)),
          total: 51,
        })
        .mockResolvedValueOnce({ items: [createTask(51)], total: 1 })
        .mockResolvedValueOnce({ items: [], total: 0 })
      mockedTaskApis.deleteAllPersonalTasks
        .mockResolvedValueOnce({ message: 'deleted', count: 50, next_after_id: '50' })
        .mockRejectedValueOnce(new Error('HTTP 500'))
        .mockResolvedValueOnce({ message: 'deleted', count: 1, next_after_id: '51' })
      await renderHistory()
      await screen.findByTestId('history-task-checkbox-1')
      if (action === 'delete-selected') {
        fireEvent.click(screen.getByTestId('history-select-all-toggle'))
        fireEvent.click(screen.getByTestId('history-select-all-pages-button'))
      }
      fireEvent.click(screen.getByTestId(`history-${action}-button`))
      fireEvent.click(screen.getByTestId(`history-confirm-${action}-button`))

      expect(await screen.findByTestId('history-task-checkbox-51')).toBeInTheDocument()
      expect(screen.queryByTestId('history-task-checkbox-1')).not.toBeInTheDocument()
      expect(screen.queryByTestId('history-delete-selected-button')).not.toBeInTheDocument()
      expect(mockRefreshPersonalTasks).toHaveBeenCalled()
      expect(screen.getByRole('alert')).toHaveTextContent('history:status.clear_failed')
      fireEvent.click(screen.getByTestId('history-retry-clear-all'))
      fireEvent.click(screen.getByTestId('history-confirm-clear-all-button'))
      expect(await screen.findByText('history:empty.title')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    }
  )

  it.each(['success', 'failure'])('ignores a late %s from the previous filter', async outcome => {
    let finish!: () => void
    const pending = new Promise<void>(resolve => {
      finish = resolve
    })
    mockedTaskApis.getPersonalTasksLite.mockImplementationOnce(async () => {
      await pending
      if (outcome === 'failure') throw new Error('Previous filter failed')
      return { items: [createTask(99)], total: 1 }
    })
    await renderHistory()
    fireEvent.click(screen.getByText('history:filters.tasks'))
    await screen.findByTestId('history-task-checkbox-1')

    await act(async () => finish())

    expect(screen.getByTestId('history-task-checkbox-1')).toBeInTheDocument()
    expect(screen.queryByTestId('history-task-checkbox-99')).not.toBeInTheDocument()
    expect(screen.queryByTestId('history-retry-load')).not.toBeInTheDocument()
  })

  it('enables deletion when a filter change supersedes the post-delete refresh', async () => {
    await renderHistory()
    let finish!: () => void
    mockedTaskApis.getPersonalTasksLite.mockReturnValueOnce(
      new Promise(resolve => {
        finish = () => resolve({ items: [], total: 0 })
      })
    )
    fireEvent.click(await screen.findByTestId('history-clear-all-button'))
    await act(async () => {
      fireEvent.click(screen.getByTestId('history-confirm-clear-all-button'))
    })

    fireEvent.click(screen.getByText('history:filters.tasks'))
    expect(await screen.findByTestId('history-clear-all-button')).toBeEnabled()
    fireEvent.click(screen.getByTestId('history-task-checkbox-1'))
    expect(screen.getByTestId('history-delete-selected-button')).toBeEnabled()

    await act(async () => finish())
    expect(screen.getByTestId('history-task-checkbox-1')).toBeInTheDocument()
  })

  it('refreshes the filter selected while clearing history', async () => {
    let finish!: () => void
    mockedTaskApis.deleteAllPersonalTasks.mockReturnValueOnce(
      new Promise(resolve => {
        finish = () => resolve({ message: 'deleted', count: 0 })
      })
    )
    await renderHistory()
    fireEvent.click(await screen.findByTestId('history-clear-all-button'))
    fireEvent.click(screen.getByTestId('history-confirm-clear-all-button'))
    fireEvent.click(screen.getByText('history:filters.tasks'))
    await screen.findByTestId('history-task-checkbox-1')
    mockedTaskApis.getPersonalTasksLite.mockImplementationOnce(async params => ({
      items: [createTask(params?.types?.includes('offline') ? 99 : 3)],
      total: 1,
    }))

    await act(async () => finish())

    expect(await screen.findByTestId('history-task-checkbox-3')).toBeInTheDocument()
    expect(mockedTaskApis.getPersonalTasksLite).toHaveBeenLastCalledWith(
      expect.objectContaining({ types: ['online'] })
    )
  })

  it('reports a partial deletion when fewer selected tasks were deleted', async () => {
    await renderHistory()
    fireEvent.click(await screen.findByTestId('history-select-all-toggle'))
    fireEvent.click(screen.getByTestId('history-delete-selected-button'))
    mockedTaskApis.getPersonalTasksLite.mockResolvedValueOnce({ items: [createTask(2)], total: 1 })
    fireEvent.click(screen.getByTestId('history-confirm-delete-selected-button'))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'history:status.delete_selected_failed'
    )
    expect(await screen.findByTestId('history-task-checkbox-2')).toBeInTheDocument()
    expect(screen.queryByTestId('history-task-checkbox-1')).not.toBeInTheDocument()
  })

  it('uses task membership to detect whether all loaded tasks are selected', async () => {
    await renderHistory(999)

    const selectAllToggle = await screen.findByTestId('history-select-all-toggle')

    expect(selectAllToggle.querySelector('.lucide-square')).toBeInTheDocument()
    expect(selectAllToggle.querySelector('.lucide-square-check-big')).not.toBeInTheDocument()
  })

  it('provides touch-sized task controls with stable test IDs', async () => {
    await renderHistory()

    const checkbox = await screen.findByTestId('history-task-checkbox-1')
    const deleteButton = screen.getByTestId('history-task-delete-1')

    expect(checkbox).toHaveClass('h-11', 'w-11', 'min-w-[44px]')
    expect(deleteButton).toHaveClass('h-11', 'w-11', 'min-w-[44px]')
    expect(deleteButton).not.toHaveClass('opacity-0')
  })
})
