// @vitest-environment node

import { offeredRunInput } from '@wegent/collaboration/platform'

import { describe, expect, it, vi } from 'vitest'
import { createAgentResourceApi } from '@/api/agentResources'
import type { HttpClient } from '@/api/http'
import { localDeviceSnapshot } from '@/features/workbench/workbenchDataRefreshHelpers'
import { mergeDeviceLists } from '@/lib/workbench-device'
import type { DeviceInfo } from '@/types/api'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { createIssueRunSession, resolveIssueRunTarget, selectedIssueRun } from './issueRunDraft'
import { prepareIssueStartStatus, workItemAssociationUpdate } from './workItemTaskInput'

describe('delegated Issue execution targets', () => {
  const devices = [
    { id: 7, device_id: 'agent', app_device_id: 'app-alias', status: 'online' },
  ] as DeviceInfo[]
  const draft = {
    enabled: true,
    prompt: '',
    version: 0,
    executionDeviceId: 'personal',
    modelOptions: { reasoning: 'high' },
  }

  it('lets a personal delegation replace the Agent defaults even when its device disappears', () => {
    const model = { runtime: 'codex' as const, provider: 'openai', model_id: 'preferred' }
    const target = (settings?: typeof draft, catalog = devices) =>
      resolveIssueRunTarget(catalog, '7', settings, undefined, 'local', { model })
    expect(target()).toMatchObject({ deviceId: 'agent', defaultModel: model })
    expect(target(undefined, [])).toMatchObject({ deviceId: 'local', defaultModel: undefined })
    expect(target(draft)).toMatchObject({ deviceId: 'personal', draft, defaultModel: undefined })
    expect(target(undefined, [{ ...devices[0], status: 'offline' }])).toMatchObject({
      deviceId: 'local',
      defaultModel: undefined,
    })
    expect(target(draft, [])).toMatchObject({ deviceId: 'personal', draft })
  })

  it('rechecks fixed settings at launch and never transfers the draft to another group leader', async () => {
    const group = { kind: 'group' as const, id: 8, team_id: 21, name: 'Design' }
    const run = { resource: group, settings: draft }
    const model = { runtime: 'codex', provider: 'openai', model_id: 'fixed' }
    const getAgent = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValue({
        executionPolicy: { mode: 'fixed', environment_id: '7' },
        modelPolicy: { mode: 'fixed', model },
      })
    const session = createIssueRunSession({
      agentResourceApi: { getAgent },
    } as unknown as WorkbenchServices)
    const [first, , concurrent] = await Promise.all([
      session.routing(group.team_id, group.kind),
      session.routing(22, group.kind),
      session.routing(group.team_id, group.kind),
    ])
    expect(first.environment).toBeUndefined()
    expect(concurrent).toBe(first)
    const policy = await session.routing(group.team_id, group.kind)
    expect(policy).toEqual({ environment: '7', model })
    expect(
      resolveIssueRunTarget(
        devices,
        policy.environment,
        selectedIssueRun(run, group),
        undefined,
        ''
      ).problem
    ).toBe('stale')
    expect(selectedIssueRun(run, { ...group, team_id: 22 })).toBeUndefined()
  })

  it('isolates simultaneous group and personal use of one Team and rechecks a revoked grant', async () => {
    let revoked = false
    const get = vi.fn(async (path: string) => {
      if (path === '/teams/21')
        return { bots: [{ bot: { execution_policy: { mode: 'fixed', environment_id: '7' } } }] }
      if (path !== '/v1/collaboration-agents/21/routing') throw new Error('Unexpected resource')
      if (revoked) throw new Error('Agent routing unavailable')
      return { execution_policy: { mode: 'user_select' }, model_policy: { mode: 'user_select' } }
    })
    const agentResourceApi = createAgentResourceApi({ get } as unknown as HttpClient)
    const session = createIssueRunSession({ agentResourceApi } as WorkbenchServices)
    const [group, personal, same] = await Promise.all([
      session.routing(21, 'group'),
      session.routing(21, 'agent'),
      session.routing(21, 'agent'),
    ])
    expect(group.environment).toBe('7')
    expect(personal).toEqual({ environment: undefined, model: undefined })
    expect(same).toBe(personal)
    revoked = true
    await expect(session.routing(21, 'agent')).rejects.toThrow('Agent routing unavailable')
    expect(get.mock.calls.filter(([path]) => path === '/teams/21')).toHaveLength(1)
  })

  it('uses only the offered grant per dimension and never falls back to a private credential', () => {
    const device = { grant_id: '9007199254740993', name: 'Laptop' }
    const model = { grant_id: '9007199254740994', name: 'Shared model' }
    const cloud = { name: 'own', type: 'user' as const, namespace: 'default', resource_user_id: 31 }
    const native = { runtime: 'codex' as const, model_id: 'native', provider: 'openai' }
    const both = { offered_device: device, offered_model: model }
    expect(offeredRunInput('test', both, devices[0], native)).toEqual({
      message: 'test',
      device_grant_id: device.grant_id,
      model_grant_id: model.grant_id,
    })
    expect(offeredRunInput('test', { offered_device: device }, devices[0], native)).toBeUndefined()
    expect(
      offeredRunInput('test', { offered_device: device }, null, {
        ...native,
        source: 'cloud',
        cloud_model: cloud,
      })
    ).toEqual({
      message: 'test',
      device_grant_id: device.grant_id,
      model: cloud,
    })
    expect(
      offeredRunInput('test', { offered_model: model }, { ...devices[0], status: 'offline' }, null)
    ).toBeUndefined()
    expect(offeredRunInput('test', { offered_model: model }, devices[0], null)).toEqual({
      message: 'test',
      model_grant_id: model.grant_id,
      device_id: 'agent',
    })
    expect(offeredRunInput('test', {}, devices[0], native)).toBeUndefined()
  })

  it('resolves a fixed App registration to the local executor after device discovery', () => {
    const local: DeviceInfo = {
      id: 0,
      device_id: 'local-executor',
      device_type: 'local',
      runtime_instance_id: 'shared-runtime',
      name: 'Local Executor',
      status: 'online',
      is_default: true,
    }
    const app = (id: number) => ({
      ...local,
      id,
      device_type: 'app',
      device_id: 'registered-app',
      socket_device_id: `app-record-${id}`,
      execution_target_id: `target-${id}`,
    })
    const visible = mergeDeviceLists([local], [app(83)])
    const resolve = (devices: DeviceInfo[], id: string, project?: string) =>
      resolveIssueRunTarget(devices, id, undefined, project, 'other')

    expect(resolve(visible, '83').deviceId).toBe(local.device_id)
    expect(resolve(visible, '0').problem).toBe('unavailable')
    expect(resolve(visible, 'registered-app').problem).toBe('unavailable')
    const conflict = { ...app(83), runtime_instance_id: 'different-runtime' }
    expect(resolve([...visible, conflict], '83').problem).toBe('unavailable')

    const renewed = mergeDeviceLists(localDeviceSnapshot(visible), [app(84)])
    expect(resolve(renewed, '83').problem).toBe('unavailable')
    expect(resolve(renewed, '84').deviceId).toBe(local.device_id)
    expect(resolve(renewed, '84', 'target-84').deviceId).toBe('target-84')
    expect(resolve(renewed, '84', 'target-83').problem).toBe('mismatch')
    const removed = mergeDeviceLists(localDeviceSnapshot(renewed), [])
    expect(resolve(removed, '84').problem).toBe('unavailable')
  })

  it('keeps the selected project device and leaves standalone model options behind', () => {
    const project = 'app-alias'
    const target = resolveIssueRunTarget(devices, '7', draft, project, 'default')
    expect(target.deviceId).toBe('app-alias')
    expect(target.draft).toBeUndefined()
    expect(
      resolveIssueRunTarget(devices, undefined, draft, null, 'default').deviceId
    ).toBeUndefined()
  })

  it('allows resetting a stale choice without overriding a mismatched project workspace', () => {
    const stale = resolveIssueRunTarget(devices, '7', draft, undefined, 'default')
    expect(stale.problem).toBe('stale')
    expect(stale.deviceId).toBeUndefined()
    expect(resolveIssueRunTarget(devices, '7', undefined, undefined, 'default').deviceId).toBe(
      'agent'
    )
    const project = 'personal'
    const conflict = resolveIssueRunTarget(devices, '7', undefined, project, 'default')
    expect(conflict.problem).toBe('mismatch')
    expect(conflict.deviceId).toBeUndefined()
  })
})

