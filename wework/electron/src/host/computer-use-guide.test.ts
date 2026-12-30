import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, clipboard, shell, type Rectangle } from 'electron'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { GuideFrame } from '../computer-use-guide-preload.cjs'
import { ComputerUseGuide } from './computer-use-guide.js'
import { macPermissionMode } from './computer-use-macos.js'
import { ComputerUseService } from './computer-use-service.js'
import { parseSettingsFrame, watchSettingsWindow } from './mac-settings-window.js'

const bundle = '/Applications/Example App.app'
const workArea = { x: -1440, y: 24, width: 1440, height: 876 }
const bounds = { x: -1250, y: 100, width: 800, height: 650 }
const icon = { toDataURL: () => 'data:image/png;base64,AA==' }
const openRecording = vi.fn<() => Promise<void>>()
let access: { accessibility: boolean; screenRecording: boolean }
const panels: TestPanel[] = []

class PanelIpc extends EventEmitter {
  readonly handlers = new Map<
    string,
    (event: { senderFrame: object }, ...args: unknown[]) => unknown
  >()
  handle(channel: string, handler: (event: { senderFrame: object }) => unknown) {
    this.handlers.set(channel, handler)
  }
}

class TestPanel extends EventEmitter {
  visible = false
  destroyed = false
  stopped = false
  frame?: GuideFrame
  position?: { x: number; y: number }
  update!: (bounds: Rectangle | null) => void
  ended!: (failed: boolean) => void
  webContents = Object.assign(new EventEmitter(), {
    mainFrame: {},
    ipc: new PanelIpc(),
    setWindowOpenHandler: vi.fn(),
    send: (_channel: string, frame: GuideFrame) => (this.frame = frame),
    startDrag: vi.fn(),
  })

  constructor(readonly size: { width: number; height: number }) {
    super()
    panels.push(this)
  }
  setVisibleOnAllWorkspaces = vi.fn()
  loadFile = vi.fn().mockResolvedValue(undefined)
  isDestroyed = () => this.destroyed
  isVisible = () => this.visible
  showInactive = () => (this.visible = true)
  hide = () => (this.visible = false)
  setPosition = (x: number, y: number) => (this.position = { x, y })
  setBounds = ({ x, y, width, height }: Rectangle) => {
    this.position = { x, y }
    Object.assign(this.size, { width, height })
  }
  destroy() {
    this.hide()
    this.destroyed = true
    this.emit('closed')
  }
}

vi.mock('electron', () => ({
  get BrowserWindow() {
    return TestPanel
  },
  app: {
    get isPackaged() {
      return false
    },
    getFileIcon: async () => icon,
  },
  screen: { getDisplayMatching: () => ({ workArea }) },
  clipboard: { writeText: vi.fn() },
  shell: { openExternal: async () => undefined, showItemInFolder: vi.fn() },
}))
vi.mock('./native-dialog-copy.js', () => ({ readNativeDialogCopy: async () => ({}) }))
vi.mock('@trycua/cua-driver', () => ({ currentMacOsPermissionStatus: () => access }))
vi.mock('@trycua/cua-driver/electron', () => ({
  requestMacOSPermissions: () => access,
  openMacOSScreenRecordingSettings: () => openRecording(),
}))
vi.mock('./mac-settings-window.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./mac-settings-window.js')>()),
  watchSettingsWindow: vi.fn(),
}))

let service: ComputerUseService
let home: string

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['performance'] })
  vi.mocked(shell.showItemInFolder).mockClear()
  vi.mocked(clipboard.writeText).mockReset()
  openRecording.mockReset().mockResolvedValue(undefined)
  access = { accessibility: false, screenRecording: false }
  vi.mocked(watchSettingsWindow).mockImplementation((update, ended) => {
    const owner = panels.at(-1)!
    owner.update = update
    owner.ended = ended
    return () => (owner.stopped = true)
  })
  home = await mkdtemp(join(tmpdir(), 'guide-'))
  const executable = process.execPath
  try {
    process.execPath = bundle + '/Contents/MacOS/Example App'
    const systemVersion = () => '27.3.1'
    const guide = new ComputerUseGuide(() => 'en', systemVersion)
    service = new ComputerUseService(
      home,
      'darwin',
      undefined,
      undefined,
      undefined,
      guide,
      systemVersion
    )
  } finally {
    process.execPath = executable
  }
  await service.setEnabled(true)
})

