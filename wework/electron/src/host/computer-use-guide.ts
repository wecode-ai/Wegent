import {
  app,
  BrowserWindow,
  clipboard,
  nativeImage,
  screen,
  shell,
  type Rectangle,
  type WebFrameMain,
} from 'electron'
import type { GuideFrame } from '../computer-use-guide-preload.cjs'
import { readFile } from 'node:fs/promises'
import { trayIconFilename } from './tray-icon.js'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isEffectivePackagedApplication } from './application-packaging-mode.js'
import { readNativeDialogCopy } from './native-dialog-copy.js'
import { watchSettingsWindow } from './mac-settings-window.js'
import { macPermissionMode } from './computer-use-macos.js'
import {
  openMacOsAccessibilitySettings,
  openMacOsScreenRecordingSettings,
} from './macos-permission-settings.js'

// Leave space for the directional hint outside the sheet.
const fullWidth = 344
const compactWidth = 296
const stepsHeight = 450
const grantedHeight = 252
const gap = 6
type Permission = GuideFrame['permission']
type Access = Record<Permission, boolean>
type Edge = GuideFrame['edge']

/** Never point at a guessed switch. Use the Settings sidebar in cramped layouts. */
function guidePosition(target: Rectangle, area: Rectangle, granted: boolean) {
  const height = Math.min(area.height, granted ? grantedHeight : stepsHeight)
  const right = target.x + target.width + gap
  const left = target.x - gap
  const availableRight = area.x + area.width - right
  const availableLeft = left - area.x
  const width = Math.max(availableRight, availableLeft) >= fullWidth ? fullWidth : compactWidth
  const maxX = area.x + area.width - width
  const maxY = area.y + area.height - height
  const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v))
  const onRight = availableRight >= width
  const edge: Edge = width === compactWidth ? 'none' : onRight ? 'left' : 'right'
  const x = onRight ? right : left - width
  const y = target.y + Math.round((target.height - height) / 2)
  return { x: clamp(x, area.x, maxX), y: clamp(y, area.y, maxY), width, height, edge }
}

function openPane(permission: Permission, current: () => boolean) {
  return permission === 'accessibility'
    ? openMacOsAccessibilitySettings()
    : openMacOsScreenRecordingSettings(current)
}

async function applicationIcon(path: string) {
  if (!isEffectivePackagedApplication(app.isPackaged, process.env))
    return app.getFileIcon(path, { size: 'normal' })
  const bytes = await readFile(join(process.resourcesPath, 'icons', trayIconFilename()))
  const icon = nativeImage.createFromBuffer(bytes)
  if (icon.isEmpty()) throw new Error('Invalid application icon')
  return icon.resize({ width: 32, height: 32 })
}

function createPanel() {
  const panel = new BrowserWindow({
    width: fullWidth,
    height: stepsHeight,
    type: 'panel',
    show: false,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    focusable: false,
    acceptFirstMouse: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    fullscreenable: false,
    minimizable: false,
    webPreferences: {
      preload: fileURLToPath(new URL('../computer-use-guide-preload.cjs', import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      partition: 'computer-use-guide',
    },
  })
  panel.excludedFromShownWindowsMenu = true
  panel.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  })
  panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  panel.webContents.on('will-frame-navigate', event => event.preventDefault())
  return panel
}

/** The host owns the exact running bundle, including when several copies share a name. */
export class ComputerUseGuide {
  private panel?: BrowserWindow
  private stopWatching?: () => void

  constructor(
    private readonly language: () => string,
    private readonly systemVersion: () => string = () => process.getSystemVersion(),
    private readonly returnToSetup?: () => void
  ) {}

  verificationWindow(): BrowserWindow | null {
    return process.env.VITE_WEWORK_E2E === 'true' && process.env.WEWORK_E2E_CONTROL_URL?.trim()
      ? (this.panel ?? null)
      : null
  }

  close() {
    const panel = this.panel
    this.panel = undefined
    this.stopWatching?.()
    this.stopWatching = undefined
    if (panel && !panel.isDestroyed()) panel.destroy()
  }

