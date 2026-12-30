import type { ToolResult } from '@trycua/cua-driver'
import type { BrowserWindow } from 'electron'
import { withTimeout } from './browser-operation-timeout.js'
import type { ComputerUsePanel } from './computer-use-panel.js'
import { hostWindowTarget, objectArgs, type DesktopWindow } from './computer-use-delivery.js'

const CAPTURE_TIMEOUT_MS = 1000
const PERIOD_MS = 500
const IDLE_MS = 5_000
const MAX_FRAME_BYTES = 3 * 1024 * 1024
const MAX_DIMENSION = 512
const JPEG_QUALITY = 72
export interface PreviewFrame {
  app?: string
  image: string
}

export function captureArguments(target: DesktopWindow, supportsCaptureTimeout: boolean): string {
  return JSON.stringify({
    pid: target.pid,
    window_id: target.window_id,
    session: 'wework-preview',
    display_only: true,
    include_screenshot: true,
    include_accessibility_tree: false,
    capture_timeout_ms: supportsCaptureTimeout ? CAPTURE_TIMEOUT_MS : undefined,
    max_image_dimension: MAX_DIMENSION,
    screenshot_format: 'jpeg',
    screenshot_quality: JPEG_QUALITY,
  })
}

/** Mirror Cua Live's window-only checks before letting an image leave the helper. */
export function previewFrame(target: DesktopWindow, result: ToolResult): PreviewFrame | undefined {
  if (result.isError || !result.structuredJson || result.images.length !== 1) return
  const state: unknown = JSON.parse(result.structuredJson)
  if (
    !objectArgs(state) ||
    state.display_only !== true ||
    state.pid !== target.pid ||
    state.window_id !== target.window_id ||
    state.screenshot_frame_valid !== true ||
    (state.screenshot_composited !== undefined && state.screenshot_composited !== false) ||
    state.window_enabled === false ||
    (state.dialogs !== undefined &&
      (!Array.isArray(state.dialogs) ||
        state.dialogs.some(d => !objectArgs(d) || d.modal === true)))
  )
    return
  const { mimeType, dataBase64 } = result.images[0]
  if (
    !['image/jpeg', 'image/png', 'image/webp'].includes(mimeType) ||
    !dataBase64 ||
    dataBase64.length > MAX_FRAME_BYTES
  )
    return
  return {
    app: typeof state.app_name === 'string' ? state.app_name : undefined,
    image: `data:${mimeType};base64,${dataBase64}`,
  }
}

type Capture = (target: DesktopWindow) => Promise<PreviewFrame | undefined>
type WorkbenchWindow = Pick<
  BrowserWindow,
  'isDestroyed' | 'isVisible' | 'isEnabled' | 'getMediaSourceId' | 'capturePage'
>
interface PreviewAction {
  tool: string
  capture: Capture
  onTakeOver: () => void
  target?: DesktopWindow
  frame?: PreviewFrame
  firstFramePending: boolean
  waiting: boolean
}

/** Keep the panel between adjacent actions, but never poll while idle or collapsed. */
export class ComputerUsePreview {
  private current?: PreviewAction
  private collapsed = false
  private timer?: ReturnType<typeof setTimeout>
  private idleTimer?: ReturnType<typeof setTimeout>
  private capturing = false
  private readonly pendingPages = new WeakSet<WorkbenchWindow>()
  private nextCaptureAt = 0
  private unavailable = false

  constructor(
    private readonly panel: Pick<ComputerUsePanel, 'show' | 'close' | 'isOwnWindow'>,
    private readonly linuxWorkbench?: () => WorkbenchWindow | null
  ) {}

  begin(tool: string, capture: Capture, takeOver: () => void) {
    clearTimeout(this.timer)
    clearTimeout(this.idleTimer)
    const action: PreviewAction = {
      tool,
      capture,
      firstFramePending: false,
      waiting: false,
      onTakeOver: () => {
        if (this.current === action) takeOver()
      },
    }
    this.current = action
    this.render(action)
    return {
      target: (target?: DesktopWindow) => {
        if (this.current !== action || action.waiting) return
        if (
          action.target &&
          target &&
          action.target.pid === target.pid &&
          action.target.window_id === target.window_id
        ) {
          // A failed capture stops polling. The next real step can try again.
          if (!action.frame && !action.firstFramePending && !this.capturing && !this.collapsed) {
            action.firstFramePending = true
            this.sample(action)
          }
          return
        }
        clearTimeout(this.timer)
        action.target = target
        action.firstFramePending = Boolean(target) && !this.collapsed && !this.unavailable
        action.frame = undefined
        this.render(action)
        this.sample(action)
      },
      finish: () => {
        if (this.current !== action) return
        // A short action can finish before its first frame clears the shared rate limit.
        if (!action.firstFramePending) clearTimeout(this.timer)
        action.waiting = true
        this.render(action)
        this.idleTimer = setTimeout(() => this.close(), IDLE_MS)
      },
    }
  }

