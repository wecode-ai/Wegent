import { afterEach, expect, test, vi } from 'vitest'
import { ComputerUsePreview, previewFrame, type PreviewFrame } from './computer-use-preview.js'

const target = { pid: 23, window_id: 42 }
const image = { mimeType: 'image/jpeg', dataBase64: 'YWJj' }
const valid = { ...target, display_only: true, screenshot_frame_valid: true, app_name: 'Notes' }
function frame(fields: Record<string, unknown>, images = [image]) {
  return previewFrame(target, {
    images,
    structuredJson: JSON.stringify({ ...valid, ...fields }),
    isError: false,
    rawJson: '{}',
    text: '',
    degraded: false,
  })
}
afterEach(() => vi.useRealTimers())

test('only delivers a single valid, non-composited display frame for the exact target', () => {
  expect(frame({})).toEqual({ app: 'Notes', image: 'data:image/jpeg;base64,YWJj' })
  for (const fields of [
    { pid: 11 },
    { window_id: 43 },
    { display_only: false },
    { screenshot_composited: true },
    { screenshot_frame_valid: false },
    { window_enabled: false },
    { dialogs: [{ modal: true, transient_for: 42 }] },
  ])
    expect(frame(fields)).toBeUndefined()
  expect(frame({}, [image, image])).toBeUndefined()
  expect(frame({}, [{ ...image, mimeType: 'image/svg+xml' }])).toBeUndefined()
})

test('holds at most one snapshot, discards superseded frames, and stops sampling when collapsed or idle', async () => {
  vi.useFakeTimers()
  const panel = { show: vi.fn(), close: vi.fn(), isOwnWindow: () => false }
  const view = new ComputerUsePreview(panel)
  const late = Promise.withResolvers<PreviewFrame | undefined>()
  const capture = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue({ image: 'current' })
  const takeOver = vi.fn()
  const state = () => panel.show.mock.lastCall![0]
  view.begin('click', capture, takeOver).target(target)
  const stale = state()
  const next = view.begin('verify_state', capture, takeOver)
  next.target({ ...target, window_id: 44 })
  stale.onTakeOver()
  expect(takeOver).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(capture).toHaveBeenCalledTimes(1)
  late.resolve({ image: 'expired' })
  await vi.advanceTimersByTimeAsync(0)
  expect(state().image).toBeUndefined()
  await vi.advanceTimersByTimeAsync(500)
  expect(state().image).toBe('current')
  expect(panel.show.mock.calls.every(([s]) => s.image !== 'expired')).toBe(true)
  for (let i = 0; i < 2; i++) {
    state().onToggle()
    const count = capture.mock.calls.length
    expect(state().image).toBeUndefined()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(capture).toHaveBeenCalledTimes(count)
    state().onToggle()
    await vi.advanceTimersByTimeAsync(0)
    expect(state().image).toBe('current')
  }
  next.finish()
  const count = capture.mock.calls.length
  expect(state().waiting).toBe(true)
  await vi.advanceTimersByTimeAsync(5_000)
  expect(capture).toHaveBeenCalledTimes(count)
  expect(panel.close).toHaveBeenCalledOnce()
  state().onTakeOver()
  expect(takeOver).not.toHaveBeenCalled()
})

test('completes one queued frame for a short action, unless collapsed or stopped', async () => {
  vi.useFakeTimers()
  const panel = { show: vi.fn(), close: vi.fn(), isOwnWindow: () => false }
  const view = new ComputerUsePreview(panel)
  const state = () => panel.show.mock.lastCall![0]
  const capture = vi.fn(async () => ({ image: 'latest' }))
  const start = () => {
    const step = view.begin('type_text', capture, vi.fn())
    step.target(target)
    step.finish()
  }
  start()
  await vi.advanceTimersByTimeAsync(0)
  start()
  expect(state().image).toBeUndefined()
  await vi.advanceTimersByTimeAsync(500)
  expect(state()).toMatchObject({ image: 'latest', waiting: true })
  start()
  state().onToggle()
  state().onToggle()
  await vi.advanceTimersByTimeAsync(1000)
  expect(state().image).toBeUndefined()
  expect(capture).toHaveBeenCalledTimes(2)
  start()
  await vi.advanceTimersByTimeAsync(0)
  start()
  view.close()
  await vi.advanceTimersByTimeAsync(5000)
  expect(capture).toHaveBeenCalledTimes(3)
  expect(panel.close).toHaveBeenCalledOnce()
})

