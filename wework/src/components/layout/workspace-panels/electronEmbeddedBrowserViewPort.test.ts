import { afterEach, expect, test, vi } from 'vitest'
import { createElectronEmbeddedBrowserViewPort } from './electronEmbeddedBrowserViewPort'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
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

test('keeps native viewport unclipped at rest and clips only during workspace panel motion', async () => {
  class ControlledEffect {
    constructor(private readonly keyframes: Keyframe[]) {}
    getTiming() {
      return { duration: 400, delay: 0, easing: 'ease' }
    }
    getKeyframes() {
      return this.keyframes
    }
  }
  class ControlledTransition {
    transitionProperty = '--right-panel-w'
    playState: AnimationPlayState = 'running'
    startTime = 0
    currentTime = 0
    effect = new ControlledEffect([{ '--right-panel-w': '0px' }, { '--right-panel-w': '400px' }])
    ready = Promise.resolve()
    private complete!: () => void
    finished = new Promise<void>(resolve => {
      this.complete = resolve
    })

    finish() {
      this.playState = 'finished'
      this.complete()
    }
  }

  vi.stubGlobal('KeyframeEffect', ControlledEffect)
  vi.stubGlobal('CSSTransition', ControlledTransition)

  const shell = document.createElement('div')
  const track = document.createElement('div')
  track.dataset.testid = 'right-workspace-panel-motion'
  const placeholder = document.createElement('div')
  track.append(placeholder)
  shell.append(track)
  document.body.append(shell)
  let offset = 0
  let activeTransition: ControlledTransition | null = null
  shell.getAnimations = () => (activeTransition ? [activeTransition as unknown as Animation] : [])
  Object.defineProperty(shell, 'clientLeft', { configurable: true, value: 1 })
  vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(500, 40, 400, 400))
  vi.spyOn(track, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(501 + offset, 40, 399, 400)
  )
  vi.spyOn(placeholder, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(510 + offset, 80, 380, 300)
  )
  const port = createElectronEmbeddedBrowserViewPort()
  const metadata = {
    active: true,
    interactionBlocked: false,
    panelOpen: true,
    panelSlideOpen: true,
    label: 'panel-motion-contract',
  }
  let release = port.bind(placeholder, metadata)
  const native = document.querySelector<HTMLElement>(
    '[data-wework-browser-webview="panel-motion-contract"]'
  )!
  const nativeTrack = native.parentElement!
  const viewport = nativeTrack.parentElement!
  const cancelAnimation = vi.fn()
  viewport.animate = vi.fn(
    () =>
      ({
        playState: 'running',
        startTime: null,
        cancel: cancelAnimation,
      }) as unknown as Animation
  )

  // Steady-state open keeps the viewport unclipped and positions the webview container fixed.
  expect(viewport.style.overflow).toBe('visible')
  expect(viewport.style.left).toBe('0px')
  expect(viewport.style.width).toBe('100%')
  expect(native.style.position).toBe('fixed')
  expect(native.style.left).toBe('510px')
  expect(native.style.width).toBe('380px')

  offset = 200
  port.measure()
  expect(native.style.left).toBe('510px')
  expect(native.style.width).toBe('380px')

  // Prepare phase clips to the shell viewport before the slide starts.
  offset = 0
  release()
  release = port.bind(placeholder, { ...metadata, panelOpen: true, panelSlideOpen: false })
  expect(viewport.style.overflow).toBe('hidden')
  expect(viewport.style.left).toBe('500px')
  expect(viewport.style.width).toBe('400px')
  expect(native.style.position).toBe('absolute')
  expect(native.style.left).toBe('10px')
  expect(native.style.width).toBe('380px')

  // Active slide transition keeps clipping enabled until the transition finishes, then restores fixed layout.
  activeTransition = new ControlledTransition()
  release()
  release = port.bind(placeholder, { ...metadata, panelOpen: true, panelSlideOpen: true })
  expect(viewport.style.overflow).toBe('hidden')
  expect(native.style.position).toBe('absolute')
  expect(native.style.left).toBe('10px')

  activeTransition.finish()
  activeTransition = null
  await Promise.resolve()
  await Promise.resolve()
  expect(cancelAnimation).toHaveBeenCalledOnce()
  expect(viewport.style.overflow).toBe('visible')
  expect(viewport.style.left).toBe('0px')
  expect(viewport.style.width).toBe('100%')
  expect(native.style.position).toBe('fixed')
  expect(native.style.left).toBe('510px')

  // Closing clips the webview while visible and unclips once hidden.
  release()
  release = port.bind(placeholder, { ...metadata, panelOpen: false, panelSlideOpen: false })
  expect(viewport.style.overflow).toBe('hidden')
  expect(native.style.position).toBe('absolute')
  expect(native.style.left).toBe('10px')
  expect(native.style.opacity).toBe('1')
  expect(native.inert).toBe(false)
  expect(native.style.pointerEvents).toBe('none')
  expect(nativeTrack.inert).toBe(true)
  release()
  release = port.bind(placeholder, {
    ...metadata,
    panelOpen: false,
    panelSlideOpen: false,
    active: false,
  })
  expect(viewport.style.overflow).toBe('visible')
  expect(native.style.opacity).toBe('0')
  expect(native.inert).toBe(true)
  expect(native).toHaveAttribute('aria-hidden', 'true')
  expect(native.isConnected).toBe(true)
  release()
  await Promise.resolve()
  await Promise.resolve()
  expect(viewport.isConnected).toBe(false)
})

