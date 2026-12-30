import { createHash, randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BrowserWindow, dialog, type Session, type Extension } from 'electron'
import type { BrowserExtensionInfo } from '../shared/browser-profile.js'
import { readNativeDialogCopy } from './native-dialog-copy.js'
import type { BrowserProfileStore } from './browser-profile-store.js'

type Installed = BrowserExtensionInfo & { manifestHash?: string }
interface Manifest {
  name: string
  version: string
  permissions: string[]
  popup?: string
  hash: string
  data: Record<string, unknown>
}

const unsafePrompt = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u

export function reviewManifest(raw: string): Manifest {
  const manifest = JSON.parse(raw)
  if (
    manifest?.manifest_version !== 3 ||
    typeof manifest.name !== 'string' ||
    typeof manifest.version !== 'string' ||
    !manifest.name.trim() ||
    unsafePrompt.test(manifest.name + manifest.version) ||
    !manifest.version.trim()
  )
    throw new Error('Expected an unpacked Manifest V3 extension.')
  const permissions = new Set<string>()
  for (const list of [
    manifest.permissions,
    manifest.host_permissions,
    manifest.optional_permissions,
    manifest.optional_host_permissions,
    ...(manifest.content_scripts ?? []).map((item: { matches?: string[] }) => item.matches),
  ]) {
    if (list === undefined) continue
    if (
      !Array.isArray(list) ||
      list.some(item => typeof item !== 'string' || unsafePrompt.test(item))
    )
      throw new Error('Invalid extension permission list.')
    for (const permission of list) permissions.add(permission)
  }
  const popup = manifest.action?.default_popup
  if (popup && (typeof popup !== 'string' || !popupPath(popup)))
    throw new Error('Invalid extension popup.')
  return {
    name: manifest.name.slice(0, 128),
    version: manifest.version.slice(0, 64),
    permissions: [...permissions],
    popup,
    hash: createHash('sha256').update(raw).digest('hex'),
    data: manifest,
  }
}

function popupPath(path: string) {
  if (!path || typeof path !== 'string' || path.startsWith('//') || /[\\:]/.test(path)) return false
  const url = new URL(path, 'chrome-extension://local/')
  return url.protocol === 'chrome-extension:' && url.host === 'local'
}

function matchesAccess(expected: Record<string, unknown>, actual: Extension['manifest']) {
  if (actual?.manifest_version !== 3) return false
  // Electron may resolve localized display strings in its manifest copy.
  return [
    'key',
    'version',
    'permissions',
    'optional_permissions',
    'host_permissions',
    'optional_host_permissions',
    'content_scripts',
    'externally_connectable',
  ].every(field => isDeepStrictEqual(expected[field], actual[field]))
}

function publicKeyFingerprint(manifest: Record<string, unknown>) {
  if (typeof manifest.key !== 'string') return undefined
  return createHash('sha256').update(manifest.key, 'base64').digest('hex')
}

async function checkManifestFile(path: string) {
  const file = await lstat(path)
  if (!file.isFile() || file.size > 1024 * 1024) throw new Error('Invalid extension manifest.')
}

async function manifestSource(directory: string) {
  const file = join(directory, 'manifest.json')
  const [parent, folder] = await Promise.all([lstat(dirname(directory)), lstat(directory)])
  if (!parent.isDirectory() || !folder.isDirectory())
    throw new Error('Invalid extension directory.')
  await checkManifestFile(file)
  return readFile(file, 'utf8')
}

async function removeCopy(directory: string) {
  const parent = await lstat(dirname(directory)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!parent) return
  if (!parent.isDirectory()) throw new Error('Invalid extension directory.')
  await rm(directory, { recursive: true, force: true })
}

async function copyExtension(source: string, dest: string) {
  const rel = relative(resolve(source), dest)
  if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)))
    throw new Error('Choose a single unpacked extension directory.')
  await checkManifestFile(join(source, 'manifest.json'))
  let size = 0
  await cp(source, dest, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: async path => {
      const entry = await lstat(path)
      if (entry.isDirectory()) return true
      if (!entry.isFile()) throw new Error('Extensions must contain only regular files.')
      size += entry.size
      if (size > 256 * 1024 * 1024)
        throw new Error('The extension exceeds the local package size limit.')
      return true
    },
  })
}

async function confirmAccess(
  parent: BrowserWindow,
  review: Manifest,
  copy: Record<string, string>
) {
  const answer = await dialog.showMessageBox(parent, {
    type: 'warning',
    message: copy.browser_ext_review_title,
    detail: [
      review.name + ' · ' + review.version,
      copy.browser_ext_review,
      review.permissions.join('\n') || copy.browser_ext_no_permissions,
    ].join('\n\n'),
    buttons: [copy.browser_ext_cancel, copy.browser_ext_accept],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  })
  return answer.response === 1 && !parent.isDestroyed()
}

/** Browsing extensions run in the embedded browser partition only. */
export class BrowserExtensions {
  private readonly loaded = new Map<string, Extension>()
  private readonly owners = new Map<string, string>()
  private readonly activeKeys = new Set<string>()
  private readonly windows = new Map<string, BrowserWindow>()
  private readonly entries = new Map<string, Installed>()
  private readonly pins = new Map<string, Pick<BrowserExtensionInfo, 'key' | 'name'>>()
  private initialized?: Promise<void>
  private busy = false
  private stopped = false

