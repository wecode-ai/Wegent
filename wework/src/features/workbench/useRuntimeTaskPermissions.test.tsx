import { act, renderHook } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import type { StandInTaskPermissions } from '@/api/personalStandIn'
import type { StandInTaskPermissionSnapshot } from '@/api/standIn'
import type { RuntimeTaskSummary } from '@/types/api'
import { useRuntimeTaskPermissions } from './useRuntimeTaskPermissions'
import type { WorkbenchServices } from './workbenchServices'

const address = { deviceId: 'device', taskId: 'task' }

const taskSnapshot = (
  snapshotRevision: string,
  permissionMode: StandInTaskPermissions['permissionMode']
): RuntimeTaskSummary => ({
  taskId: address.taskId,
  snapshotRevision,
  title: 'Stand-in task',
  workspacePath: '',
  runtime: 'codex',
  runtimeHandle: {
    origin: { type: 'stand_in_task', userId: 7 },
    taskPermissions: { permissionMode },
  },
})

test('keeps the newest permission when earlier refreshes arrive after a save', async () => {
  const initial = taskSnapshot('9007199254740993000', 'read-only')
  const firstSave = taskSnapshot('9007199254740993001', 'workspace-write')
  const secondSave = taskSnapshot('9007199254740993002', 'read-only')
  const laterChange = taskSnapshot('9007199254740993003', 'full-access')
  const receipt = ({ snapshotRevision, runtimeHandle }: RuntimeTaskSummary) => ({
    snapshotRevision,
    taskPermissions: runtimeHandle!.taskPermissions,
  })
  const api = {
    setTaskPermissions: vi
      .fn()
      .mockResolvedValueOnce(receipt(firstSave))
      .mockResolvedValueOnce(receipt(secondSave)),
  } as WorkbenchServices['standInApi']
  const refresh = vi.fn().mockResolvedValue(undefined)

  const { result, rerender } = renderHook(
    (task: RuntimeTaskSummary) => useRuntimeTaskPermissions(address, task, 7, api, refresh),
    { initialProps: initial }
  )
  expect(result.current.permissionControls?.value).toBe('read-only')

  await act(async () => result.current.permissionControls?.onChange('workspace-write'))
  expect(result.current.permissionControls?.value).toBe('workspace-write')
  await act(async () => result.current.permissionControls?.onChange('read-only'))
  expect(result.current.permissionControls?.value).toBe('read-only')

  rerender(firstSave)
  expect(result.current.permissionControls?.value).toBe('read-only')
  rerender(secondSave)
  expect(result.current.permissionControls?.value).toBe('read-only')
  rerender(laterChange)
  expect(result.current.permissionControls?.value).toBe('full-access')
  rerender(secondSave)
  expect(result.current.permissionControls?.value).toBe('full-access')
})

test('retains a failed permission save error through a newer task summary', async () => {
  const initial = taskSnapshot('1', 'read-only')
  const firstSave = taskSnapshot('2', 'workspace-write')
  const refreshed = taskSnapshot('3', 'workspace-write')
  const save = Promise.withResolvers<never>()
  const api = {
    setTaskPermissions: vi
      .fn()
      .mockResolvedValueOnce({
        snapshotRevision: firstSave.snapshotRevision,
        taskPermissions: firstSave.runtimeHandle!.taskPermissions,
      })
      .mockReturnValueOnce(save.promise),
  } as WorkbenchServices['standInApi']
  const refresh = vi.fn().mockResolvedValue(undefined)
  const { result, rerender } = renderHook(
    (task: RuntimeTaskSummary) => useRuntimeTaskPermissions(address, task, 7, api, refresh),
    { initialProps: initial }
  )

  await act(async () => result.current.permissionControls?.onChange('workspace-write'))
  act(() => result.current.permissionControls?.onChange('read-only'))
  expect(result.current.permissionControls?.disabled).toBe(true)
  rerender(firstSave)
  await act(async () => save.reject(new Error('device_offline')))

  const error = result.current.permissionError?.message
  expect(error).toBeTruthy()
  rerender(refreshed)
  expect(result.current.permissionControls?.value).toBe('workspace-write')
  expect(result.current.permissionError?.message).toBe(error)
  act(() => result.current.permissionError?.dismiss?.())
  expect(result.current.permissionError).toBeUndefined()
})