test('releases native slide gate and restores unclipped fixed layout when a transition stalls', async () => {
  vi.useFakeTimers()
  try {
    class StalledEffect {
      getTiming() {
        return { duration: 400, delay: 0, easing: 'ease' }
      }
      getKeyframes() {
        return [{ '--right-panel-w': '0px' }, { '--right-panel-w': '400px' }]
      }
    }
    class StalledTransition {
      transitionProperty = '--right-panel-w'
      playState: AnimationPlayState = 'running'
      startTime = 0
      currentTime = 0
      effect = new StalledEffect()
      ready = Promise.resolve()
      finished = new Promise<void>(() => {})
    }

    vi.stubGlobal('KeyframeEffect', StalledEffect)
    vi.stubGlobal('CSSTransition', StalledTransition)

    const shell = document.createElement('div')
    const track = document.createElement('div')
    track.dataset.testid = 'right-workspace-panel-motion'
    const placeholder = document.createElement('div')
    track.append(placeholder)
    shell.append(track)
    document.body.append(shell)
    let left = 510
    let activeTransition: StalledTransition | null = null
    shell.getAnimations = () => (activeTransition ? [activeTransition as unknown as Animation] : [])
    Object.defineProperty(shell, 'clientLeft', { configurable: true, value: 1 })
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(500, 40, 400, 400))
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue(new DOMRect(501, 40, 399, 400))
    vi.spyOn(placeholder, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(left, 80, 380, 300)
    )

    const port = createElectronEmbeddedBrowserViewPort()
    const metadata = {
      active: true,
      interactionBlocked: false,
      panelOpen: true,
      panelSlideOpen: false,
      label: 'stalled-slide-contract',
    }
    let release = port.bind(placeholder, metadata)
    const native = document.querySelector<HTMLElement>(
      '[data-wework-browser-webview="stalled-slide-contract"]'
    )!
    const viewport = native.parentElement!.parentElement!
    const cancelAnimation = vi.fn()
    viewport.animate = vi.fn(
      () =>
        ({
          playState: 'running',
          startTime: null,
          cancel: cancelAnimation,
        }) as unknown as Animation
    )

    activeTransition = new StalledTransition()
    release()
    release = port.bind(placeholder, { ...metadata, panelSlideOpen: true })
    expect(viewport.style.overflow).toBe('hidden')
    expect(native.style.position).toBe('absolute')

    left = 540
    port.measure()
    // Gated while the native slide animation is active.
    expect(native.style.left).toBe('10px')

    vi.advanceTimersByTime(900)
    expect(cancelAnimation).toHaveBeenCalledOnce()
    expect(viewport.style.overflow).toBe('visible')
    expect(native.style.position).toBe('fixed')
    expect(native.style.left).toBe('540px')

    release()
    await Promise.resolve()
    await Promise.resolve()
  } finally {
    vi.useRealTimers()
  }
})

test('lays out a concealed guest before revealing it in the same viewport', async () => {
  const placeholder = document.createElement('div')
  document.body.append(placeholder)
  vi.spyOn(placeholder, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 430, 320))
  const port = createElectronEmbeddedBrowserViewPort()
  const metadata = { active: true, interactionBlocked: false, label: 'loading-smart-app' }
  let release = port.bind(placeholder, { ...metadata, contentHidden: true })
  const native = document.querySelector<HTMLElement>(
    '[data-wework-browser-webview="loading-smart-app"]'
  )!

  expect(native.style.width).toBe('430px')
  expect(native.style.height).toBe('320px')
  expect(native.style.opacity).toBe('0')
  expect(native.style.pointerEvents).toBe('none')
  expect(native.inert).toBe(true)

  const guest = native.querySelector('webview')
  release()
  release = port.bind(placeholder, metadata)
  expect(native.querySelector('webview')).toBe(guest)
  expect(native.style.width).toBe('430px')
  expect(native.style.opacity).toBe('1')
  expect(native.inert).toBe(false)
  release()
  await Promise.resolve()
})