afterEach(async () => {
  vi.useRealTimers()
  await service.stop()
  panels.length = 0
  await rm(home, { recursive: true, force: true })
})

const main = { isFocused: () => true, isDestroyed: () => false }

test('only Back in the current visible guide returns focus to setup', async () => {
  const back = vi.fn()
  const guide = new ComputerUseGuide(
    () => 'en',
    () => '27.3',
    back
  )
  for (let cycle = 0; cycle < 2; cycle++) {
    await guide.open(bundle, 'screenRecording', false)
    const panel = panels.at(-1)!
    const { ipc, mainFrame } = panel.webContents
    const send = (senderFrame: object) => ipc.emit('computer-use-guide:back', { senderFrame })
    send(mainFrame)
    panel.update(bounds)
    send({})
    expect(panel.visible).toBe(true)
    panel.update(null)
    send(mainFrame)
    expect(back).toHaveBeenCalledTimes(cycle)
    panel.update(bounds)
    send(mainFrame)
    expect(panel.destroyed && panel.stopped).toBe(true)
    send(mainFrame)
    expect(back).toHaveBeenCalledTimes(cycle + 1)
  }
})

test('uses the macOS product version to select the correct privacy pane', () => {
  for (const version of ['12.7.6', '27..1', '27.3a', '27.2.1.0', '', '27.2\n']) {
    expect(macPermissionMode(version)).toBe('unsupported')
  }
  for (const version of ['13.0', '26.4.1']) {
    expect(macPermissionMode(version)).toBe('accessibility')
  }
  expect(macPermissionMode('27.0')).toBe('device-control')
  expect(macPermissionMode('27.2.9')).toBe('device-control')
  for (const version of ['27.3', '27.10.0', '28.0']) {
    expect(macPermissionMode(version)).toBe('app-protection')
  }
})

test('does not open Settings or create a panel on unsupported macOS versions', async () => {
  const guide = new ComputerUseGuide(
    () => 'en',
    () => '12.7.6'
  )
  await expect(guide.open(bundle, 'screenRecording', false)).rejects.toThrow(/macOS 13/)
  expect(openRecording).not.toHaveBeenCalled()
  expect(panels).toHaveLength(0)
})

test('a renamed development app shows its draggable bundle when only recording is missing', async () => {
  vi.stubEnv('WEWORK_APP_HOT_RELOAD', '1')
  const packaged = vi.spyOn(app, 'isPackaged', 'get').mockReturnValue(true)
  try {
    access.accessibility = true
    await service.requestPermissions(main)
    const [panel] = panels
    panel.update(bounds)
    expect(panel.visible).toBe(true)
    expect(panel.frame).toMatchObject({
      permission: 'screenRecording',
      app: 'Example App.app',
      icon: icon.toDataURL(),
    })
    const { ipc, mainFrame, startDrag } = panel.webContents
    ipc.emit('computer-use-guide:drag', { senderFrame: mainFrame })
    expect(startDrag).toHaveBeenCalledExactlyOnceWith({ file: bundle, icon })
  } finally {
    packaged.mockRestore()
    vi.unstubAllEnvs()
  }
})

