import {
  RuntimeTaskLifecycleProvider,
  RuntimeTaskLifecycleStore,
} from '@/features/workbench/runtimeTaskLifecycle'
import '@/i18n'
import type { RuntimeProjectWork, RuntimeTaskSummary, RuntimeWorkListResponse } from '@/types/api'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { MobileDrawer } from './MobileDrawer'

function makeProject(id: number, name: string) {
  const tasks: RuntimeTaskSummary[] = Array.from({ length: 8 }, (_, index) => ({
    taskId: `${name}-${index}`,
    title: `${name} ${index}`,
    workspacePath: `/repo/${name}`,
    runtime: 'codex',
    running: false,
    updatedAt: `2026-09-${20 - index}T12:00:00Z`,
  }))
  const readTasks = vi.fn(() => tasks)
  const work: RuntimeProjectWork = {
    project: { id, name },
    deviceWorkspaces: [
      {
        deviceId: 'local-device',
        available: true,
        workspacePath: `/repo/${name}`,
        get tasks() {
          return readTasks()
        },
      },
    ],
    totalTasks: tasks.length,
  }
  return { work, tasks, readTasks }
}

test('only reads expanded project history and preserves live task visibility', () => {
  const first = makeProject(7, 'First')
  const second = makeProject(8, 'Second')
  const projects = [
    { id: 7, name: 'First' },
    { id: 8, name: 'Second' },
  ]
  const onSelectProject = vi.fn()
  const onOpenRuntimeTask = vi.fn()
  const store = new RuntimeTaskLifecycleStore('mobile-expanded-project-status')
  const address = { deviceId: 'local-device', taskId: 'First-7' }
  const currentRuntimeTask = { deviceId: 'local-device', taskId: 'First-6' }
  const runtimeWork: RuntimeWorkListResponse = {
    projects: [first.work, second.work],
    chats: [],
    totalTasks: 16,
  }
  const drawer = (open: boolean, work = runtimeWork) => (
    <RuntimeTaskLifecycleProvider store={store}>
      <MobileDrawer
        open={open}
        user={null}
        projects={projects}
        runtimeWork={work}
        currentRuntimeTask={currentRuntimeTask}
        currentProjectId={7}
        onClose={() => {}}
        onSelectProject={onSelectProject}
        onOpenRuntimeTask={onOpenRuntimeTask}
      />
    </RuntimeTaskLifecycleProvider>
  )

  store.syncRuntimeTask(address, { ...first.tasks[7], running: true, status: 'running' })
  const view = render(drawer(false))
  expect(first.readTasks).not.toHaveBeenCalled()
  expect(second.readTasks).not.toHaveBeenCalled()

  view.rerender(drawer(true))
  expect(first.readTasks).not.toHaveBeenCalled()
  expect(second.readTasks).not.toHaveBeenCalled()
  expect(screen.queryByTestId('mobile-runtime-task-button')).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'First', exact: true }))
  expect(onSelectProject).toHaveBeenCalledWith(7)
  expect(first.readTasks).toHaveBeenCalled()
  expect(second.readTasks).not.toHaveBeenCalled()
  expect(screen.getByTestId('mobile-runtime-task-running-First-7')).toBeVisible()
  expect(screen.getByText('First 6').closest('button')).toHaveClass('bg-muted')

  act(() => {
    store.syncRuntimeTask(address, {
      ...first.tasks[7],
      running: false,
      status: 'done',
      updatedAt: '2026-10-01T12:00:00Z',
    })
  })
  expect(screen.queryByText('First 7')).not.toBeInTheDocument()
  expect(screen.getByText('First 6')).toBeVisible()

  const refreshedSecond = makeProject(8, 'Second')
  const refreshedWork = {
    ...runtimeWork,
    projects: [first.work, refreshedSecond.work],
  }
  view.rerender(drawer(true, refreshedWork))
  expect(refreshedSecond.readTasks).not.toHaveBeenCalled()

  const closedFirst = makeProject(7, 'First')
  const closedWork = { ...refreshedWork, projects: [closedFirst.work, refreshedSecond.work] }
  view.rerender(drawer(false, closedWork))
  expect(closedFirst.readTasks).not.toHaveBeenCalled()
  view.rerender(drawer(true, closedWork))
  expect(closedFirst.readTasks).toHaveBeenCalled()
  expect(screen.getByText('First 6')).toBeVisible()
  expect(screen.queryByText('First 7')).not.toBeInTheDocument()
  expect(refreshedSecond.readTasks).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'First', exact: true }))
  const refreshedFirst = makeProject(7, 'First')
  view.rerender(
    drawer(true, { ...refreshedWork, projects: [refreshedFirst.work, refreshedSecond.work] })
  )
  expect(refreshedFirst.readTasks).not.toHaveBeenCalled()
  expect(refreshedSecond.readTasks).not.toHaveBeenCalled()
  expect(screen.queryByTestId('mobile-runtime-task-button')).not.toBeInTheDocument()
})
