import { createComputerUseStatusStore } from './computerUseStatusStore'
import { getComputerUseStatus } from '@/desktop/computerUse'
import { subscribeDesktopHostEvents, type DesktopHostEvent } from '@/api/dsh/desktopHost'

vi.mock('@/desktop/computerUse', () => ({ getComputerUseStatus: vi.fn() }))
vi.mock('@/api/dsh/desktopHost', () => ({ subscribeDesktopHostEvents: vi.fn() }))

test('recovers a failed initial read without polling after recovery or unsubscription', async () => {
  vi.useFakeTimers()
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(subscribeDesktopHostEvents).mockReturnValue(() => {})
  vi.mocked(getComputerUseStatus)
    .mockRejectedValueOnce(new Error('Host unavailable'))
    .mockResolvedValue({ currentTool: 'click' } as Awaited<ReturnType<typeof getComputerUseStatus>>)
  const store = createComputerUseStatusStore()
  let stop = store.subscribe(vi.fn())
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getSnapshot()).toBeNull()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(store.getSnapshot()?.currentTool).toBe('click')
    const recoveredCalls = vi.mocked(getComputerUseStatus).mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(getComputerUseStatus).toHaveBeenCalledTimes(recoveredCalls)
    stop()
    vi.mocked(getComputerUseStatus).mockRejectedValue(new Error('Host unavailable'))
    stop = store.subscribe(vi.fn())
    await vi.advanceTimersByTimeAsync(0)
    const failedCalls = vi.mocked(getComputerUseStatus).mock.calls.length
    stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(getComputerUseStatus).toHaveBeenCalledTimes(failedCalls)
  } finally {
    stop()
    error.mockRestore()
    vi.mocked(getComputerUseStatus).mockReset()
    vi.useRealTimers()
  }
})

test('an action event remains visible while the initial status request stalls or finishes stale', async () => {
  vi.useFakeTimers()
  try {
    let finish!: (value: Awaited<ReturnType<typeof getComputerUseStatus>>) => void
    vi.mocked(getComputerUseStatus).mockReturnValue(
      new Promise(resolve => {
        finish = resolve
      })
    )
    let onEvent!: (event: DesktopHostEvent) => void
    vi.mocked(subscribeDesktopHostEvents).mockImplementation(handler => {
      onEvent = handler
      return () => {}
    })
    const store = createComputerUseStatusStore()
    const unsubscribe = store.subscribe(vi.fn())
    await vi.advanceTimersByTimeAsync(0)
    onEvent({
      sequence: 1,
      type: 'computerUse.changed',
      payload: { currentTool: 'click', paused: false },
    })
    expect(store.getSnapshot()?.currentTool).toBe('click')
    finish({ currentTool: null } as Awaited<ReturnType<typeof getComputerUseStatus>>)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getSnapshot()?.currentTool).toBe('click')
    onEvent({
      sequence: 2,
      type: 'computerUse.changed',
      payload: { currentTool: 'click', paused: true },
    })
    expect(store.getSnapshot()).toEqual({ currentTool: 'click', paused: true })
    onEvent({
      sequence: 3,
      type: 'computerUse.changed',
      payload: { currentTool: null, paused: true },
    })
    expect(store.getSnapshot()?.currentTool).toBeNull()
    expect(store.getSnapshot()?.paused).toBe(true)
    onEvent({
      sequence: 4,
      type: 'computerUse.changed',
      payload: { currentTool: null, paused: false },
    })
    expect(store.getSnapshot()?.paused).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(getComputerUseStatus).toHaveBeenCalledOnce()
    unsubscribe()
  } finally {
    vi.useRealTimers()
  }
})

