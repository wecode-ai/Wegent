import { BrowserWindow, type WebContents } from 'electron'
import {
  isViewSourceWebUrl,
  printWebContents,
  savePageWithDialog,
  viewSourceInnerUrl,
} from './browser-page-actions.js'
import { createNativeContextMenuActions, installContextMenu } from './image-context-actions.js'

const windows = new Set<BrowserWindow>()

function isWebPage(url: string) {
  if (isViewSourceWebUrl(url)) return true
  if (!URL.canParse(url)) return false
  const target = new URL(url)
  return (
    (target.protocol === 'https:' || target.protocol === 'http:') &&
    !target.username &&
    !target.password
  )
}

function browserWindowTitle(url: string): string {
  const inner = viewSourceInnerUrl(url)
  return inner ? `view-source:${inner.origin}` : new URL(url).origin
}

/** A user-opened page shares only the browser session, never the workbench preload. */
export async function openBrowserWindow(from: WebContents, url: string) {
  if (from.isDestroyed() || !isWebPage(url)) throw new Error('Invalid browser window target')
  const window = new BrowserWindow({
    width: 1080,
    height: 780,
    show: false,
    autoHideMenuBar: true,
    title: browserWindowTitle(url),
    webPreferences: {
      session: from.session,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
    },
  })
  windows.add(window)
  window.once('closed', () => windows.delete(window))
  const page = window.webContents
  page.setWindowOpenHandler(() => ({ action: 'deny' }))
  page.on('will-navigate', (event, location) => {
    if (!isWebPage(location)) event.preventDefault()
  })
  page.on('will-redirect', (event, location, _inPlace, main) => {
    if (main && !isWebPage(location)) event.preventDefault()
  })
  page.on('page-title-updated', event => event.preventDefault())
  page.on('did-navigate', (_event, location) => {
    if (isWebPage(location)) window.setTitle(browserWindowTitle(location))
  })
  const open = (target: string) => {
    void openBrowserWindow(page, target).catch(() =>
      console.warn('[browser] Cannot open link in a separate window')
    )
  }
  installContextMenu(
    page,
    'browser',
    createNativeContextMenuActions(page, open, {
      getPageUrl: () => (page.isDestroyed() ? '' : page.getURL()),
      savePageAs: async () => {
        await savePageWithDialog(page)
      },
      printPage: () => printWebContents(page),
    })
  )
  window.once('ready-to-show', () => {
    if (!window.isDestroyed()) window.show()
  })
  try {
    await page.loadURL(url)
    if (!window.isDestroyed() && !window.isVisible()) window.show()
  } catch (error) {
    if (!window.isDestroyed() && !window.isVisible()) window.destroy()
    throw error
  }
}
