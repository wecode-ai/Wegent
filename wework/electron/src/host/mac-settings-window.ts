import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Rectangle } from 'electron'

// Accessibility cannot be a prerequisite for its own setup. Use public window
// geometry only. Never request pixels, titles, AX contents or Apple events.
// Look up the Settings window once, then query that single CGWindowID.
const observeSettings = `
ObjC.import('AppKit')
ObjC.import('CoreGraphics')
function run() {
  const workspace = $.NSWorkspace.sharedWorkspace
  const output = $.NSFileHandle.fileHandleWithStandardOutput
  const deadline = Date.now() + 300000
  let id = 0, pid = 0, last = '', hiddenSince = Date.now(), sent = 0
  let discoveries = 0, nextDiscovery = 0
  function frame() {
    const front = workspace.frontmostApplication
    if (front.isNil() || ObjC.unwrap(front.bundleIdentifier) !== 'com.apple.systempreferences') return null
    if (ObjC.unwrap(front.bundleURL.path) !== '/System/Applications/System Settings.app') return null
    if (pid && pid !== front.processIdentifier) return null
    pid = front.processIdentifier
    // A cold launch or minimized Settings window may not have a frame yet.
    // Bound discovery independently from the steady-state single-window query.
    if (!id) {
      if (Date.now() < nextDiscovery || discoveries >= 7) return null
      nextDiscovery = Date.now() + 300 * Math.pow(2, discoveries++)
    }
    // Combining IncludingWindow with OnScreenOnly would enumerate all windows.
    const flags = id ? $.kCGWindowListOptionIncludingWindow :
      $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements
    const windows = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(flags, id))
    const count = windows.count
    for (let i = 0; i < count; i++) {
      const item = windows.objectAtIndex(i)
      if (ObjC.unwrap(item.objectForKey('kCGWindowOwnerPID')) !== pid) continue
      if (ObjC.unwrap(item.objectForKey('kCGWindowLayer')) !== 0) continue
      const number = ObjC.unwrap(item.objectForKey('kCGWindowNumber'))
      if (!number || (id && number !== id) || !ObjC.unwrap(item.objectForKey('kCGWindowIsOnscreen'))) continue
      const rect = ObjC.deepUnwrap(item.objectForKey('kCGWindowBounds'))
      if (rect.Width < 480 || rect.Height < 300) continue
      id = number
      return { x:rect.X, y:rect.Y, width:rect.Width, height:rect.Height }
    }
    return null
  }
  while (Date.now() < deadline) {
    const bounds = frame()
    const line = JSON.stringify(bounds)
    const now = Date.now()
    if (line !== last || (bounds && now - sent >= 900)) {
      output.writeData($(line + '\\n').dataUsingEncoding($.NSUTF8StringEncoding))
      last = line
      sent = now
    }
    if (bounds) hiddenSince = now
    else if (now - hiddenSince > (id ? 15000 : 30000)) break
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(bounds ? 0.1 : 0.3))
  }
}
`

export function parseSettingsFrame(line: string): Rectangle | null {
  const value: unknown = JSON.parse(line)
  if (value === null) return null
  if (typeof value !== 'object') throw new Error('Invalid Settings window')
  const { x, y, width, height } = value as Rectangle
  if (![x, y, width, height].every(Number.isSafeInteger) || width <= 0 || height <= 0)
    throw new Error('Invalid Settings bounds')
  return { x, y, width, height }
}

/** One short-lived reader per user gesture. Only geometry deltas and a permission heartbeat. */
export function watchSettingsWindow(
  update: (frame: Rectangle | null) => void,
  ended: (failed: boolean) => void
): () => void {
  const reader = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', observeSettings], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 305_000,
  })
  let stopped = false
  const lines = createInterface({ input: reader.stdout })
  const stop = () => {
    if (stopped) return
    stopped = true
    lines.close()
    if (reader.exitCode === null) reader.kill()
  }
  const finish = (failed: boolean) => {
    if (stopped) return
    stop()
    ended(failed)
  }
  reader.stderr.on('data', data => {
    if (process.env.VITE_WEWORK_E2E === 'true')
      console.warn('[computer-use] observer error', String(data).slice(0, 220))
  })
  lines.once('error', () => finish(true))
  reader.once('error', () => finish(true))
  reader.once('close', code => finish(code !== 0))
  lines.on('line', line => {
    if (stopped) return
    try {
      update(parseSettingsFrame(line))
    } catch (error) {
      if (process.env.VITE_WEWORK_E2E === 'true') console.warn('[computer-use] frame error', error)
      finish(true)
    }
  })
  return stop
}
