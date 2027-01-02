import React, { createRef } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { DeviceInfo, RuntimeWorkListResponse } from '@/types/runtime'
import { useMobileProjectCreation } from './useMobileProjectCreation'
vi.mock('expo-crypto', () => ({ randomUUID: () => 'project-uuid' }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let renderer: ReactTestRenderer | undefined
afterEach(async () => {
  await act(() => renderer?.unmount())
})
async function setup() {
  const devices = { current: [] as DeviceInfo[] }
  devices.current = [
    {
      id: 1,
      device_id: 'same-host',
      execution_target_id: 'app-record-11',
      name: 'Computer',
      status: 'online',
      device_type: 'app',
      bind_shell: 'claudecode',
      runtime_features: {
        schemaVersion: 4,
        remoteTaskAccess: { version: 1, enabled: true, taskCreation: true },
      },
    },
  ]
  const workspace = {
    deviceId: 'app-record-11',
    deviceName: 'Computer',
    deviceStatus: 'online',
    available: true,
    workspacePath: '/repo',
    tasks: [],
  }
  const api = {
    upsertLocalProject: vi.fn(async () => ({
      accepted: true,
      deviceId: 'app-record-11',
      projectKey: 'project-uuid',
      name: 'Project',
      roots: ['/repo'],
    })),
  }
  const workRef = {
    current: {
      projects: [
        { project: { key: 'project-uuid', name: 'Project' }, deviceWorkspaces: [workspace] },
      ],
      chats: [],
      totalTasks: 0,
    } as RuntimeWorkListResponse,
  }
  const selectedDeviceIdRef = { current: null as string | null }
  const selectionRevisionRef = { current: 0 }
  const isFocused = vi.fn(() => true)
  const reloadWork = vi.fn(async (): Promise<RuntimeWorkListResponse> => workRef.current)
  const publishSelectedDevice = vi.fn((deviceId: string) => {
      selectedDeviceIdRef.current = deviceId
    }),
    startNewConversation = vi.fn(),
    setError = vi.fn(),
    setLoading = vi.fn()
  let createProject!: ReturnType<typeof useMobileProjectCreation>
  function Harness() {
    createProject = useMobileProjectCreation({
      api: api as unknown as RuntimeApi,
      devices,
      selectedDeviceIdRef,
      selectionRevisionRef,
      workRef,
      reloadWork,
      publishSelectedDevice,
      startNewConversation,
      setError,
      setLoading,
    })
    return null
  }
  await act(() => {
    renderer = create(<Harness />)
  })
  return {
    createProject: (input: Parameters<typeof createProject>[0]) => createProject(input, isFocused),
    isFocused,
    selectionRevisionRef,
    devices,
    api,
    reloadWork,
    startNewConversation,
    setError,
    setLoading,
    workspace,
    workRef,
    selectedDeviceIdRef,
  }
}
describe('mobile uses PC atomic project creation', () => {
  it('creates and names a project on the exact opted-in computer installation', async () => {
    const state = await setup()
    const result = await state.createProject({
      deviceId: 'app-record-11',
      workspacePath: ' /repo ',
      name: ' Project ',
    })
    expect(state.api.upsertLocalProject).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'app-record-11',
      projectKey: 'project-uuid',
      roots: ['/repo'],
      name: 'Project',
    })
    expect(state.startNewConversation).toHaveBeenCalledWith(
      state.workspace,
      state.workRef.current.projects[0]!.project
    )
    expect(result).toEqual({ name: 'Project', ready: true })
  })
  it.each([
    { deviceId: 'other' },
    { workspacePath: '/other' },
    { available: false },
    { workspaceSource: 'remote', remoteHostId: 'other' },
  ])('does not open a different workspace after a successful write (%o)', async mismatch => {
    const state = await setup()
    state.workRef.current = {
      projects: [
        {
          project: { key: 'project-uuid', name: 'Project' },
          deviceWorkspaces: [{ ...state.workspace, ...mismatch }],
        },
      ],
      chats: [],
      totalTasks: 0,
    }
    await expect(
      state.createProject({ deviceId: 'app-record-11', workspacePath: '/repo', name: '' })
    ).resolves.toEqual({ name: 'Project', ready: false })
    expect(state.startNewConversation).not.toHaveBeenCalled()
    expect(state.api.upsertLocalProject).toHaveBeenCalledOnce()
  })
  it('preserves a new device selection made while the project write is pending', async () => {
    const state = await setup()
    const created = state.createProject({
      deviceId: 'app-record-11',
      workspacePath: '/repo',
      name: '',
    })
    state.selectedDeviceIdRef.current = 'other'
    await expect(created).resolves.toEqual({ name: 'Project', ready: false })
    expect(state.selectedDeviceIdRef.current).toBe('other')
    expect(state.startNewConversation).not.toHaveBeenCalled()
  })
  it('does not open another project returned for the same path', async () => {
    const state = await setup()
    state.workRef.current.projects[0]!.project.key = 'other'
    state.api.upsertLocalProject.mockResolvedValueOnce({
      accepted: true,
      deviceId: 'app-record-11',
      projectKey: 'other',
      name: 'Other',
      roots: ['/repo'],
    })
    const created = await state.createProject({
      deviceId: 'app-record-11',
      workspacePath: '/repo',
      name: 'Project',
    })
    expect(created.ready).toBe(false)
    expect(state.startNewConversation).not.toHaveBeenCalled()
  })
  it.each(['conversation', 'focus'])(
    'keeps a newer %s change during the project write',
    async reason => {
      const state = await setup()
      const created = state.createProject({
        deviceId: 'app-record-11',
        workspacePath: '/repo',
        name: '',
      })
      if (reason === 'conversation') state.selectionRevisionRef.current++
      else state.isFocused.mockReturnValue(false)
      await expect(created).resolves.toEqual({ name: 'Project', ready: false })
      expect(state.selectedDeviceIdRef.current).toBeNull()
      expect(state.startNewConversation).not.toHaveBeenCalled()
    }
  )
  it.each(['removed', 'switched', 'superseded', 'revoked', 'conversation', 'focus'])(
    'does not open a stale workspace after the target is %s',
    async reason => {
      const state = await setup()
      state.reloadWork.mockImplementationOnce(async () => {
        const outdated = state.workRef.current
        if (reason === 'removed') state.devices.current = []
        if (reason === 'revoked')
          state.devices.current[0]!.runtime_features!.remoteTaskAccess!.taskCreation = false
        if (reason === 'switched') state.selectedDeviceIdRef.current = 'other'
        if (reason === 'conversation') state.selectionRevisionRef.current++
        if (reason === 'focus') state.isFocused.mockReturnValue(false)
        if (reason === 'superseded')
          state.workRef.current = { projects: [], chats: [], totalTasks: 0 }
        return outdated
      })
      await expect(
        state.createProject({ deviceId: 'app-record-11', workspacePath: '/repo', name: '' })
      ).resolves.toEqual({ name: 'Project', ready: false })
      expect(state.api.upsertLocalProject).toHaveBeenCalledOnce()
      expect(state.startNewConversation).not.toHaveBeenCalled()
    }
  )
  it('rechecks the same execution target after the device list is reordered', async () => {
    const state = await setup()
    const created = state.createProject({
      deviceId: 'app-record-11',
      workspacePath: '/repo',
      name: '',
    })
    const device = state.devices.current[0]!
    state.devices.current = [{ ...device, execution_target_id: 'app-record-22' }, device]
    await expect(created).resolves.toEqual({ name: 'Project', ready: true })
    expect(state.startNewConversation).toHaveBeenCalledWith(
      state.workspace,
      state.workRef.current.projects[0]!.project
    )
  })
  it.each([
    ['/home/a\\b', 'a\\b'],
    ['/home/a/b', 'b'],
    ['/home/one\r\ntwo', 'one two'],
    ['C:\\home\\a\\b', 'b'],
  ])('uses the directory name on the selected device for %s', async (workspacePath, name) => {
    const state = await setup()
    await state.createProject({ deviceId: 'app-record-11', workspacePath, name: '' })
    expect(state.api.upsertLocalProject).toHaveBeenCalledWith(
      expect.objectContaining({ roots: [workspacePath], name })
    )
  })
  it('rejects another installation and revoked consent before any write', async () => {
    const state = await setup()
    await expect(
      state.createProject({ deviceId: 'app-record-22', workspacePath: '/repo', name: '' })
    ).rejects.toThrow('设备')
    state.devices.current![0]!.runtime_features!.remoteTaskAccess!.enabled = false
    await expect(
      state.createProject({ deviceId: 'app-record-11', workspacePath: '/repo', name: '' })
    ).rejects.toThrow('设备')
    expect(state.api.upsertLocalProject).not.toHaveBeenCalled()
  })
  it('keeps accepted creation successful when the subsequent list read fails', async () => {
    const state = await setup()
    state.reloadWork.mockRejectedValue(new Error('List failed'))
    await expect(
      state.createProject({ deviceId: 'app-record-11', workspacePath: '/repo', name: '' })
    ).resolves.toEqual({ name: 'Project', ready: false })
    expect(state.api.upsertLocalProject).toHaveBeenCalledTimes(1)
    expect(state.startNewConversation).not.toHaveBeenCalled()
    expect(state.setError).toHaveBeenCalledExactlyOnceWith(null)
    expect(state.setLoading).toHaveBeenLastCalledWith(false)
  })
})