test('only a visible, current guide can reveal its own app, even when access is already granted', async () => {
  access.accessibility = true
  for (let cycle = 0; cycle < 2; cycle++) {
    await service.openAccessibilitySettings()
    const panel = panels.at(-1)!
    const { ipc, mainFrame } = panel.webContents
    const reveal = (senderFrame: object) =>
      ipc.emit('computer-use-guide:reveal', { senderFrame }, '/Other/Example App.app')
    reveal(mainFrame)
    panel.update(bounds)
    expect(panel.frame?.granted).toBe(true)
    reveal({})
    expect(shell.showItemInFolder).toHaveBeenCalledTimes(cycle)
    reveal(mainFrame)
    expect(shell.showItemInFolder).toHaveBeenLastCalledWith(bundle)
    panel.update(null)
    reveal(mainFrame)
    panel.update(bounds)
    await service.openScreenRecordingSettings()
    reveal(mainFrame)
    expect(shell.showItemInFolder).toHaveBeenCalledTimes(cycle + 1)
  }
})

test('copying uses the running bundle and rejects hidden, replaced and foreign senders', async () => {
  for (let cycle = 0; cycle < 2; cycle++) {
    await service.openAccessibilitySettings()
    const panel = panels.at(-1)!
    const { ipc, mainFrame } = panel.webContents
    const copy = ipc.handlers.get('computer-use-guide:copy-path')!
    expect(copy({ senderFrame: mainFrame })).toBe(false)
    panel.update(bounds)
    expect(copy({ senderFrame: {} })).toBe(false)
    expect(clipboard.writeText).toHaveBeenCalledTimes(cycle)
    expect(copy({ senderFrame: mainFrame }, '/Other/App.app')).toBe(true)
    expect(clipboard.writeText).toHaveBeenLastCalledWith(bundle)
    panel.update(null)
    expect(copy({ senderFrame: mainFrame })).toBe(false)
    panel.update(bounds)
    await service.openScreenRecordingSettings()
    expect(copy({ senderFrame: mainFrame })).toBe(false)
    expect(clipboard.writeText).toHaveBeenCalledTimes(cycle + 1)
  }
})

test('copy failures do not dismiss the guide or report success', async () => {
  await service.openScreenRecordingSettings()
  const [panel] = panels
  panel.update(bounds)
  const { ipc, mainFrame } = panel.webContents
  const copy = ipc.handlers.get('computer-use-guide:copy-path')!
  vi.mocked(clipboard.writeText).mockImplementationOnce(() => {
    throw new Error('unavailable')
  })
  expect(copy({ senderFrame: mainFrame })).toBe(false)
  expect(panel.visible).toBe(true)
  expect(copy({ senderFrame: mainFrame })).toBe(true)
})

test('a request advances only on a live grant and closes after both grants', async () => {
  await service.requestPermissions(main)
  const [panel] = panels
  panel.update(bounds)
  expect(panel.frame).toMatchObject({
    mode: 'app-protection',
    permission: 'accessibility',
    granted: false,
  })
  expect(panel.visible).toBe(true)
  access.accessibility = true
  await vi.advanceTimersByTimeAsync(1000)
  panel.update(null)
  expect(panel.visible).toBe(false)
  expect(openRecording).not.toHaveBeenCalled()
  panel.update(bounds)
  await vi.advanceTimersByTimeAsync(1000)
  panel.update(bounds)
  expect(panel.frame).toMatchObject({ permission: 'screenRecording', granted: false })
  expect(panel.visible).toBe(true)
  access.screenRecording = true
  await vi.advanceTimersByTimeAsync(1000)
  panel.update(bounds)
  expect(panel.destroyed && panel.stopped).toBe(true)
})

test('replacing a recording request during import cannot reopen the stale pane', async () => {
  const recording = service.openScreenRecordingSettings()
  await service.openAccessibilitySettings()
  await recording
  expect(openRecording).not.toHaveBeenCalled()
  panels.at(-1)!.update(bounds)
  expect(panels.at(-1)?.frame?.permission).toBe('accessibility')
})