test('retries a failed frame only on another step for the same window', async () => {
  vi.useFakeTimers()
  const panel = { show: vi.fn(), close: vi.fn(), isOwnWindow: () => false }
  const view = new ComputerUsePreview(panel)
  const capture = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ image: 'back' })
  const action = view.begin('run_script', capture, vi.fn())
  action.target(target)
  await vi.advanceTimersByTimeAsync(1200)
  expect(capture).toHaveBeenCalledTimes(1)
  action.target({ ...target })
  action.finish()
  await vi.advanceTimersByTimeAsync(1200)
  expect(capture).toHaveBeenCalledTimes(2)
  expect(panel.show.mock.lastCall![0].image).toBe('back')
  view.close()
})

test('limits capture across rapid actions and target changes, and stops on renderer failure', async () => {
  vi.useFakeTimers()
  const panel = { show: vi.fn(), close: vi.fn(), isOwnWindow: () => false }
  const view = new ComputerUsePreview(panel)
  const late = Promise.withResolvers<PreviewFrame>()
  const capture = vi.fn().mockResolvedValueOnce({ image: 'first' }).mockReturnValue(late.promise)
  const start = () => view.begin('run_script', capture, vi.fn())
  for (let i = 0; i < 20; i++) {
    const action = start()
    action.target(target)
    await vi.advanceTimersByTimeAsync(0)
    action.finish()
  }
  const latest = start()
  for (let i = 1; i <= 20; i++) latest.target({ ...target, window_id: i })
  await vi.advanceTimersByTimeAsync(499)
  expect(capture).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(capture).toHaveBeenCalledTimes(2)
  expect(capture).toHaveBeenLastCalledWith({ ...target, window_id: 20 })
  panel.show.mock.lastCall![0].onUnavailable()
  const shown = panel.show.mock.calls.length
  late.resolve({ image: 'discard' })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(capture).toHaveBeenCalledTimes(2)
  expect(panel.show).toHaveBeenCalledTimes(shown)
  latest.finish()
  await vi.advanceTimersByTimeAsync(5_000)
  start().target(target)
  expect(capture).toHaveBeenCalledTimes(3)
  view.close()
})

test('isolates Linux workbench frames from other targets and a replaced main window', async () => {
  vi.useFakeTimers()
  const panel = { show: vi.fn(), close: vi.fn(), isOwnWindow: (id: number) => id === 99 }
  const frame = {
    isEmpty: () => false,
    getSize: () => ({ width: 240, height: 160 }),
    toJPEG: vi.fn(() => Buffer.from('abc')),
  }
  const late = Promise.withResolvers<typeof frame>()
  const main = {
    isDestroyed: () => false,
    isVisible: () => true,
    isEnabled: () => true,
    getMediaSourceId: () => 'window:42:0',
    capturePage: vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue(frame),
  }
  let current = main
  const view = new ComputerUsePreview(panel, () => current)
  const native = vi.fn().mockResolvedValue(undefined)
  const self = { pid: process.pid, window_id: 42 }
  const show = (target: typeof self) => view.begin('verify_state', native, vi.fn()).target(target)
  show(self)
  current = { ...main }
  late.resolve(frame)
  await vi.advanceTimersByTimeAsync(500)
  expect(frame.toJPEG).not.toHaveBeenCalled()
  expect(panel.show.mock.lastCall![0].image).toBeUndefined()
  show(self)
  await vi.advanceTimersByTimeAsync(0)
  expect(panel.show.mock.lastCall![0].image).toBe('data:image/jpeg;base64,YWJj')
  show({ ...self, window_id: 99 })
  await vi.advanceTimersByTimeAsync(500)
  expect(native).not.toHaveBeenCalled()
  for (const other of [
    { ...self, window_id: 43 },
    { ...self, pid: process.pid + 1 },
  ]) {
    show(other)
    await vi.advanceTimersByTimeAsync(500)
    expect(native).toHaveBeenLastCalledWith(other)
  }
  expect(main.capturePage).toHaveBeenCalledTimes(2)

  const stuck = Promise.withResolvers<typeof frame>()
  main.capturePage.mockReturnValueOnce(stuck.promise)
  show(self)
  await vi.advanceTimersByTimeAsync(1500)
  show(self)
  await vi.advanceTimersByTimeAsync(500)
  expect(main.capturePage).toHaveBeenCalledTimes(3)
  view.close()
  const external = { ...self, pid: process.pid + 2 }
  native.mockResolvedValueOnce({ image: 'external' })
  show(external)
  // The blocked duplicate still observes the shared 500 ms frame budget across close.
  await vi.advanceTimersByTimeAsync(499)
  expect(native).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(native).toHaveBeenLastCalledWith(external)
  stuck.resolve(frame)
  await vi.advanceTimersByTimeAsync(0)
  expect(panel.show.mock.lastCall![0].image).toBe('external')
  expect(frame.toJPEG).toHaveBeenCalledOnce()
  view.close()
})