  close() {
    clearTimeout(this.timer)
    clearTimeout(this.idleTimer)
    this.current = undefined
    this.collapsed = false
    this.unavailable = false
    this.panel.close()
  }

  private render(action: PreviewAction) {
    if (this.unavailable) return
    this.panel.show({
      tool: action.tool,
      ...action.frame,
      waiting: action.waiting,
      collapsed: this.collapsed,
      onTakeOver: action.onTakeOver,
      onUnavailable: () => {
        if (this.current !== action) return
        this.unavailable = true
        action.frame = undefined
        clearTimeout(this.timer)
      },
      onToggle: () => {
        if (this.current !== action) return
        this.collapsed = !this.collapsed
        clearTimeout(this.timer)
        clearTimeout(this.idleTimer)
        action.firstFramePending = !this.collapsed && !action.waiting && Boolean(action.target)
        action.frame = undefined
        // Invalidate even a capture of the same window across collapse/expand.
        if (action.target) action.target = { ...action.target }
        this.render(action)
        if (action.waiting) this.idleTimer = setTimeout(() => this.close(), IDLE_MS)
        else this.sample(action)
      },
    })
  }

  private sample(action: PreviewAction) {
    const target = action.target
    if (!target || this.collapsed || this.capturing || this.unavailable) return
    if (action.waiting && !action.firstFramePending) return
    // Keep one budget for the entire helper, including scripts that rapidly switch windows.
    const delay = Math.ceil(this.nextCaptureAt - performance.now())
    if (delay > 0) {
      this.timer = setTimeout(() => this.sample(action), delay)
      return
    }
    this.capturing = true
    action.firstFramePending = false
    void this.capture(action, target)
      .catch(() => {
        // Do not log native errors that could contain window titles or contents.
        console.warn('[computer-use] Window preview unavailable')
        return undefined
      })
      .then(frame => {
        this.capturing = false
        this.nextCaptureAt = performance.now() + PERIOD_MS
        const current = this.current
        if (!current || this.collapsed || this.unavailable) return
        if (current !== action || action.target !== target) {
          this.sample(current)
          return
        }
        action.frame = frame
        this.render(action)
        if (frame && !action.waiting) this.sample(action)
      })
  }

  // Electron cannot cancel capturePage. Keep the original slot until it settles, even
  // if the preview deadline has already released other windows to capture.
  private async capturePage(main: WorkbenchWindow) {
    this.pendingPages.add(main)
    try {
      return await main.capturePage()
    } finally {
      this.pendingPages.delete(main)
    }
  }

  private async capture(action: PreviewAction, target: DesktopWindow) {
    if (target.pid !== process.pid) return action.capture(target)
    if (this.panel.isOwnWindow(target.window_id)) return
    // X11 Cua composites our floating panel as a same-process popup. For the workbench
    // itself only, read its own surface so the panel never appears inside its preview.
    const main = this.linuxWorkbench?.()
    if (
      main &&
      !main.isDestroyed() &&
      hostWindowTarget(main.getMediaSourceId())?.window_id === target.window_id
    ) {
      if (!main.isVisible() || !main.isEnabled() || this.pendingPages.has(main)) return
      const frame = await withTimeout(
        this.capturePage(main),
        CAPTURE_TIMEOUT_MS,
        'Workbench preview timed out'
      )
      if (
        this.current !== action ||
        action.target !== target ||
        this.unavailable ||
        this.linuxWorkbench?.() !== main ||
        main.isDestroyed() ||
        !main.isVisible() ||
        !main.isEnabled() ||
        hostWindowTarget(main.getMediaSourceId())?.window_id !== target.window_id ||
        frame.isEmpty()
      )
        return
      const { width, height } = frame.getSize()
      const scaled =
        Math.max(width, height) <= MAX_DIMENSION
          ? frame
          : frame.resize(width >= height ? { width: MAX_DIMENSION } : { height: MAX_DIMENSION })
      const bytes = scaled.toJPEG(JPEG_QUALITY)
      if (!bytes.length || bytes.length > (MAX_FRAME_BYTES * 3) / 4) return
      return { image: 'data:image/jpeg;base64,' + bytes.toString('base64') }
    }
    return action.capture(target)
  }
}
