import { BrowserWindow, screen } from 'electron'
import { fileURLToPath } from 'node:url'
import { hostWindowTarget } from './computer-use-delivery.js'
import { readNativeDialogCopy } from './native-dialog-copy.js'

const WIDTH = 336
const HEADER_HEIGHT = 52
const HEIGHT = HEADER_HEIGHT + 180 + 8
const MARGIN = 20

interface PanelState {
  tool: string
  app?: string
  image?: string
  waiting: boolean
  collapsed: boolean
  onToggle: () => void
  onTakeOver: () => void
  onUnavailable: () => void
}

export interface PanelFrame {
  version: number
  app: string
  status: string
  image?: string
  collapsed: boolean
}

function createWindow(): BrowserWindow {
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  return new BrowserWindow({
    x: workArea.x + Math.max(0, workArea.width - WIDTH - MARGIN),
    y: workArea.y + MARGIN,
    width: WIDTH,
    height: HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    acceptFirstMouse: true,
    type: process.platform === 'darwin' ? 'panel' : undefined,
    webPreferences: {
      preload: fileURLToPath(new URL('../computer-use-panel-preload.cjs', import.meta.url)),
      partition: 'computer-use-panel',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
    },
  })
}

/** A local, non-activating panel. No desktop host API or shared renderer event stream. */
export class ComputerUsePanel {
  private window?: BrowserWindow
  private state?: PanelState
  private copy?: Record<string, string>
  private version = 0
  private scheduled?: NodeJS.Immediate
  private sending = false
  private pending = false
  private collapsed = false
  private shown = false

  constructor(private readonly language: () => string) {}

  isOwnWindow(id: number): boolean {
    const panel = this.window
    if (!panel || panel.isDestroyed()) return false
    const target = hostWindowTarget(panel.getMediaSourceId())
    return !target || target.window_id === id
  }

  verificationWindow(): BrowserWindow | null {
    return process.env.VITE_WEWORK_E2E === 'true' && process.env.WEWORK_E2E_CONTROL_URL?.trim()
      ? (this.window ?? null)
      : null
  }

  show(state: PanelState): void {
    // A new screenshot is not a new action. Keep controls usable while frames arrive.
    if (this.state?.onTakeOver !== state.onTakeOver || this.state.collapsed !== state.collapsed) {
      this.version++
    }
    this.state = state
    this.pending = true
    // Batch begin/target updates and keep window creation off the driver IPC handler.
    this.scheduled ??= setImmediate(() => this.present())
  }

  private present(): void {
    this.scheduled = undefined
    try {
      if (this.window) {
        this.render(this.window)
        return
      }
      const panel = createWindow()
      this.window = panel
      void this.open(panel).catch(() => this.fail(panel, 'load'))
    } catch {
      this.fail(this.window, 'display')
    }
  }

  close(): void {
    clearImmediate(this.scheduled)
    this.scheduled = undefined
    const panel = this.window
    this.window = undefined
    this.state = undefined
    this.copy = undefined
    this.pending = false
    this.sending = false
    this.shown = false
    this.collapsed = false
    if (panel && !panel.isDestroyed()) panel.destroy()
  }

  private fail(panel: BrowserWindow | undefined, stage: string): void {
    if (this.window !== panel) return
    console.warn('[computer-use] Preview unavailable', { stage })
    const notify = this.state?.onUnavailable
    this.close()
    notify?.()
  }

  private async open(panel: BrowserWindow): Promise<void> {
    const contents = panel.webContents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-frame-navigate', event => event.preventDefault())
    contents.once('render-process-gone', () => this.fail(panel, 'renderer'))
    contents.once('preload-error', () => this.fail(panel, 'preload'))
    panel.once('unresponsive', () => this.fail(panel, 'unresponsive'))
    panel.on('close', event => {
      if (this.window !== panel) return
      event.preventDefault()
      if (!this.state?.collapsed) this.state?.onToggle()
    })
    panel.once('closed', () => this.fail(panel, 'closed'))
    if (process.platform !== 'darwin') panel.setMenu(null)
    if (process.platform === 'darwin' || process.platform === 'win32')
      panel.setContentProtection(true)
    if (process.platform === 'darwin') {
      panel.excludedFromShownWindowsMenu = true
      panel.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      })
    }
    this.bindControls(panel)
    const language = this.language()
    const [copy] = await Promise.all([
      readNativeDialogCopy(language),
      panel.loadFile(fileURLToPath(new URL('../computer-use-panel.html', import.meta.url))),
    ])
    if (this.window !== panel || panel.isDestroyed()) return
    this.copy = copy
    contents.send('computer-use:labels', {
      language,
      title: copy.computer_use_panel_title,
      alt: copy.computer_use_panel_image,
      unavailable: copy.computer_use_panel_no_image,
      collapse: copy.computer_use_panel_collapse,
      expand: copy.computer_use_panel_expand,
      takeOver: copy.computer_use_panel_take_over,
      hint: copy.computer_use_panel_take_over_hint,
    })
    this.render(panel)
  }

  private bindControls(panel: BrowserWindow): void {
    const contents = panel.webContents
    contents.ipc.on('computer-use:control', (event, version, action) => {
      if (this.window !== panel || event.senderFrame !== contents.mainFrame) return
      // Takeover stops the live panel even when a new action started during the click.
      if (action === 'toggle' && version === this.version) this.state?.onToggle()
      if (action === 'take-over') this.state?.onTakeOver()
    })
    contents.ipc.on('computer-use:rendered', (event, version) => {
      if (this.window !== panel || event.senderFrame !== contents.mainFrame) return
      this.sending = false
      try {
        if (!this.shown && version === this.version) {
          panel.showInactive()
          this.shown = true
        }
        this.render(panel)
      } catch {
        this.fail(panel, 'refresh')
      }
    })
  }

  /** Limit IPC to one in-flight frame and coalesce incoming updates to the latest. */
  private render(panel: BrowserWindow): void {
    const { state, copy } = this
    if (!state || !copy || !this.pending || this.sending) return
    if (this.collapsed !== state.collapsed) {
      const bounds = panel.getBounds()
      const { workArea } = screen.getDisplayMatching(bounds)
      const height = state.collapsed ? HEADER_HEIGHT : HEIGHT
      const y = Math.max(workArea.y, Math.min(bounds.y, workArea.y + workArea.height - height))
      panel.setBounds({ ...bounds, y, height })
      this.collapsed = state.collapsed
    }
    this.pending = false
    this.sending = true
    panel.webContents.send('computer-use:frame', {
      version: this.version,
      app: state.app || copy.computer_use_panel_title,
      status: state.waiting
        ? copy.computer_use_panel_waiting
        : copy.computer_use_panel_running.replace('{{action}}', () => state.tool),
      collapsed: state.collapsed,
      image: state.collapsed ? undefined : state.image,
    } satisfies PanelFrame)
  }
}