  async open(path: string, permission: Permission, advance: boolean) {
    this.close()
    const mode = macPermissionMode(this.systemVersion())
    if (mode === 'unsupported') throw new Error('Computer use requires macOS 13 or later')
    const panel = createPanel()
    this.panel = panel
    const current = () => this.panel === panel
    const end = (error: boolean) => {
      if (!current()) return
      if (error) console.warn('[computer-use] System Settings guide unavailable')
      this.close()
    }
    const contents = panel.webContents
    panel.once('closed', () => end(false))
    panel.once('unresponsive', () => end(true))
    contents.once('render-process-gone', () => end(true))
    contents.once('preload-error', () => end(true))
    try {
      const [copy, icon, { currentMacOsPermissionStatus: read }] = await Promise.all([
        readNativeDialogCopy(this.language()),
        applicationIcon(path),
        import('@trycua/cua-driver'),
        panel.loadFile(fileURLToPath(new URL('../computer-use-guide.html', import.meta.url))),
        openPane(permission, current),
      ])
      if (!current()) return
      const canAct = (frame: WebFrameMain | null) =>
        current() && panel.isVisible() && frame === contents.mainFrame
      const onAction = (channel: string, perform: () => void) => {
        contents.ipc.on(channel, event => {
          if (!canAct(event.senderFrame)) return
          try {
            perform()
          } catch {
            end(true)
          }
        })
      }
      onAction('computer-use-guide:close', () => end(false))
      onAction('computer-use-guide:back', () => {
        end(false)
        this.returnToSetup?.()
      })
      onAction('computer-use-guide:reveal', () => shell.showItemInFolder(path))
      onAction('computer-use-guide:drag', () => contents.startDrag({ file: path, icon }))
      // The renderer can request a copy, never choose or read the path.
      contents.ipc.handle('computer-use-guide:copy-path', event => {
        if (!canAct(event.senderFrame)) return false
        try {
          clipboard.writeText(path)
          return true
        } catch {
          console.warn('[computer-use] Could not copy the running app path')
          return false
        }
      })
      const labels = Object.fromEntries(
        Object.entries(copy).filter(([key]) => key.startsWith('computer_use_panel_guide_'))
      )
      const content = { copy: labels, app: basename(path), icon: icon.toDataURL(), mode }
      this.follow(panel, content, permission, advance, read, end)
    } catch (error) {
      if (!current()) return
      end(true)
      throw error
    }
  }

  private follow(
    panel: BrowserWindow,
    content: Pick<GuideFrame, 'app' | 'icon' | 'copy' | 'mode'>,
    permission: Permission,
    advance: boolean,
    read: () => Access,
    end: (failed: boolean) => void
  ) {
    const current = () => this.panel === panel
    const contents = panel.webContents
    let granted: boolean | undefined = advance ? false : undefined
    let previous: ReturnType<typeof guidePosition> | undefined
    let lastCheck = -Infinity
    let pending = false
    const update = (access: Access) => {
      granted ??= access[permission]
      if (!access[permission]) {
        if (granted) previous = undefined
        granted = false
        return
      }
      if (granted) return
      if (!advance || (access.accessibility && access.screenRecording)) return end(false)
      permission = access.accessibility ? 'screenRecording' : 'accessibility'
      previous = undefined
      panel.hide()
      pending = true
      void openPane(permission, current).then(
        () => {
          pending = false
        },
        () => end(true)
      )
    }
    this.stopWatching = watchSettingsWindow(bounds => {
      if (!current() || pending) return
      if (!bounds) {
        if (panel.isVisible()) panel.hide()
        return
      }
      if (performance.now() - lastCheck >= 700) {
        lastCheck = performance.now()
        update(read())
        if (!current() || pending) return
      }
      const { workArea } = screen.getDisplayMatching(bounds)
      const pos = guidePosition(bounds, workArea, granted === true)
      if (
        (!previous || previous.x !== pos.x || previous.y !== pos.y) &&
        process.env.VITE_WEWORK_E2E === 'true'
      )
        console.info('[computer-use] guide geometry', JSON.stringify({ bounds, workArea, pos }))
      if (previous?.edge !== pos.edge) {
        contents.send('computer-use-guide:frame', {
          ...content,
          permission,
          granted: granted === true,
          edge: pos.edge,
        } satisfies GuideFrame)
      }
      if (previous?.width !== pos.width || previous.height !== pos.height) {
        panel.setBounds({ x: pos.x, y: pos.y, width: pos.width, height: pos.height })
      } else if (previous.x !== pos.x || previous.y !== pos.y) {
        panel.setPosition(pos.x, pos.y)
      }
      previous = pos
      if (!panel.isVisible()) panel.showInactive()
    }, end)
  }
}
