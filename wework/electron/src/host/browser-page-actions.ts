import { join } from 'node:path'
import { app, BrowserWindow, dialog, type WebContents } from 'electron'

const PRINT_IMMEDIATE_ERROR_TIMEOUT_MS = 300

export function viewSourceInnerUrl(value: string): URL | null {
  try {
    const outer = new URL(value)
    if (outer.protocol !== 'view-source:') return null
    const inner = outer.href.slice('view-source:'.length)
    if (!inner) return null
    const parsed = new URL(inner)
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function isViewSourceWebUrl(value: string): boolean {
  return viewSourceInnerUrl(value) !== null
}

/**
 * Triggers the native print dialog for an embedded `<webview>` or browser window.
 * Electron's `WebContents.print({ silent: false })` fails with "Invalid printer settings"
 * on `<webview>` guest WebContents on macOS, whereas invoking `window.print()` in an
 * isolated world opens Chromium's native print dialog and resists page overrides.
 */
export async function printWebContents(contents: WebContents): Promise<void> {
  if (contents.isDestroyed()) throw new Error('Embedded browser tab is closed')
  if (typeof contents.executeJavaScriptInIsolatedWorld === 'function') {
    const pending = contents.executeJavaScriptInIsolatedWorld(
      999,
      [{ code: 'window.print()' }],
      true
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        pending,
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, PRINT_IMMEDIATE_ERROR_TIMEOUT_MS)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    void pending.catch(error => {
      console.warn('[browser-print] Print dialog failed:', error)
    })
    return
  }
  await new Promise<void>((resolve, reject) =>
    contents.print({ silent: false }, (ok, reason) => {
      if (ok || /cancel/i.test(reason)) resolve()
      else reject(new Error(reason))
    })
  )
}

const WINDOWS_RESERVED_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

function isUnsafeFilenameCodePoint(code: number): boolean {
  return (
    code < 0x20 ||
    code === 0x7f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  )
}

export function sanitizePageFilename(raw: string): string {
  const withoutControls = Array.from(raw.trim(), char =>
    isUnsafeFilenameCodePoint(char.codePointAt(0) ?? 0) ? '_' : char
  ).join('')
  const normalized = withoutControls
    .replaceAll(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
  const sliced = Array.from(normalized)
    .slice(0, 80)
    .join('')
    .replace(/^[\s.]+|[\s.]+$/g, '')
  if (!sliced) return 'page'
  return WINDOWS_RESERVED_DEVICE_NAME.test(sliced) ? `_${sliced}` : sliced
}

function defaultSavePageName(contents: WebContents): string {
  const title = contents.getTitle?.()?.trim()
  if (title) return `${sanitizePageFilename(title)}.html`
  try {
    const parsed = new URL(contents.getURL())
    const leaf = parsed.pathname.split('/').filter(Boolean).at(-1)
    const base = leaf || parsed.hostname || 'page'
    const safe = sanitizePageFilename(base)
    if (
      safe.toLowerCase() === 'html' ||
      safe.toLowerCase() === 'htm' ||
      safe.toLowerCase() === 'mhtml'
    ) {
      return `page.${safe.toLowerCase()}`
    }
    return /\.(?:html?|mhtml)$/i.test(safe) ? safe : `${safe}.html`
  } catch {
    return 'page.html'
  }
}

export async function savePageWithDialog(
  contents: WebContents,
  defaultDirectory?: string
): Promise<boolean> {
  if (contents.isDestroyed()) return false
  const owner = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents)
  const directory = defaultDirectory || app.getPath('downloads')
  const defaultPath = join(directory, defaultSavePageName(contents))
  const options = {
    defaultPath,
    filters: [
      { name: 'Webpage, Complete', extensions: ['html', 'htm'] },
      { name: 'Webpage, Single File', extensions: ['mhtml'] },
    ],
  }
  const result = owner
    ? await dialog.showSaveDialog(owner, options)
    : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath || contents.isDestroyed()) return false
  const saveType = result.filePath.toLowerCase().endsWith('.mhtml') ? 'MHTML' : 'HTMLComplete'
  await contents.savePage(result.filePath, saveType)
  return true
}
