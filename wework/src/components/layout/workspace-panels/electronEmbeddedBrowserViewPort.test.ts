import { afterEach, expect, test, vi } from 'vitest'
import * as browser from '@/lib/embedded-browser'
import { createBrowserAgentCursorPort } from './browserAgentCursorPort'
import { createElectronEmbeddedBrowserViewPort } from './electronEmbeddedBrowserViewPort'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

test('retains native ownership while coalescing metadata binds and cancels released work', async () => {
  const frames = new Map<number, FrameRequestCallback>()
  let sequence = 0
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++sequence, callback)
    return sequence
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => {
    frames.delete(id)
  })
  const placeholder = document.createElement('div')
  document.body.append(placeholder)
  let left = 20
  const measure = vi
    .spyOn(placeholder, 'getBoundingClientRect')
    .mockImplementation(() => new DOMRect(left, 30, 200, 100))
  const port = createElectronEmbeddedBrowserViewPort()
  const metadata = { active: true, interactionBlocked: false, label: 'geometry-contract' }
  let release = port.bind(placeholder, metadata)
  const ownership = port.getOwnership()
  const native = document.querySelector<HTMLElement>(
    '[data-testid="workspace-browser-electron-webview"]'
  )!
  expect(native.style.left).toBe('20px')
  measure.mockClear()
  left = 80
  for (let index = 0; index < 3; index += 1) {
    release()
    // Cursor refs can bind between metadata ref cleanup and its same-commit replacement.
    expect(port.getOwnership()).toBe(ownership)
    release = port.bind(placeholder, { ...metadata, interactionBlocked: index === 2 })
  }
  await Promise.resolve()
  expect(port.getOwnership()).toBe(ownership)
  expect(native.style.pointerEvents).toBe('none')
  expect(measure).not.toHaveBeenCalled()
  expect(frames.size).toBe(1)
  const pending = [...frames.values()]
  frames.clear()
  pending.forEach(callback => callback(0))
  expect(native.style.left).toBe('80px')
  expect(measure).toHaveBeenCalledOnce()
  const cursorHost = port.getSnapshot()
  expect(cursorHost?.isConnected).toBe(true)
  placeholder.remove()
  release()
  release = port.bind(placeholder, { ...metadata, active: false })
  expect(native.style.visibility).toBe('hidden')
  expect(port.getSnapshot()).toBe(cursorHost)
  expect(port.getOwnership()).toBe(ownership)
  document.body.append(placeholder)
  release()
  release = port.bind(placeholder, metadata)
  release()
  await Promise.resolve()
  await Promise.resolve()
  expect(frames.size).toBe(0)
  expect(port.getOwnership()).toBeNull()
  expect(native.isConnected).toBe(false)
})

test('initializes hidden background webviews with a desktop viewport before first visible layout', async () => {
  const placeholder = document.createElement('div')
  document.body.append(placeholder)
  vi.spyOn(placeholder, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 0, 0))
  const port = createElectronEmbeddedBrowserViewPort()
  const release = port.bind(placeholder, {
    active: false,
    interactionBlocked: true,
    label: 'hidden-background-task',
  })
  const native = document.querySelector<HTMLElement>(
    '[data-testid="workspace-browser-electron-webview"]'
  )!
  expect(native.style.visibility).toBe('hidden')
  expect(native.style.pointerEvents).toBe('none')
  expect(native.style.width).toBe('1280px')
  expect(native.style.height).toBe('800px')
  release()
  await Promise.resolve()
  await Promise.resolve()
  expect(native.isConnected).toBe(false)
})

test('places a delayed cursor move at its target before acknowledging arrival', () => {
  const cursor = document.createElement('div')
  cursor.append(document.createElement('div'))
  document.body.append(cursor)
  const notify = vi.spyOn(browser, 'notifyEmbeddedBrowserAgentCursorArrived').mockResolvedValue()
  const owner = Symbol()
  const port = createBrowserAgentCursorPort()
  const first = {
    label: 'delayed-cursor',
    visible: true,
    animateMovement: true,
    moveSequence: 1,
    x: 10,
    y: 10,
    createdAtUnixMs: Date.now(),
  }
  const bind = (move: typeof first) => port.bind(cursor, move, first.label, 1, () => owner)
  bind(first)?.()
  const target = { ...first, moveSequence: 2, x: 310, createdAtUnixMs: Date.now() - 1250 }
  const release = bind(target)
  expect(cursor.style.transform).toBe('translate3d(307px, 7px, 0)')
  expect(notify).toHaveBeenLastCalledWith(first.label, 2)
  release?.()
})
