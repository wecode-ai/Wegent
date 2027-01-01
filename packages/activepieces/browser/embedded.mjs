// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { BaseWindow, session, WebContentsView } from 'electron'
import { loadBrowserRuntimeScript } from '../../../wework/electron/dist/host/browser-runtime-scripts.js'
import { readWithBrowser } from './browser.mjs'
import { destination } from './policy.mjs'
import { LoginRequired } from './service.mjs'

const template = async name =>
  (await loadBrowserRuntimeScript('embedded_browser_' + name + '.js')).trim().replace(/^;/, '')
const scripts = Promise.all([template('inspect'), template('action')]).then(
  ([inspect, action]) => ({
    inspect: inspect.replace(
      '__WEWORK_INSPECT_OPTIONS__',
      JSON.stringify({
        maxTextChars: 2048,
        maxNodes: 100,
        maxValueChars: 0,
        interactiveOnly: true,
      })
    ),
    action,
  })
)

function createView(partition) {
  const view = new WebContentsView({
    webPreferences: {
      session: partition,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      devTools: false,
      disableDialogs: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
    },
  })
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  return view
}

// Track completion only. Never inspect request headers, response bodies or cookies.
function protect(partition, config, interactive) {
  const pending = new Set()
  let completed = 0
  let failure
  partition.webRequest.onBeforeRequest((request, done) => {
    const permit = destination(config, request, interactive)
    if (permit === 'expired') failure = new LoginRequired()
    if (!interactive && permit === 'deny' && ['mainFrame', 'xhr'].includes(request.resourceType))
      failure ??= new Error('Request blocked')
    if (!interactive && permit === 'allow' && request.resourceType === 'xhr')
      pending.add(request.id)
    done({ cancel: permit !== 'allow' })
  })
  partition.webRequest.onCompleted(event => {
    if (!pending.delete(event.id) && event.resourceType !== 'mainFrame') return
    if (event.statusCode === 401) failure = new LoginRequired()
    else if (event.statusCode < 200 || event.statusCode >= 300) failure ??= new Error('Read failed')
    else if (event.resourceType === 'mainFrame') return
    else completed++
  })
  partition.webRequest.onErrorOccurred(event => {
    if (pending.delete(event.id)) failure ??= new Error('Read interrupted')
  })
  return {
    check() {
      if (failure) throw failure
    },
    settled: () => !pending.size && completed > 0,
    reset() {
      completed = 0
      pending.clear()
    },
  }
}

function reader(partition, config, profile, signal, { action, inspect }) {
  const view = createView(partition)
  // A detached WebContentsView otherwise has a 0 x 0 viewport.
  const window = new BaseWindow({ show: false, width: 1280, height: 900, focusable: false })
  window.contentView.addChildView(view)
  view.setBounds(window.contentView.getBounds())
  const page = view.webContents
  const network = protect(partition, config, false)
  const entry = config.entry.href
  function check() {
    signal.throwIfAborted()
    network.check()
    if (page.isDestroyed() || page.getURL() !== entry) throw new Error('Page changed')
  }
  async function evaluate(expression) {
    check()
    const code = `(() => {
      if (location.href !== ${JSON.stringify(entry)} || document.querySelector('input[type=password]'))
        return { denied: true }
      return (${expression})
    })()`
    const value = await page.executeJavaScriptInIsolatedWorld(1001, [{ code }])
    check()
    if (value.denied) throw new Error('Page unavailable')
    return value
  }
  const execute = (operation, locator, identity) => {
    const input = {
      action: operation,
      options: { locator, locatorIdentity: identity },
      deadlineEpochMs: Date.now() + 1500,
    }
    const script = action.replace('__WEWORK_ACTION_INPUT__', () => JSON.stringify(input))
    return evaluate(`(() => { const r = ${script}
      return { ok: r.ok, count: r.count, identity: r.locatorIdentity } })()`)
  }
  async function click(locator, final) {
    const deadline = Date.now() + 1800
    for (;;) {
      const match = await execute('locate', locator)
      if (!match.ok || match.count > 1) throw new Error('Ambiguous control')
      if (match.count === 1 && match.identity) {
        if (final) {
          await evaluate('(' + profile.beforeSubmit.toString() + ')()')
          network.reset()
        }
        const result = await execute('click', locator, match.identity)
        if (!result.ok) throw new Error('Control unavailable or requires approval')
        return
      }
      if (Date.now() > deadline) throw new Error('Control not available')
      await delay(80, undefined, { signal })
    }
  }
  return {
    async open() {
      try {
        await page.loadURL(entry)
      } catch (error) {
        network.check()
        throw error
      }
      check()
    },
    async clickSequence(locators) {
      for (const locator of locators) await click(locator, locator === locators.at(-1))
    },
    async inspect() {
      if (!network.settled()) {
        check()
        return { loading: true }
      }
      const snapshot = await evaluate(`(() => {
        if (!(${profile.updated.toString()})()) return { loading: true }
        const report = ${inspect}
        return (${profile.view.toString()})(report)
      })()`)
      if (!network.settled()) return { loading: true }
      return snapshot
    },
    close() {
      if (!page.isDestroyed()) page.close({ waitForBeforeUnload: false })
      if (!window.isDestroyed()) window.destroy()
    },
  }
}

// Only the human sign-in view is attached to the private display. Destroy it
// before creating a reader. Each sign-in uses its own non-persistent partition.
export function candidate(config, profile) {
  const partition = session.fromPartition('browser-' + randomUUID(), { cache: false })
  partition.setPermissionRequestHandler((_contents, _permission, reply) => reply(false))
  partition.setPermissionCheckHandler(() => false)
  partition.on('will-download', event => event.preventDefault())
  protect(partition, config, true)
  const view = createView(partition)
  const contents = view.webContents
  let disposed = false
  const hide = () => {
    if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false })
  }
  return {
    view,
    start: () => contents.loadURL(config.entry.href),
    async confirm() {
      if (
        disposed ||
        contents.isDestroyed() ||
        URL.parse(contents.getURL())?.origin !== config.entry.origin
      )
        throw new LoginRequired()
      const closed = once(contents, 'destroyed')
      hide()
      await closed
    },
    async query(operation, signal) {
      if (disposed || !contents.isDestroyed()) throw new Error('Sign-in not confirmed')
      const runtime = await scripts
      signal.throwIfAborted()
      return readWithBrowser(
        profile,
        reader(partition, config, profile, signal, runtime),
        operation,
        config.owner,
        signal
      )
    },
    close() {
      disposed = true
      hide()
      void partition.clearStorageData().catch(() => {})
    },
  }
}
