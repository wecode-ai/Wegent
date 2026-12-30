import { BrowserWindow, session, type WebContents } from 'electron'
import { observeJson } from './project-source-response.js'
import { EMBEDDED_BROWSER_PARTITION } from './embedded-browser-manager.js'

export type PageFailure = 'browser' | 'browserBlocked' | 'browserTarget' | 'limit'
export class PageError extends Error {
  constructor(readonly code: PageFailure) {
    super(code)
  }
}

let pages = 0
function endpoint(raw: string) {
  const url = new URL(raw)
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    (url.hash && !/^#!?\//.test(url.hash)) ||
    url.username ||
    url.password
  )
    throw new PageError('browserBlocked')
  const check = (_: string, key: string) => {
    if (/password|secret|authorization|credential|cookie|api[_.-]?key|token/i.test(key))
      throw new PageError('browserBlocked')
  }
  url.searchParams.forEach(check)
  const query = url.hash.indexOf('?')
  if (query !== -1) new URLSearchParams(url.hash.slice(query + 1)).forEach(check)
  return url
}

// Keep the user's foreground tab untouched. A hidden window gives dynamic sites
// a running renderer and a desktop viewport in the built-in browser partition.
export function createSourcePage(raw: string, site: boolean) {
  const url = endpoint(raw)
  if (pages >= 2) throw new PageError('limit')
  const partition = session.fromPartition(EMBEDDED_BROWSER_PARTITION)
  const page = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    width: 1280,
    height: 800,
    webPreferences: {
      session: partition,
      backgroundThrottling: false,
      sandbox: true,
      webSecurity: true,
      nodeIntegration: false,
      contextIsolation: true,
      allowRunningInsecureContent: false,
      disableDialogs: true,
    },
  })
  pages++
  const contents = page.webContents
  let watch: Awaited<ReturnType<typeof observeJson>> | undefined
  let blocked = false
  let status = 0
  const allowed = (address: string) => {
    if (!site) return address === url.href
    if (!URL.canParse(address)) return false
    const next = new URL(address)
    return (
      next.protocol === url.protocol &&
      next.origin === url.origin &&
      !next.username &&
      !next.password
    )
  }
  const guard = (event: Electron.Event, address: string, _inPlace?: boolean, main?: boolean) => {
    if (main === false || (site && allowed(address))) return
    event.preventDefault()
    blocked = true
  }
  const download = (event: Electron.Event, _item: Electron.DownloadItem, guest: WebContents) => {
    if (guest !== contents) return
    event.preventDefault()
    blocked = true
  }
  partition.prependListener('will-download', download)
  page.once('closed', () => {
    pages--
    partition.removeListener('will-download', download)
  })
  contents.setWindowOpenHandler(() => {
    blocked = true
    return { action: 'deny' }
  })
  contents.on('will-redirect', guard)
  contents.on('will-navigate', guard)
  contents.on('did-navigate', (_event, _address, code) => {
    status = code
  })
  function check() {
    if (blocked) throw new PageError('browserBlocked')
    if (contents.isDestroyed() || status < 200 || status >= 300 || !allowed(contents.getURL()))
      throw new PageError('browser')
  }
  function resolve(path: string) {
    const address = endpoint(new URL(path, status ? contents.getURL() : url.href).href).href
    if (!site || !allowed(address)) throw new PageError('browserBlocked')
    return address
  }
  return {
    resolve,
    // Invalidate reusable action pages if another tab changes the site's login.
    trackSession() {
      let changed = false
      const update = (_event: Electron.Event, cookie: Electron.Cookie) => {
        const domain = cookie.domain?.replace(/^\./, '')
        if (!domain || url.hostname === domain || url.hostname.endsWith('.' + domain))
          changed = true
      }
      partition.cookies.on('changed', update)
      page.once('closed', () => partition.cookies.removeListener('changed', update))
      return () => !changed && !blocked && !contents.isDestroyed() && contents.getURL() === url.href
    },
    async watch(path: string) {
      if (watch) throw new PageError('browserTarget')
      const address = new URL(resolve(path))
      // A new hidden window has no renderer target for Network.enable until it
      // commits a document. Install the listener before loading the source.
      if (!status) await contents.loadURL('about:blank')
      watch = await observeJson(contents, address)
    },
    async response() {
      check()
      if (!watch) throw new PageError('browserTarget')
      const active = watch
      const result = await active.read()
      check()
      if (active === watch) {
        active.close()
        watch = undefined
      }
      return result
    },
    async open(path?: string) {
      const address = path === undefined ? url.href : resolve(path)
      try {
        await contents.loadURL(address)
      } catch {
        throw new PageError(blocked ? 'browserBlocked' : 'browser')
      }
      check()
    },
    // Only trusted host functions and built-in runtime scripts are evaluated.
    // The page cannot tamper with the isolated world's DOM methods or ref registry.
    async evaluate(code: string): Promise<unknown> {
      check()
      const value: unknown = await contents.executeJavaScriptInIsolatedWorld(1001, [
        {
          code:
            '(() => { if (location.origin !== ' +
            JSON.stringify(url.origin) +
            ' || Array.from(document.querySelectorAll("input[type=password]")).some(field => field.getClientRects().length))' +
            ' return {error:"browserBlocked"}; return (' +
            code +
            '\n) })()',
        },
      ])
      check()
      return value
    },
    close() {
      watch?.close()
      watch = undefined
      if (!page.isDestroyed()) page.destroy()
    },
  }
}

export type SourcePage = ReturnType<typeof createSourcePage>