describe('personal task project association', () => {
  it('preserves an Issue status when attaching project tags', () => {
    const issue = { status: 'in_review', version: 4, tags: ['existing'] }
    expect(workItemAssociationUpdate(issue, ['existing', 'project:7'])).toEqual({
      version: 4,
      tags: ['existing', 'project:7'],
    })
  })

  it('does not write an Issue when its project association is unchanged', () => {
    expect(workItemAssociationUpdate({ version: 4, tags: ['project:7'] }, ['project:7'])).toBeNull()
  })
})

describe('personal task Issue status ownership', () => {
  it.each([
    { projectStore: 'local' as const },
    { projectStore: 'backend' as const, dispatchRoundId: 'human-round' },
  ])('leaves lifecycle and manager-owned status untouched: %j', async context => {
    const issues = { get: vi.fn(), update: vi.fn() }
    await expect(prepareIssueStartStatus(issues, 'issue', context)).resolves.toMatchObject({
      error: null,
    })
    expect(issues.get).not.toHaveBeenCalled()
    expect(issues.update).not.toHaveBeenCalled()
  })

  it.each(['inbox', 'pending', 'in_review'])(
    'starts an ordinary cloud Issue from %s',
    async status => {
      const source = { id: 'issue', status, tags: [], version: 3 }
      const issues = {
        get: vi.fn().mockResolvedValue(source),
        update: vi.fn().mockResolvedValue({ ...source, status: 'in_progress', version: 4 }),
      }
      await expect(
        prepareIssueStartStatus(issues, source.id, { projectStore: 'backend' })
      ).resolves.toMatchObject({ error: null })
      expect(issues.update).toHaveBeenCalledExactlyOnceWith(source.id, {
        version: 3,
        status: 'in_progress',
      })
    }
  )

  it('starts a direct human assignment without treating it as a manager round', async () => {
    const issues = {
      get: vi.fn().mockResolvedValue({ id: 'issue', status: 'pending', tags: [], version: 3 }),
      update: vi.fn().mockResolvedValue({}),
    }
    await expect(
      prepareIssueStartStatus(issues, 'issue', {
        projectStore: 'backend',
        dispatchRoundId: 'direct',
      })
    ).resolves.toMatchObject({ error: null })
    expect(issues.update).toHaveBeenCalledExactlyOnceWith('issue', {
      version: 3,
      status: 'in_progress',
    })
  })

  it('reports a cloud permission denial without rejecting the accepted task', async () => {
    const issues = {
      get: vi.fn().mockResolvedValue({ id: 'issue', status: 'pending', tags: [], version: 3 }),
      update: vi.fn().mockRejectedValue(new Error('Forbidden')),
    }
    await expect(
      prepareIssueStartStatus(issues, 'issue', { projectStore: 'backend' })
    ).resolves.toMatchObject({ error: 'Forbidden' })
    expect(issues.get).toHaveBeenCalledOnce()
    expect(issues.update).toHaveBeenCalledOnce()
  })
})