  constructor(
    private readonly root: string,
    private readonly session: Session,
    private readonly store: BrowserProfileStore,
    private readonly onChanged: (reviewRequired?: boolean) => void
  ) {}

  private directory(key: string) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(key))
      throw new Error('Unknown extension directory.')
    return join(this.root, 'browser-extensions', key)
  }

  private publish(entry: Installed) {
    const { key, name, pinned, enabled, hasPopup } = entry
    const active = enabled && this.loaded.has(key)
    this.entries.set(key, enabled && !active ? { ...entry, failed: true } : entry)
    if (pinned && active && hasPopup) this.pins.set(key, { key, name })
    else this.pins.delete(key)
  }

  private assertRunning() {
    if (this.stopped) throw new Error('Browser is closing')
  }

  // A runtime.reload() or crash recovery also emits extension-loaded. Never
  // replace an active approval with different privileges on these paths.
  private readonly onReload = (_event: Electron.Event, next: Extension) => {
    const key = this.owners.get(next.id)
    if (!key) return
    const previous = this.loaded.get(key)
    if (!previous) return
    if (next.path === previous.path && isDeepStrictEqual(next.manifest, previous.manifest)) {
      this.loaded.set(key, next)
      return
    }
    this.unload(key)
    const entry = this.entries.get(key)
    if (entry) {
      this.publish({ ...entry, failed: true })
      this.onChanged(true)
    }
  }

  private async load(key: string, reviewed: Manifest) {
    this.assertRunning()
    const directory = this.directory(key)
    // Chromium assigns the same ID to all copies declaring the same public key.
    const identity = publicKeyFingerprint(reviewed.data)
    if (identity && this.activeKeys.has(identity))
      throw new Error('An extension with this identity is already enabled.')
    const extension = await this.session.extensions.loadExtension(directory, {
      allowFileAccess: false,
    })
    if (
      this.stopped ||
      !matchesAccess(reviewed.data, extension.manifest) ||
      extension.manifest.action?.default_popup !== reviewed.popup
    ) {
      this.session.extensions.removeExtension(extension.id)
      throw new Error('The loaded extension no longer matches the reviewed manifest.')
    }
    if (!this.loaded.size) this.session.extensions.on('extension-loaded', this.onReload)
    if (identity) this.activeKeys.add(identity)
    this.owners.set(extension.id, key)
    this.loaded.set(key, extension)
    return extension
  }

  private unload(key: string) {
    const extension = this.loaded.get(key)
    if (extension) {
      this.session.extensions.removeExtension(extension.id)
      const identity = publicKeyFingerprint(extension.manifest)
      if (identity) this.activeKeys.delete(identity)
      this.owners.delete(extension.id)
      this.loaded.delete(key)
      if (!this.loaded.size) this.session.extensions.off('extension-loaded', this.onReload)
    }
    this.pins.delete(key)
    const popup = this.windows.get(key)
    this.windows.delete(key)
    if (popup && !popup.isDestroyed()) popup.destroy()
  }

  private async restore() {
    const entries: Installed[] = this.store.extensions()
    for (const entry of entries) {
      this.assertRunning()
      let directory
      try {
        directory = this.directory(entry.key)
      } catch {
        continue
      }
      delete entry.failed
      if (entry.enabled) {
        try {
          const manifest = reviewManifest(await manifestSource(directory))
          if (manifest.hash !== entry.manifestHash)
            throw new Error('The installed manifest needs a new review.')
          await this.load(entry.key, manifest)
        } catch {
          entry.failed = true
        }
      }
      this.publish(entry)
    }
  }

  async pinned() {
    await this.ready()
    return [...this.pins.values()]
  }

  async open(key: string) {
    await this.ready()
    return this.showPopup(key)
  }

  private async ready() {
    this.assertRunning()
    this.initialized ??= this.restore().catch(error => {
      this.initialized = undefined
      throw error
    })
    await this.initialized
    this.assertRunning()
  }

  async list() {
    await this.ready()
    return this.publicEntries()
  }

  private publicEntries(): BrowserExtensionInfo[] {
    return Array.from(this.entries.values(), entry => {
      const item = { ...entry }
      delete item.manifestHash
      return item
    })
  }

  async update(
    parent: BrowserWindow,
    operation: string,
    key?: string,
    enabled?: boolean,
    language?: string
  ) {
    if (this.busy) throw new Error('An extension change is already in progress.')
    this.busy = true
    try {
      await this.ready()
      if (operation === 'install') await this.install(parent, language)
      else {
        const entry = key ? this.entries.get(key) : null
        if (!entry) throw new Error('Extension not installed.')
        if (operation === 'remove') await this.remove(parent, entry, language)
        else if ((operation === 'pin' || operation === 'enable') && typeof enabled === 'boolean') {
          if (operation === 'enable' && enabled && !this.loaded.has(entry.key))
            await this.activate(parent, entry.key, language, entry)
          else await this.toggle(entry, operation, enabled)
        } else throw new Error('Unknown extension operation.')
      }
      return this.publicEntries()
    } finally {
      this.busy = false
    }
  }

  private async toggle(entry: Installed, operation: 'pin' | 'enable', enabled: boolean) {
    if (operation === 'pin' && !entry.hasPopup) throw new Error('No extension popup to pin.')
    const next =
      operation === 'pin' ? { ...entry, pinned: enabled } : { ...entry, enabled, failed: false }
    await this.store.saveExtension(next)
    if (operation === 'enable' && !enabled) await this.deactivate(entry)
    this.publish(next)
    this.onChanged()
  }

  private async deactivate(previous: Installed) {
    try {
      this.unload(previous.key)
    } catch (error) {
      // A failed native unload leaves the old instance in the partition.
      // Restore its saved state so the next session sees the same decision.
      await this.store.saveExtension(previous)
      throw error
    }
  }

  private async remove(parent: BrowserWindow, entry: Installed, language?: string) {
    const copy = await readNativeDialogCopy(language)
    const answer = await dialog.showMessageBox(parent, {
      type: 'question',
      message: copy.browser_ext_remove_confirm,
      detail: entry.name,
      buttons: [copy.browser_ext_cancel, copy.browser_ext_remove],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    if (answer.response !== 1 || parent.isDestroyed() || this.stopped) return
    await this.store.removeExtension(entry.key)
    await this.deactivate(entry)
    this.entries.delete(entry.key)
    this.onChanged()
    await removeCopy(this.directory(entry.key))
  }

  private async activate(
    parent: BrowserWindow,
    key: string,
    language?: string,
    entry?: Installed,
    copy?: Record<string, string>
  ) {
    const directory = this.directory(key)
    const manifest = reviewManifest(await manifestSource(directory))
    if (manifest.hash !== entry?.manifestHash) {
      this.assertRunning()
      const labels = copy ?? (await readNativeDialogCopy(language))
      if (parent.isDestroyed() || !(await confirmAccess(parent, manifest, labels))) return
      const current = await manifestSource(directory)
      if (createHash('sha256').update(current).digest('hex') !== manifest.hash)
        throw new Error('The extension changed during review.')
    }
    if (parent.isDestroyed()) return
    const extension = await this.load(key, manifest)
    if (this.stopped || parent.isDestroyed()) {
      this.unload(key)
      return
    }
    const next: Installed = {
      key,
      name: extension.name,
      version: extension.version,
      permissions: manifest.permissions,
      hasPopup: !!manifest.popup,
      enabled: true,
      pinned: !!manifest.popup && !!entry?.pinned,
      manifestHash: manifest.hash,
    }
    try {
      await this.store.saveExtension(next)
    } catch (error) {
      this.unload(key)
      throw error
    }
    this.publish(next)
    this.onChanged()
  }

  private async install(parent: BrowserWindow, language?: string) {
    const copy = await readNativeDialogCopy(language)
    const pick = await dialog.showOpenDialog(parent, {
      title: copy.browser_ext_install,
      properties: ['openDirectory'],
    })
    if (pick.canceled || !pick.filePaths[0] || parent.isDestroyed() || this.stopped) return
    const key = randomUUID()
    const directory = this.directory(key)
    const root = join(this.root, 'browser-extensions')
    await mkdir(root, { recursive: true, mode: 0o700 })
    if (!(await lstat(root)).isDirectory()) throw new Error('Invalid extension directory.')
    try {
      await copyExtension(pick.filePaths[0], directory)
      await this.activate(parent, key, language, undefined, copy)
    } finally {
      if (!this.entries.has(key)) await removeCopy(directory)
    }
  }

  private async showPopup(key: string) {
    const entry = this.entries.get(key)
    const extension = this.loaded.get(key)
    const path = extension?.manifest?.action?.default_popup
    if (!entry?.enabled || entry.failed || !extension || !popupPath(path))
      throw new Error('No active extension popup.')
    const existing = this.windows.get(key)
    if (existing && !existing.isDestroyed()) {
      existing.focus()
      return
    }
    const target = new URL(path, extension.url)
    if (target.host !== extension.id || target.protocol !== 'chrome-extension:')
      throw new Error('Invalid extension popup.')
    const window = new BrowserWindow({
      width: 420,
      height: 540,
      title: extension.name,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        session: this.session,
        sandbox: true,
        nodeIntegration: false,
        contextIsolation: true,
        webSecurity: true,
        webviewTag: false,
      },
    })
    this.windows.set(key, window)
    window.once('closed', () => {
      if (this.windows.get(key) === window) this.windows.delete(key)
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith(extension.url)) event.preventDefault()
    })
    window.webContents.on('will-redirect', (event, url, _inPlace, main) => {
      if (main && !url.startsWith(extension.url)) event.preventDefault()
    })
    try {
      await window.loadURL(target.href)
      if (!window.isDestroyed()) window.show()
    } catch (error) {
      if (!window.isDestroyed()) window.destroy()
      throw error
    }
  }

  stop() {
    this.stopped = true
    for (const key of this.loaded.keys()) this.unload(key)
  }
}
