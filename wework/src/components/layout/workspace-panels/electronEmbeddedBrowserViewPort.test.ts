import { afterEach, expect, test, vi } from 'vitest'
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
  expect(native.style.opacity).toBe('0')
  expect(native.inert).toBe(true)
  expect(native.style.pointerEvents).toBe('none')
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
  expect(native.style.opacity).toBe('0')
  expect(native.inert).toBe(true)
  expect(native).toHaveAttribute('aria-hidden', 'true')
  expect(native.style.pointerEvents).toBe('none')
  expect(native.style.width).toBe('1280px')
  expect(native.style.height).toBe('800px')
  release()
  await Promise.resolve()
  await Promise.resolve()
  expect(native.isConnected).toBe(false)
})

test('keeps native viewport geometry stable while its workspace track translates', async () => {
  const shell = document.createElement('div')
  const track = document.createElement('div')
  track.dataset.testid = 'right-workspace-panel-motion'
  const placeholder = document.createElement('div')
  track.append(placeholder)
  shell.append(track)
  document.body.append(shell)
  let offset = 0
  vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(500, 40, 400, 400))
  vi.spyOn(track, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(500 + offset, 40, 400, 400)
  )
  vi.spyOn(placeholder, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(510 + offset, 80, 380, 300)
  )
  const port = createElectronEmbeddedBrowserViewPort()
  const metadata = {
    active: true,
    interactionBlocked: false,
    panelOpen: true,
    label: 'panel-motion-contract',
  }
  let release = port.bind(placeholder, metadata)
  const native = document.querySelector<HTMLElement>(
    '[data-wework-browser-webview="panel-motion-contract"]'
  )!
  const nativeTrack = native.parentElement!
  const viewport = nativeTrack.parentElement!
  expect(viewport.style.left).toBe('500px')
  expect(viewport.style.width).toBe('400px')
  expect(native.style.left).toBe('10px')
  expect(native.style.width).toBe('380px')

  offset = 200
  port.measure()
  expect(native.style.left).toBe('10px')
  expect(native.style.width).toBe('380px')

  release()
  release = port.bind(placeholder, { ...metadata, panelOpen: false })
  expect(native.style.opacity).toBe('1')
  expect(native.inert).toBe(false)
  expect(native.style.pointerEvents).toBe('none')
  expect(nativeTrack.inert).toBe(true)
  release()
  release = port.bind(placeholder, { ...metadata, panelOpen: false, active: false })
  expect(native.style.opacity).toBe('0')
  expect(native.inert).toBe(true)
  expect(native).toHaveAttribute('aria-hidden', 'true')
  expect(native.isConnected).toBe(true)
  release()
  await Promise.resolve()
  await Promise.resolve()
  expect(viewport.isConnected).toBe(false)
})
