import { expect, it, vi } from 'vitest'
import type { EnvironmentInfo } from '@/types/environment'
import { createWorkbenchPaneEnvironmentSource } from './workbenchPaneEnvironmentSource'

it('keeps environment reads independent of project task updates', async () => {
  const loadEnvironmentInfo = vi.fn(
    async (): Promise<EnvironmentInfo> => ({
      additions: '',
      deletions: '',
      executionTarget: 'local' as const,
    })
  )
  const target = { deviceId: 'local', path: '/workspace', source: 'project' as const }
  const input = {
    workspaceProject: { id: 1, name: 'Project' },
    runtimeWorkspaceTarget: null,
    projectRuntimeWorkspaceTarget: target,
    currentRuntimeTask: null,
    getProjectWorkspaceRoot: async () => '/workspace',
    loadEnvironmentInfo,
    apiOwner: null,
    devices: [],
    workspaceRoots: [target.path],
    autoLoad: true,
  }
  const source = createWorkbenchPaneEnvironmentSource(input)
  const listen = vi.fn()
  const release = source.subscribe(listen, input, false)
  await vi.waitFor(() => expect(source.getSnapshot().environmentInfo.loading).toBe(false))
  release()

  const releaseUpdatedProject = source.subscribe(
    listen,
    {
      ...input,
      workspaceProject: {
        ...input.workspaceProject,
        tasks: [{ id: 1, task_id: 1, status: 'running' }],
      },
    },
    false
  )
  expect(loadEnvironmentInfo).toHaveBeenCalledTimes(1)
  releaseUpdatedProject()

  const releaseUpdatedRoots = source.subscribe(
    listen,
    { ...input, workspaceRoots: [target.path, '/another-root'] },
    false
  )
  await vi.waitFor(() =>
    expect(source.getSnapshot().environmentInfo.workspaceRoots).toEqual([
      target.path,
      '/another-root',
    ])
  )
  expect(loadEnvironmentInfo).toHaveBeenCalledTimes(2)
  releaseUpdatedRoots()

  const hidden = { ...input, autoLoad: false }
  const releaseHiddenBusy = source.subscribe(listen, hidden, true)
  type EnvironmentResult = Awaited<ReturnType<typeof loadEnvironmentInfo>>
  const pushRead = Promise.withResolvers<EnvironmentResult>()
  loadEnvironmentInfo.mockReturnValueOnce(pushRead.promise)
  const pushRefresh = source.load({ force: true, showLoading: false })
  releaseHiddenBusy()
  const releaseHidden = source.subscribe(listen, hidden, false)
  expect(loadEnvironmentInfo).toHaveBeenCalledTimes(3)
  pushRead.resolve({ additions: '1', deletions: '', executionTarget: 'local' })
  await pushRefresh

  loadEnvironmentInfo.mockResolvedValueOnce({
    additions: '',
    deletions: '',
    executionTarget: 'local',
    error: 'Git status unavailable',
  })
  await source.load({ force: true, showLoading: false })
  expect(source.getSnapshot().environmentInfo.error).toBe('Git status unavailable')
  releaseHidden()

  loadEnvironmentInfo.mockResolvedValueOnce({
    additions: '2',
    deletions: '',
    executionTarget: 'local',
  })
  const releaseVisible = source.subscribe(listen, input, false)
  expect(loadEnvironmentInfo).toHaveBeenLastCalledWith(
    input.workspaceProject,
    target,
    expect.objectContaining({ force: true, shareInflight: false })
  )
  await vi.waitFor(() => expect(source.getSnapshot().environmentInfo.additions).toBe('2'))
  expect(source.getSnapshot().environmentInfo.error).toBeUndefined()
  releaseVisible()
})
