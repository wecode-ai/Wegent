import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { isAbsolute, win32 } from 'node:path'
import { promisify } from 'node:util'
import { macosApplication } from '../runtime/macos-installation-paths.js'
import { identifyExecutable, type AppGrant } from './computer-use-app-access.js'
import { objectArgs } from './computer-use-delivery.js'

type Args = Record<string, unknown>
export interface AppLaunch {
  app: AppGrant
  args: Args
  verify: () => Promise<void>
}

// Resolve via Launch Services without starting the application. Never interpolate
// a caller's selector into the program or mistake a bundle identifier for trust.
const macLookup = `
ObjC.import('AppKit')
function run(args) {
  const ws = $.NSWorkspace.sharedWorkspace
  const [kind, value] = args
  const path = kind === 'bundle_id' ? ws.URLForApplicationWithBundleIdentifier(value).path
    : kind === 'path' ? $(value) : ws.fullPathForApplication(value)
  const bundle = $.NSBundle.bundleWithPath(path)
  return JSON.stringify({
    path: ObjC.unwrap(bundle.bundlePath),
    executable: ObjC.unwrap(bundle.executablePath),
    id: ObjC.unwrap(bundle.bundleIdentifier)
  })
}
`

const unsafe = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u
const launchKeys = new Set(['bundle_id', 'name', 'urls', 'session'])
function ordinaryUrls(urls: unknown) {
  if (urls === undefined) return []
  // Bulk opens and oversized links take the one-off approval path. Bound the
  // synchronous work before any parsing on the Electron main thread.
  if (!Array.isArray(urls) || urls.length > 64) return
  const result: string[] = []
  let remaining = 32 * 1024
  for (const value of urls) {
    if (typeof value !== 'string' || value.length > remaining) return
    remaining -= value.length
    if (unsafe.test(value) || value.includes('\\') || !/^https?:\/\//iu.test(value)) return
    const url = URL.parse(value)
    if (!url || url.username || url.password || !url.hostname) return
    result.push(url.href)
  }
  return result
}

async function macTarget(kind: string, value: string, signal: AbortSignal) {
  const { stdout } = await promisify(execFile)(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', macLookup, '--', kind, value],
    { signal, timeout: 5000, maxBuffer: 32 * 1024 }
  )
  const info: unknown = JSON.parse(stdout)
  if (
    !objectArgs(info) ||
    typeof info.path !== 'string' ||
    !isAbsolute(info.path) ||
    typeof info.executable !== 'string' ||
    !isAbsolute(info.executable) ||
    typeof info.id !== 'string' ||
    !info.id ||
    (kind === 'bundle_id' && info.id !== value)
  )
    throw new Error('Unresolved application')
  const app = await identifyExecutable(info.executable, 'darwin')
  const path = macosApplication(app.executable)
  if (path !== (await realpath(info.path)) || (kind === 'path' && path !== (await realpath(value))))
    throw new Error('Unexpected application bundle')
  return { app, path, id: info.id }
}

/** Only plain, pinned launches may use app access. Other shapes keep one-off system consent. */
export async function prepareAppLaunch(
  args: unknown,
  platform: NodeJS.Platform,
  signal: AbortSignal
): Promise<AppLaunch | undefined> {
  if (
    !objectArgs(args) ||
    platform !== process.platform ||
    ('session' in args && typeof args.session !== 'string')
  )
    return
  const session = 'session' in args ? { session: args.session } : {}
  signal.throwIfAborted()
  try {
    if (platform === 'win32') {
      // Shell handles URLs independently of the executable on Windows.
      if (
        Object.keys(args).some(key => key !== 'path' && key !== 'session') ||
        typeof args.path !== 'string' ||
        !/^[a-z]:[\\/]/i.test(args.path) ||
        !win32.isAbsolute(args.path) ||
        !/\.exe$/i.test(args.path) ||
        unsafe.test(args.path)
      )
        return
      const app = await identifyExecutable(args.path, platform)
      if (!/^[a-z]:\\[^:]+\.exe$/i.test(app.executable)) return
      return {
        app,
        args: { path: app.executable, ...session },
        async verify() {
          if ((await identifyExecutable(app.executable, platform)).id !== app.id)
            throw new Error('Launch target changed')
        },
      }
    }
    if (
      platform !== 'darwin' ||
      Object.keys(args).some(key => !launchKeys.has(key)) ||
      'name' in args === 'bundle_id' in args
    )
      return
    const value = 'name' in args ? args.name : args.bundle_id
    if (typeof value !== 'string' || !value || value.trim() !== value || unsafe.test(value)) return
    const kind = 'bundle_id' in args ? 'bundle_id' : isAbsolute(value) ? 'path' : 'name'
    if (kind === 'path' ? !value.endsWith('.app') : value.includes('/')) return
    const urls = ordinaryUrls(args.urls)
    if (!urls) return
    const { app, path, id } = await macTarget(kind, value, signal)
    return {
      app,
      args: { name: path, ...session, ...(urls.length ? { urls } : {}) },
      async verify() {
        const current = await macTarget('path', path, signal)
        if (current.app.id !== app.id || current.id !== id) throw new Error('Launch target changed')
      },
    }
  } catch (error) {
    signal.throwIfAborted()
    throw new Error('Cannot verify the launch application', { cause: error })
  }
}
