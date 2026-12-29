import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import {
  callBridge,
  verifyTaskBrowserLabel,
  waitForBridgeIdentity,
} from '../scenarios/embedded-browser-agent.scenario.mjs'
import { waitForValue, withTimeout } from './wait.mjs'

const panel =
  '[data-testid="workspace-browser-panel"][data-embedded-browser-label^="browser-agent-"]'
const timeoutMs = 8_000

async function listen(server, port = 0) {
  const ready = once(server, 'listening')
  server.listen(port, '127.0.0.1')
  await ready
  return server.address().port
}

async function stop(server) {
  const closed = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await closed
}

async function verifyConnectionRecovery(owner, server, port, url, tabId) {
  const label = await owner.command('getAttribute', panel, { value: 'data-embedded-browser-label' })
  const read = async () =>
    JSON.parse(await owner.command('getEmbeddedBrowserPageState', 'body', { value: label }))
  await stop(server)
  await owner.command('submit', panel + ' [data-testid="workspace-browser-url-input"]', {
    value: url + '?offline',
  })
  const retry = panel + ' [data-testid="workspace-browser-retry"]'
  await owner.command('waitFor', retry, { visible: true, timeoutMs })
  assert.equal((await read()).navigationError?.code, -102)
  assert.equal(
    Number(await owner.command('getElementCount', '[data-testid="workspace-browser-error"]')),
    0
  )
  await listen(server, port)
  await owner.command('clickWhenEnabled', retry, { visible: true, timeoutMs })
  await waitForValue(
    read,
    state =>
      state.nativeLabel === tabId &&
      state.url === url + '?offline' &&
      !state.isLoading &&
      !state.navigationError &&
      state.title === 'Recovered preview',
    'Retry did not recover the same browser tab after the server came back',
    timeoutMs
  )
  await owner.command('waitFor', retry, { visible: false, timeoutMs })
}

/** Both real renderers are already showing the same conversation in this checkpoint. */
export async function verifyBrowserWindowOwnership(main, detached, executorHome, taskId) {
  const windows = [main, detached]
  const labels = await Promise.all(
    windows.map(view => verifyTaskBrowserLabel(view, taskId, timeoutMs))
  )
  assert.equal(labels[0], labels[1])
  const identity = await waitForBridgeIdentity(executorHome, timeoutMs)
  const call = (action, options) =>
    withTimeout(
      callBridge(
        identity,
        { action, browserSessionId: 'window-ownership', timeoutMs, ...options },
        labels[0]
      ),
      timeoutMs,
      `Browser bridge did not complete ${action} with both workbench windows open`
    )
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end(
      request.url.includes('?offline')
        ? '<title>Recovered preview</title>'
        : '<title>Window preview</title>'
    )
  })
  const port = await listen(server)
  const url = `http://127.0.0.1:${port}/sidebar.html`
  try {
    for (const attempt of [1, 2]) {
      const tab = await call('newTab', { url, options: { temporary: true } })
      assert.ok(tab.tabId && tab.documentId, 'Agent tab did not finish opening')
      await waitForValue(
        () => call('tab', { tabId: tab.tabId, documentId: tab.documentId }),
        state => state.title === 'Window preview' && state.url === url,
        'Agent opened the wrong document or lost its tab',
        timeoutMs
      )
      await Promise.all(
        windows.map(view => view.command('waitForDesktopHostEvents', 'body', { timeoutMs }))
      )
      const counts = await Promise.all(
        windows.map(async view => Number(await view.command('getElementCount', panel)))
      )
      assert.equal(counts[0] + counts[1], 1, 'Two workbench windows claimed the same browser tab')
      const owner = windows[counts.indexOf(1)]
      await owner.command('waitFor', panel, { visible: true, timeoutMs })
      if (attempt === 1) await verifyConnectionRecovery(owner, server, port, url, tab.tabId)
      await owner.command(
        'click',
        '[role="tab"][aria-selected="true"][data-testid^="right-workspace-browser-tab-"] [data-testid$="-close-button"]'
      )
      await waitForValue(
        () => owner.command('getElementCount', panel),
        count => Number(count) === 0,
        'Closed tab remained mounted before reopening',
        timeoutMs
      )
    }
  } finally {
    if (server.listening) await stop(server)
  }
}