test('uses the owning permission projection instead of the cached Issue task and prior save', async () => {
  const task = taskSnapshot('1', 'full-access')
  task.runtimeHandle!.origin = { type: 'issue_dispatch', initiatedBy: 'stand_in', userId: 7 }
  task.runtimeHandle!.taskPermissions = { permissionMode: 'full-access', commandApproval: 'ai' }
  const api = {
    setTaskPermissions: vi.fn().mockResolvedValue({
      snapshotRevision: '2',
      taskPermissions: { permissionMode: 'full-access', commandApproval: 'ai' },
    }),
  } as WorkbenchServices['standInApi']
  const refresh = vi.fn().mockResolvedValue(undefined)
  const retry = vi.fn()
  const { result, rerender } = renderHook(
    (runtimeHandle: {
      taskPermissions: StandInTaskPermissions | null
      taskPermissionsLoadError?: string
    }) =>
      useRuntimeTaskPermissions({ ...address, runtimeHandle }, task, 7, api, refresh, true, retry),
    { initialProps: { taskPermissions: { permissionMode: 'read-only' } } }
  )
  await act(async () => result.current.permissionControls?.onChange('full-access', 'ai'))
  expect(result.current.permissionControls?.value).toBe('full-access')
  rerender({ taskPermissions: null })
  expect(result.current.permissionControls).toBeNull()

  rerender({ taskPermissions: null, taskPermissionsLoadError: 'Permissions unavailable' })
  expect(result.current.permissionControls).toBeNull()
  expect(result.current.permissionError?.message).toBe('Permissions unavailable')
  act(() => result.current.permissionError?.retry?.())
  expect(retry).toHaveBeenCalledWith(expect.objectContaining(address))

  rerender({ taskPermissions: { permissionMode: 'workspace-write' } })
  expect(result.current.permissionError).toBeUndefined()
  expect(result.current.permissionControls?.value).toBe('workspace-write')
})

test('recovers a lost Issue save receipt from the owning projection before reenabling edits', async () => {
  const task = taskSnapshot('9', 'read-only')
  task.runtimeHandle!.origin = { type: 'issue_dispatch', initiatedBy: 'stand_in', userId: 7 }
  const api = {
    setTaskPermissions: vi.fn().mockRejectedValue(new Error('device_offline')),
  } as WorkbenchServices['standInApi']
  const refresh = vi.fn()
  const read = Promise.withResolvers<StandInTaskPermissionSnapshot>()
  const retryRead = vi.fn(() => read.promise)
  const { result, rerender } = renderHook(
    (snapshot: RuntimeTaskSummary) =>
      useRuntimeTaskPermissions(
        {
          ...address,
          runtimeHandle: {
            taskPermissions: snapshot.runtimeHandle!.taskPermissions,
            taskPermissionsSnapshotRevision: snapshot.snapshotRevision,
          },
        },
        task,
        7,
        api,
        refresh,
        true,
        retryRead
      ),
    { initialProps: task }
  )

  await act(async () => result.current.permissionControls?.onChange('workspace-write'))
  expect(retryRead).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(address), '9')
  expect(refresh).not.toHaveBeenCalled()
  expect(result.current.permissionControls?.disabled).toBe(true)
  await act(async () => {
    rerender(taskSnapshot('10', 'workspace-write'))
    read.resolve({ taskPermissions: { permissionMode: 'workspace-write' }, snapshotRevision: '10' })
  })
  expect(result.current.permissionControls?.value).toBe('workspace-write')
  expect(result.current.permissionControls?.disabled).toBe(false)
  expect(result.current.permissionError).toBeUndefined()
})