it('restores a rejected start only while its own status write is current', async () => {
  const before = { id: 'issue', status: 'pending', tags: [], version: 3 }
  const started = { ...before, status: 'in_progress', version: 4 }
  const issues = {
    get: vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(started),
    update: vi
      .fn()
      .mockResolvedValueOnce(started)
      .mockResolvedValueOnce({ ...before, version: 5 }),
  }
  const preparation = await prepareIssueStartStatus(issues, before.id, { projectStore: 'backend' })
  await preparation.rollback!()
  expect(issues.update).toHaveBeenNthCalledWith(2, before.id, { version: 4, status: 'pending' })
})

it.each([
  { status: 'in_progress', version: 5 },
  { status: 'in_review', version: 4 },
])('does not undo a concurrent Issue change after a rejected start: %j', async change => {
  const before = { id: 'issue', status: 'pending', tags: [], version: 3 }
  const started = { ...before, status: 'in_progress', version: 4 }
  const issues = {
    get: vi
      .fn()
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce({ ...started, ...change }),
    update: vi.fn().mockResolvedValue(started),
  }
  const preparation = await prepareIssueStartStatus(issues, before.id, { projectStore: 'backend' })
  await preparation.rollback!()
  expect(issues.update).toHaveBeenCalledOnce()
})

it('keeps the rollback compare-and-swap failure without retrying a newer revision', async () => {
  const before = { id: 'issue', status: 'pending', tags: [], version: 3 }
  const started = { ...before, status: 'in_progress', version: 4 }
  const issues = {
    get: vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(started),
    update: vi.fn().mockResolvedValueOnce(started).mockRejectedValueOnce(new Error('Conflict')),
  }
  const preparation = await prepareIssueStartStatus(issues, before.id, { projectStore: 'backend' })
  await expect(preparation.rollback!()).rejects.toThrow('Conflict')
  expect(issues.update).toHaveBeenCalledTimes(2)
})
