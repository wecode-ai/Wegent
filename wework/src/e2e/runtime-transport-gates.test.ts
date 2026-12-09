// @vitest-environment node

import { afterEach, expect, test, vi } from 'vitest'
import {
  armRuntimeTransportGate,
  deliverRuntimeTransport,
  gateRuntimeRequest,
  gateRuntimeResponse,
  readRuntimeTransportGate,
  releaseRuntimeTransportGate,
  resetRuntimeTransportGates,
} from './runtime-transport-gates'

afterEach(() => {
  vi.stubEnv('VITE_WEWORK_E2E', 'true')
  resetRuntimeTransportGates()
  vi.unstubAllEnvs()
})

test('production neither installs a gate nor reads stored gates during delivery', async () => {
  vi.stubEnv('MODE', 'production')
  vi.stubEnv('VITE_WEWORK_E2E', 'false')
  expect(() =>
    armRuntimeTransportGate({ id: 'blocked', kind: 'event', name: 'response.completed' })
  ).toThrow('only available in E2E')
  vi.resetModules()
  const production = await import('./runtime-transport-gates')
  const getItem = vi.fn(() => {
    throw new Error('Production touched runtime gate storage')
  })
  vi.stubGlobal('sessionStorage', { getItem })
  try {
    const deliver = vi.fn()
    production.deliverRuntimeTransport('event', 'response.completed', {}, deliver)
    expect(deliver).toHaveBeenCalledOnce()
    expect(getItem).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('a request observation forwards the real operation without awaiting its response', () => {
  vi.stubEnv('VITE_WEWORK_E2E', 'true')
  armRuntimeTransportGate({
    id: 'request',
    kind: 'request',
    name: 'runtime.tasks.transcript',
    hold: false,
  })
  const forward = vi.fn()
  deliverRuntimeTransport('request', 'runtime.tasks.transcript', { params: { limit: 5 } }, forward)
  expect(forward).toHaveBeenCalledOnce()
  expect(readRuntimeTransportGate('request')?.value).toEqual({ params: { limit: 5 } })
})

test('a gate armed for reload holds the next renderer request only once', async () => {
  vi.stubEnv('VITE_WEWORK_E2E', 'true')
  const entries = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  })
  try {
    const rule = { id: 'startup-read', kind: 'request', name: 'preferences.get' } as const
    const value = { params: { requireReadable: true } }
    const current = vi.fn()
    armRuntimeTransportGate({ ...rule, afterReload: true })
    deliverRuntimeTransport(rule.kind, rule.name, value, current)
    expect(current).toHaveBeenCalledOnce()

    vi.resetModules()
    const next = await import('./runtime-transport-gates')
    const startup = vi.fn()
    next.deliverRuntimeTransport(rule.kind, rule.name, value, startup)
    expect(next.readRuntimeTransportGate(rule.id)?.value).toEqual(value)
    expect(startup).not.toHaveBeenCalled()
    next.releaseRuntimeTransportGate(rule.id)
    expect(startup).toHaveBeenCalledOnce()
    expect(entries.size).toBe(0)
  } finally {
    vi.unstubAllGlobals()
  }
})

test('holding an actual response leaves live events independent and preserves its identity', async () => {
  vi.stubEnv('VITE_WEWORK_E2E', 'true')
  armRuntimeTransportGate({
    id: 'history',
    kind: 'response',
    name: 'runtime.tasks.transcript',
    where: [{ path: 'result.turns.*.status', equals: 'failed' }],
  })
  const result = { turns: [{ id: 'native-turn', status: 'failed' }] }
  let settled = false
  const pending = gateRuntimeResponse('runtime.tasks.transcript', {}, result).then(value => {
    settled = true
    return value
  })
  const live = vi.fn()
  deliverRuntimeTransport('event', 'response.block.created', { sequence: 2 }, live)
  await Promise.resolve()
  expect(live).toHaveBeenCalledOnce()
  expect(settled).toBe(false)
  expect(readRuntimeTransportGate('history')?.value).toEqual({ params: {}, result })
  releaseRuntimeTransportGate('history')
  expect(await pending).toBe(result)
})

test('drops one completed response as a transport loss and forwards the retry', async () => {
  vi.stubEnv('VITE_WEWORK_E2E', 'true')
  armRuntimeTransportGate({
    id: 'finish',
    kind: 'response',
    name: 'attachment.finish',
    drop: true,
  })
  const result = '/draft/attachment.bin'
  const transportError = Object.assign(new Error('response lost'), {
    name: 'DesktopHostTransportError',
  })

  await expect(
    gateRuntimeResponse('attachment.finish', { uploadId: 'upload-1' }, result, () => transportError)
  ).rejects.toBe(transportError)
  expect(readRuntimeTransportGate('finish')).toMatchObject({
    deliveries: 0,
    dropped: true,
    value: { params: { uploadId: 'upload-1' }, result },
  })
  await expect(
    gateRuntimeResponse('attachment.finish', { uploadId: 'upload-1' }, result, () => transportError)
  ).resolves.toBe(result)
})

test('rejects a held native request only after a second request has reached its gate', async () => {
  vi.stubEnv('VITE_WEWORK_E2E', 'true')
  const method = 'runtime.tasks.send'
  const device = 'cloud-device'
  armRuntimeTransportGate({
    id: 'native',
    kind: 'request',
    name: method,
    hold: true,
    rejectRequest: 'native reply disconnected',
    where: [{ path: 'params.clientUserMessageId', equals: 'native-reply' }],
  })
  armRuntimeTransportGate({ id: 'answer', kind: 'request', name: method })
  const native = gateRuntimeRequest(method, { clientUserMessageId: 'native-reply' }, device)
  const rejection = expect(native).rejects.toThrow('native reply disconnected')
  const answer = gateRuntimeRequest(method, { clientUserMessageId: 'task-answer' }, device)
  expect(readRuntimeTransportGate('native')).toMatchObject({ deliveries: 0 })
  expect(readRuntimeTransportGate('native')?.dropped).toBeUndefined()
  expect(readRuntimeTransportGate('answer')).toMatchObject({ deliveries: 0 })
  releaseRuntimeTransportGate('answer')
  await expect(answer).resolves.toBeUndefined()
  releaseRuntimeTransportGate('native')
  await rejection
  expect(readRuntimeTransportGate('native')).toMatchObject({ deliveries: 0, dropped: true })
})

test('replaying an observed event preserves the real payload and reset releases pending readers', async () => {
  vi.stubEnv('VITE_WEWORK_E2E', 'true')
  armRuntimeTransportGate({ id: 'goal', kind: 'event', name: 'runtime.goal.updated', hold: false })
  const event = {
    sequence: 3,
    payload: { taskId: 'real-task', data: { goal: { status: 'complete' } } },
  }
  const delivered: unknown[] = []
  deliverRuntimeTransport('event', 'runtime.goal.updated', event, () => delivered.push(event))
  releaseRuntimeTransportGate('goal')
  expect(delivered).toEqual([event, event])
  expect(readRuntimeTransportGate('goal')?.deliveries).toBe(2)
  armRuntimeTransportGate({ id: 'work', kind: 'response', name: 'runtime.tasks.list' })
  const work = { projects: [] }
  const pending = gateRuntimeResponse('runtime.tasks.list', {}, work)
  resetRuntimeTransportGates()
  expect(await pending).toBe(work)
})

test('following responses stay held only for the matching device and request', async () => {
  vi.stubEnv('VITE_WEWORK_E2E', 'true')
  armRuntimeTransportGate({
    id: 'work',
    kind: 'response',
    name: 'runtime.tasks.list',
    holdFollowing: true,
    where: [{ path: 'params.projectId', equals: 'project-1' }],
    firstWhere: [{ path: 'result.running', equals: true }],
  })
  const stale = { running: true }
  const fresh = { running: false }
  const scope = { deviceId: 'cloud-device' }
  const params = { projectId: 'project-1' }
  const listWork = (deviceId: string, projectId: string, result: typeof stale) =>
    gateRuntimeResponse('runtime.tasks.list', { projectId }, result, undefined, { deviceId })
  await expect(listWork(scope.deviceId, params.projectId, fresh)).resolves.toBe(fresh)
  expect(readRuntimeTransportGate('work')).toBeNull()
  const first = listWork(scope.deviceId, params.projectId, stale)
  let freshDelivered = false
  const following = listWork(scope.deviceId, params.projectId, fresh).then(value => {
    freshDelivered = true
    return value
  })
  await expect(listWork('other-device', params.projectId, fresh)).resolves.toBe(fresh)
  await expect(listWork(scope.deviceId, 'project-2', fresh)).resolves.toBe(fresh)
  expect(readRuntimeTransportGate('work')?.deliveries).toBe(0)
  releaseRuntimeTransportGate('work')
  expect(await first).toBe(stale)
  expect(freshDelivered).toBe(false)
  resetRuntimeTransportGates()
  expect(await following).toBe(fresh)
})