test('a completed host event fences a delayed stop response even without view listeners', async () => {
  let onEvent!: (event: DesktopHostEvent) => void
  const release = vi.fn()
  vi.mocked(subscribeDesktopHostEvents).mockImplementation(handler => {
    onEvent = handler
    return release
  })
  const store = createComputerUseStatusStore()
  let finish!: (value: Awaited<ReturnType<typeof getComputerUseStatus>>) => void
  const pending = store.updateFrom(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  onEvent({
    sequence: 1,
    type: 'computerUse.changed',
    payload: { currentTool: null, paused: true },
  })
  finish({ currentTool: 'click', paused: false } as Awaited<
    ReturnType<typeof getComputerUseStatus>
  >)
  await pending
  expect(store.getSnapshot()?.currentTool).toBeNull()
  expect(store.getSnapshot()?.paused).toBe(true)
  expect(release).toHaveBeenCalledOnce()

  await store.updateFrom(
    async () => ({ currentTool: 'new-action' }) as Awaited<ReturnType<typeof getComputerUseStatus>>
  )
  expect(store.getSnapshot()?.currentTool).toBe('new-action')
})

test('keeps consecutive app requests distinct within a script and rejects late or malformed prompts', () => {
  let onEvent!: (event: DesktopHostEvent) => void
  vi.mocked(subscribeDesktopHostEvents).mockImplementation(handler => {
    onEvent = handler
    return () => {}
  })
  const store = createComputerUseStatusStore()
  const unsubscribe = store.subscribe(vi.fn())
  const publish = (sequence: number, pendingApp?: unknown) =>
    onEvent({
      sequence,
      type: 'computerUse.changed',
      payload: { currentTool: 'run_script', paused: false, pendingApp },
    })
  const app = {
    requestId: 'one',
    name: 'Editor',
    executable: '/apps/Editor',
    tool: 'click',
    canRemember: true,
  }
  const desktop = {
    requestId: 'two',
    name: 'get_desktop_state',
    tool: 'get_desktop_state',
    canRemember: false,
  }
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    publish(1, app)
    expect(store.getSnapshot()?.pendingApp).toEqual(app)
    publish(3, desktop)
    publish(2)
    expect(store.getSnapshot()?.pendingApp).toEqual(desktop)
    publish(4, { ...desktop, canRemember: 'false' })
    expect(store.getSnapshot()?.pendingApp).toBeUndefined()
    expect(error).toHaveBeenCalledOnce()
    publish(5, { ...app, requestId: 'three' })
    expect(store.getSnapshot()?.pendingApp?.name).toBe('Editor')
    publish(6)
    publish(3, desktop)
    expect(store.getSnapshot()?.pendingApp).toBeUndefined()
    const action = {
      ...app,
      requestId: 'four',
      identifier: '1234abcd',
      canRemember: false,
      risk: 'send',
    }
    publish(7, app)
    publish(8, action)
    expect(store.getSnapshot()?.pendingApp).toEqual(action)
    publish(9, { ...action, canRemember: true })
    expect(store.getSnapshot()?.pendingApp).toBeUndefined()
    publish(10, { ...action, risk: 'unknown' })
    expect(store.getSnapshot()?.pendingApp).toBeUndefined()
    publish(11, { ...action, identifier: undefined })
    expect(store.getSnapshot()?.pendingApp).toBeUndefined()
    publish(12, { ...action, risk: undefined })
    expect(store.getSnapshot()?.pendingApp).toBeUndefined()
    publish(13, { ...desktop, risk: 'payment' })
    expect(store.getSnapshot()?.pendingApp?.risk).toBe('payment')
    const batch = {
      ...action,
      tool: 'run_steps',
      step: { index: 2, total: 3, tool: 'click', windowId: 4 },
    }
    publish(14, batch)
    expect(store.getSnapshot()?.pendingApp).toEqual(batch)
    publish(15, { ...batch, step: { ...batch.step, index: 4 } })
    expect(store.getSnapshot()?.pendingApp).toBeUndefined()
    publish(16, { ...batch, step: undefined })
    expect(store.getSnapshot()?.pendingApp).toBeUndefined()
  } finally {
    unsubscribe()
    error.mockRestore()
  }
})
