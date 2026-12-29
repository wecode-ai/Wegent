import { act, render, renderHook, screen } from '@testing-library/react'
import type { CollaborationProject, SharedWorkspaceApi } from '@wegent/collaboration'
import { afterEach, expect, it, vi } from 'vitest'
import * as desktopHost from '@/api/dsh/desktopHost'
import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import type { StandInExecutorApi } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import * as environment from '@/lib/runtime-environment'
import { PersonalAssistantAccountSetup } from './PersonalAssistantAccountSetup'
import { createPersonalStandInWorkspaceSource } from './personalStandInWorkspaceSource'
import { account, makeAccount } from './standInConnectionFixtures'
import { useStandInInbox } from './useStandInInbox'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function mainWindow() {
  vi.spyOn(environment, 'isElectronRuntime').mockReturnValue(true)
  vi.spyOn(environment, 'getDesktopWindowLabel').mockReturnValue('main')
  return vi.spyOn(desktopHost, 'invokeDesktopHost').mockResolvedValue(undefined)
}

const target = { ...account, deviceId: 'cloud' }
const observation = { accountScope: 'first', embedded: false, requestLeave: vi.fn() }

it('keeps one workspace read and readiness notification through repeated activation', async () => {
  const ready = mainWindow()
  const pending = Promise.withResolvers<CollaborationProject[]>()
  const refresh = Promise.withResolvers<CollaborationProject[]>()
  const list = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockReturnValueOnce(refresh.promise)
    .mockResolvedValue([])
  const api = { projects: { list } } as unknown as SharedWorkspaceApi
  const source = createPersonalStandInWorkspaceSource()
  const subscribe = (active: boolean) =>
    source.subscribe({ ...observation, active, api, target: { ...target } }, vi.fn())
  let detach = subscribe(false)
  for (let i = 0; i < 5; i++) {
    detach()
    detach = subscribe(true)
    detach()
    detach = subscribe(false)
  }
  expect(list).toHaveBeenCalledTimes(1)
  expect(ready).toHaveBeenCalledTimes(1)
  expect(ready).toHaveBeenCalledWith('renderer.startupReady')
  const projects = [{ id: 'local' }] as CollaborationProject[]
  pending.resolve(projects)
  await pending.promise
  detach()
  detach = subscribe(true)
  expect(source.getSnapshot().projects).toBe(projects)
  expect(source.getSnapshot().loadingProjects).toBe(false)
  expect(list).toHaveBeenCalledTimes(2)
  detach()
  subscribe(false)()
  detach = subscribe(true)
  expect(list).toHaveBeenCalledTimes(2)
  const restored = [...projects, { id: 'cloud' }] as CollaborationProject[]
  refresh.resolve(restored)
  await refresh.promise
  expect(source.getSnapshot().projects).toBe(restored)
  expect(ready).toHaveBeenCalledTimes(1)
  source.reloadProjects()
  expect(source.getSnapshot().projects).toBe(restored)
  expect(source.getSnapshot().loadingProjects).toBe(true)
  await Promise.resolve()
  expect(source.getSnapshot().projects).toEqual([])
  expect(list).toHaveBeenCalledTimes(3)
  detach()
})

it.each(['account', 'api', 'device'])(
  'retries a failed readiness notification and discards reads after changing %s',
  async change => {
    const ready = mainWindow().mockRejectedValueOnce(new Error('not ready'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const stale = Promise.withResolvers<CollaborationProject[]>()
    const list = vi
      .fn()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue([{ id: 'second' }])
    const api = { projects: { list } } as unknown as SharedWorkspaceApi
    const source = createPersonalStandInWorkspaceSource()
    const first = { ...observation, api, target, active: true }
    source.subscribe(first, vi.fn())()
    source.subscribe({ ...first, active: false }, vi.fn())()
    await Promise.resolve()
    const next = {
      ...first,
      accountScope: change === 'account' ? 'second' : first.accountScope,
      target: change === 'device' ? { ...target, deviceId: 'second' } : target,
      api: change === 'api' ? { ...api } : api,
    }
    const detach = source.subscribe(next, vi.fn())
    await Promise.resolve()
    stale.resolve([{ id: 'first' }] as CollaborationProject[])
    await stale.promise
    expect(ready).toHaveBeenCalledTimes(2)
    expect(source.getSnapshot().projects).toEqual([{ id: 'second' }])
    detach()
  }
)

it('defers a changed device catalog while the setup pane is hidden', async () => {
  const pending = Promise.withResolvers<PersonalAssistantAccount | null>()
  const get = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(makeAccount())
  const services = { personalAssistantAccountApi: { get } } as unknown as WorkbenchServices
  const view = (active: boolean, deviceId: string) => (
    <PersonalAssistantAccountSetup
      services={services}
      userId={1}
      active={active}
      initialEntry={{ kind: 'identity', profileId: '@primary', deviceId, scheduled: false }}
    >
      {current => current?.revision}
    </PersonalAssistantAccountSetup>
  )
  const { rerender } = render(view(true, 'cloud'))
  rerender(view(false, 'cloud'))
  rerender(view(false, 'local'))
  expect(get).toHaveBeenCalledTimes(1)
  rerender(view(true, 'local'))
  await act(async () => pending.resolve(makeAccount(undefined, 'old')))
  expect(await screen.findByText('rev-1')).toBeVisible()
})

it('shares a pending account read across visibility changes without initializing while hidden', async () => {
  const pending = Promise.withResolvers<PersonalAssistantAccount | null>()
  const get = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(makeAccount())
  const initialize = vi.fn()
  const services = {
    personalAssistantAccountApi: { get, initialize },
  } as unknown as WorkbenchServices
  const view = (active: boolean) => (
    <PersonalAssistantAccountSetup services={services} userId={1} active={active}>
      {current => current?.revision}
    </PersonalAssistantAccountSetup>
  )
  const { rerender } = render(view(false))
  expect(get).not.toHaveBeenCalled()
  for (let i = 0; i < 5; i++) {
    rerender(view(true))
    rerender(view(false))
  }
  expect(get).toHaveBeenCalledTimes(1)
  await act(async () => pending.resolve(null))
  expect(initialize).not.toHaveBeenCalled()
  rerender(view(true))
  expect(await screen.findByText('rev-1')).toBeVisible()
})

it('shares pending inbox reads and ignores stale items after a device switch', async () => {
  vi.useFakeTimers()
  type Inbox = Awaited<ReturnType<StandInExecutorApi['inbox']>>
  const pending = Promise.withResolvers<Inbox>()
  const inbox = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ items: [] })
  const api = { inbox } as unknown as StandInExecutorApi
  const { rerender, result } = renderHook(
    ({ device, active }) => useStandInInbox(api, 1, device, active),
    { initialProps: { device: 'first', active: false } }
  )
  for (let i = 0; i < 5; i++) {
    rerender({ device: 'first', active: true })
    rerender({ device: 'first', active: false })
  }
  expect(inbox).toHaveBeenCalledTimes(1)
  rerender({ device: 'second', active: true })
  await act(async () => pending.resolve({ items: [{ id: 'old' }], sourceErrors: [] } as Inbox))
  expect(result.current.scope).toBe('1:second')
  expect(result.current.items).toEqual([])
  const poll = Promise.withResolvers<Inbox>()
  inbox.mockReturnValueOnce(poll.promise)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000)
  })
  expect(inbox).toHaveBeenCalledTimes(3)
  rerender({ device: 'second', active: false })
  await act(async () => poll.resolve({ items: [], sourceErrors: [] }))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000)
  })
  expect(inbox).toHaveBeenCalledTimes(3)
})
