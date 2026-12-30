import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import { HostCapabilityError } from './capability-router.js'

const execFileAsync = promisify(execFile)

interface MacFileOpeners {
  default_path: string | null
  applications: { path: string; name: string; iconDataUrl: string | null }[]
}

interface FileOpenerReads {
  names: MacFileOpeners
  icons: MacFileOpeners
  'default-icon': string | null
}

const pendingReads: {
  [Mode in keyof FileOpenerReads]: Map<string, Promise<FileOpenerReads[Mode]>>
} = {
  names: new Map(),
  icons: new Map(),
  'default-icon': new Map(),
}

// Ask Launch Services for all bundle IDs in one process, independent of Spotlight indexing.
const applicationPathsScript = `
function run(bundleIds) {
  const workspace = $.NSWorkspace.sharedWorkspace
  const paths = {}
  for (const id of bundleIds) {
    const url = workspace.URLForApplicationWithBundleIdentifier(id)
    if (!url.isNil()) paths[id] = ObjC.unwrap(url.path)
  }
  return JSON.stringify(paths)
}
`

const fileOpenersScript = `
function applicationIcon(url) {
  // Keep the Launch Services URL. Looking up a path again can block on file type detection.
  const value = Ref()
  if (!url.getResourceValueForKeyError(value, $.NSURLEffectiveIconKey, null)) return null
  const icon = value[0]
  if (!icon || icon.isNil()) return null
  const rect = $.NSMakeRect(0, 0, 16, 16)
  const canvas = $.NSImage.alloc.initWithSize(rect.size)
  canvas.lockFocus
  try {
    icon.drawInRectFromRectOperationFraction(rect, $.NSZeroRect, $.NSCompositingOperationSourceOver, 1)
    const bitmap = $.NSBitmapImageRep.alloc.initWithFocusedViewRect(rect)
    if (bitmap.isNil()) return null
    const png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}))
    return png.isNil() ? null : 'data:image/png;base64,' + ObjC.unwrap(png.base64EncodedStringWithOptions(0))
  } finally {
    canvas.unlockFocus
  }
}

function run([path, mode, applicationPath]) {
  const workspace = $.NSWorkspace.sharedWorkspace
  const url = $.NSURL.fileURLWithPath(path)
  if (mode === 'default-icon') {
    const defaultURL = workspace.URLForApplicationToOpenURL(url)
    return JSON.stringify(defaultURL.isNil() ? null : applicationIcon(defaultURL))
  }
  const applications = ObjC.unwrap(workspace.URLsForApplicationsToOpenURL(url))
  if (mode === 'match') {
    return JSON.stringify(applications.some(app => ObjC.unwrap(app.path) === applicationPath))
  }

  const defaultURL = workspace.URLForApplicationToOpenURL(url)
  const entries = new Map()
  for (const application of applications) {
    const appPath = ObjC.unwrap(application.path)
    if (entries.has(appPath)) continue
    const name = ObjC.unwrap($.NSFileManager.defaultManager.displayNameAtPath(appPath))
    entries.set(appPath, {
      path: appPath,
      name: name.replace(/\\.app$/i, ''),
      iconDataUrl: mode === 'icons' ? applicationIcon(application) : null,
    })
  }
  return JSON.stringify({
    default_path: defaultURL.isNil() ? null : ObjC.unwrap(defaultURL.path),
    applications: Array.from(entries.values()),
  })
}
`

export function listMacFileOpeners(path: string, includeIcons = false): Promise<MacFileOpeners> {
  return readFileOpeners(path, includeIcons ? 'icons' : 'names')
}

export function getDefaultMacFileOpenerIcon(path: string): Promise<string | null> {
  return readFileOpeners(path, 'default-icon')
}

function readFileOpeners<Mode extends keyof FileOpenerReads>(
  path: string,
  mode: Mode
): Promise<FileOpenerReads[Mode]> {
  const pending = pendingReads[mode]
  const existing = pending.get(path)
  if (existing) return existing

  const request = queryMacFileOpeners<FileOpenerReads[Mode]>(path, mode).finally(() =>
    pending.delete(path)
  )
  pending.set(path, request)
  return request
}

async function queryMacFileOpeners<T>(
  path: string,
  mode: keyof FileOpenerReads | 'match',
  ...selection: string[]
): Promise<T> {
  if (process.platform !== 'darwin') throw new Error('macOS file openers are unavailable')
  if (!isAbsolute(path) || !(await stat(path)).isFile()) {
    throw new Error('The target must be an absolute path to a local file')
  }
  return queryMacWorkspace<T>(fileOpenersScript, path, mode, ...selection)
}

export function macApplicationPaths(bundleIds: string[]): Promise<Record<string, string>> {
  return queryMacWorkspace(applicationPathsScript, ...bundleIds)
}

async function queryMacWorkspace<T>(script: string, ...args: string[]): Promise<T> {
  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', `ObjC.import('AppKit')\n${script}`, ...args],
      { timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }
    )
    return JSON.parse(stdout) as T
  } catch (error) {
    if (error instanceof Error && 'killed' in error && error.killed) {
      throw new HostCapabilityError('host_timeout', 'macOS application lookup timed out')
    }
    throw error
  }
}

export async function openMacFileWithApplication(
  path: string,
  applicationPath: string
): Promise<void> {
  if (!(await queryMacFileOpeners<boolean>(path, 'match', applicationPath))) {
    throw new Error('The selected application is no longer registered to open this file')
  }
  await execFileAsync('/usr/bin/open', ['-a', applicationPath, path], { timeout: 5_000 })
}