test('a replaced guide cannot drag, revive or close the new guide after a late pane failure', async () => {
  const pending = Promise.withResolvers<void>()
  openRecording.mockReturnValueOnce(pending.promise)
  access.accessibility = true
  const opening = service.openScreenRecordingSettings()
  await vi.waitFor(() => expect(openRecording).toHaveBeenCalledOnce())
  await service.openAccessibilitySettings()
  const [old, previous] = panels
  pending.reject(new Error('cancelled'))
  await opening
  expect(old.destroyed).toBe(true)
  previous.update(bounds)
  expect(previous.frame).toMatchObject({ permission: 'accessibility', granted: true })
  const { ipc, mainFrame, startDrag } = previous.webContents
  const drag = (senderFrame: object) =>
    ipc.emit('computer-use-guide:drag', { senderFrame }, '/Other/Example App.app')
  drag({})
  previous.update(null)
  drag(mainFrame)
  expect(startDrag).not.toHaveBeenCalled()
  previous.update(bounds)
  drag(mainFrame)
  expect(startDrag).toHaveBeenCalledExactlyOnceWith({ file: bundle, icon })
  await service.openScreenRecordingSettings()
  const panel = panels.at(-1)!
  panel.update(bounds)
  previous.update(bounds)
  previous.ended(true)
  drag(mainFrame)
  expect(startDrag).toHaveBeenCalledTimes(1)
  expect(previous.stopped && previous.destroyed).toBe(true)
  expect(panel.visible).toBe(true)
  expect(panel.frame).toMatchObject({ permission: 'screenRecording', granted: false })
  await service.setEnabled(false)
  panel.update(bounds)
  expect(panel.destroyed && panel.stopped).toBe(true)
  expect(panel.visible).toBe(false)
})

test('follows Settings on a left-hand monitor and removes the arrow if neither side fits', async () => {
  for (let cycle = 0; cycle < 2; cycle++) {
    await service.openAccessibilitySettings()
    const panel = panels.at(-1)!
    panel.update(parseSettingsFrame(JSON.stringify(bounds)))
    expect(panel.position!.x).toBeGreaterThanOrEqual(bounds.x + bounds.width)
    expect(panel.frame?.edge).toBe('left')
    const moved = { ...bounds, x: -850, y: -300 }
    panel.update(moved)
    expect(panel.position!.x + panel.size.width).toBeLessThanOrEqual(moved.x)
    expect(panel.position!.y).toBeGreaterThanOrEqual(workArea.y)
    expect(panel.frame?.edge).toBe('right')
    panel.update(workArea)
    expect(panel.frame?.edge).toBe('none')
    const { ipc, mainFrame } = panel.webContents
    ipc.emit('computer-use-guide:close', { senderFrame: {} })
    expect(panel.visible).toBe(true)
    ipc.emit('computer-use-guide:close', { senderFrame: mainFrame })
    expect(panel.destroyed && panel.stopped).toBe(true)
  }
})

test('collapses the arrow before covering Settings when one side still fits the sheet', async () => {
  await service.openScreenRecordingSettings()
  const [panel] = panels
  for (const space of [320, 302]) {
    const wide = { ...bounds, x: workArea.x, width: workArea.width - space }
    panel.update(wide)
    expect(panel.position!.x).toBeGreaterThanOrEqual(wide.x + wide.width)
    expect(panel.position!.x + panel.size.width).toBeLessThanOrEqual(workArea.x + workArea.width)
    expect(panel.frame?.edge).toBe('none')
    panel.update({ ...wide, x: wide.x + space })
    expect(panel.position!.x).toBeGreaterThanOrEqual(workArea.x)
    expect(panel.position!.x + panel.size.width).toBeLessThanOrEqual(wide.x + space)
    expect(panel.frame?.edge).toBe('none')
    panel.update(bounds)
    expect(panel.frame?.edge).toBe('left')
    expect(panel.position!.x).toBeGreaterThanOrEqual(bounds.x + bounds.width)
  }
})

test('only explicit absence hides Settings, malformed geometry fails closed', () => {
  expect(parseSettingsFrame('null')).toBeNull()
  for (const bad of [{ x: '0' }, { width: 0 }, { height: -1 }, { y: Number.MAX_VALUE }]) {
    expect(() => parseSettingsFrame(JSON.stringify({ ...bounds, ...bad }))).toThrow()
  }
  expect(() => parseSettingsFrame('{')).toThrow()
})
