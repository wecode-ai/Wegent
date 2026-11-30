import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebContents } from 'electron'
import { expect, test, vi } from 'vitest'
import { FakeWebContents } from '../../test-fixtures/embedded-browser.js'
import { EmbeddedBrowserManager, type BrowserHostEvent } from './embedded-browser-manager.js'
import { EmbeddedBrowserBridge } from './embedded-browser-bridge.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

async function browser(onEvent?: (event: BrowserHostEvent) => void) {
  const directory = await mkdtemp(join(tmpdir(), 'wework-browser-metrics-'))
  const manager = new EmbeddedBrowserManager(directory, onEvent)
  const contents = new FakeWebContents()
  const events = new EventEmitter()
  let attached = false
  let viewportWidth: number | null = null
  contents.debugger.isAttached.mockImplementation(() => attached)
  contents.debugger.attach.mockImplementation(() => {
    attached = true
  })
  contents.debugger.detach.mockImplementation(() => {
    attached = false
    viewportWidth = null
    events.emit('detach')
  })
  contents.debugger.on.mockImplementation((event, listener) => events.on(event, listener))
  contents.debugger.off.mockImplementation((event, listener) => events.off(event, listener))
  const command = async (method: string, params?: Record<string, unknown>) => {
    if (method === 'Emulation.setDeviceMetricsOverride') viewportWidth = params!.width as number
    if (method === 'Emulation.clearDeviceMetricsOverride') viewportWidth = null
    return { result: { value: viewportWidth ?? 259 } }
  }
  contents.debugger.sendCommand.mockImplementation(command)
  manager.attach('browser', contents as unknown as WebContents)
  await manager.open({
    label: 'browser',
    url: 'about:blank',
    bounds: { x: 0, y: 0, width: 259, height: 560 },
    visible: true,
    navigateExisting: false,
  })
  manager.setViewportObserver('browser', 'observer', 'main', true)
  return {
    directory,
    manager,
    contents,
    command,
    dispose: async () => {
      manager.close('browser')
      await rm(directory, { recursive: true, force: true })
    },
  }
}

test('a superseded resize acknowledgement cannot complete a newer request', async () => {
  const requests: BrowserHostEvent[] = []
  const { manager, contents, command, dispose } = await browser(event => {
    if (event.type === 'resize-request') requests.push(event)
  })
  const signal = new AbortController()
  const reading = deferred()
  const started = deferred()
  let reads = 0
  contents.debugger.sendCommand.mockImplementation(async (method, params) => {
    if (method !== 'Runtime.evaluate') return command(method, params)
    if (++reads === 1) {
      started.resolve()
      await reading.promise
      return { result: { value: { width: 390, height: 844 } } }
    }
    return { result: { value: { width: 1440, height: 900 } } }
  })
  try {
    const mobile = manager.requestViewportResize(
      ' browser ',
      { width: 390, height: 844 },
      signal.signal
    )
    const superseded = expect(mobile).rejects.toThrow('superseded')
    expect(requests[0]?.payload.label).toBe('browser')
    const mobileAck = manager.completeViewportResize(' browser ', requests[0]!.payload.id as string)
    await started.promise
    const desktop = manager.requestViewportResize(
      'browser',
      { width: 1440, height: 900 },
      signal.signal
    )
    await superseded
    reading.resolve()
    await mobileAck
    await manager.completeViewportResize('browser', requests[1]!.payload.id as string)
    await expect(desktop).resolves.toEqual({ width: 1440, height: 900 })
  } finally {
    signal.abort()
    reading.resolve()
    await dispose()
  }
})

test('a superseded resize keeps the replacement operation running until it completes', async () => {
  const events: BrowserHostEvent[] = []
  const firstStarted = deferred()
  const secondStarted = deferred()
  const requests: BrowserHostEvent[] = []
  const { directory, manager, contents, command, dispose } = await browser(event => {
    events.push(event)
    if (event.type !== 'resize-request') return
    requests.push(event)
    if (requests.length === 1) firstStarted.resolve()
    if (requests.length === 2) secondStarted.resolve()
  })
  const bridge = new EmbeddedBrowserBridge(manager, directory)
  const controller = new AbortController()
  contents.debugger.sendCommand.mockImplementation(async (method, params) =>
    method === 'Runtime.evaluate'
      ? { result: { value: { width: 1440, height: 900 } } }
      : command(method, params)
  )
  await bridge.start()
  const environment = bridge.environment()
  const resize = (width: number, height: number) =>
    fetch(`${environment.WEWORK_EMBEDDED_BROWSER_BRIDGE_URL}/browser`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${environment.WEWORK_EMBEDDED_BROWSER_BRIDGE_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ action: 'resize', label: 'browser', options: { width, height } }),
      signal: controller.signal,
    }).then(response => response.json())
  const lastStatus = () =>
    events.filter(event => event.type === 'agent-state').at(-1)?.payload.status
  try {
    const mobile = resize(390, 844)
    await firstStarted.promise
    const desktop = resize(1440, 900)
    await secondStarted.promise
    await expect(mobile).resolves.toMatchObject({
      ok: false,
      error: 'Browser viewport resize was superseded',
    })
    expect(lastStatus()).toBe('running')
    await manager.completeViewportResize('browser', requests[1]!.payload.id as string)
    await expect(desktop).resolves.toMatchObject({ ok: true, data: { width: 1440, height: 900 } })
    expect(lastStatus()).toBe('idle')
  } finally {
    controller.abort()
    await bridge.stop()
    await dispose()
  }
})

test('rejects detached viewport requests and cancels them when the final observer leaves', async () => {
  const requests: BrowserHostEvent[] = []
  const { manager, dispose } = await browser(event => {
    if (event.type === 'resize-request') requests.push(event)
  })
  const signal = new AbortController()
  try {
    manager.setViewportObserver('browser', 'observer', 'main', false)
    await expect(manager.requestViewportResize('browser', null, signal.signal)).rejects.toThrow(
      'Browser viewport controls are detached'
    )
    expect(requests).toHaveLength(0)
    manager.setViewportObserver('browser', 'observer', 'main', true)
    manager.setViewportObserver('browser', 'replacement', 'workspace-one', true)
    manager.clearViewportObserversForWindow('main')
    const pending = manager.requestViewportResize('browser', null, signal.signal)
    const rejected = expect(pending).rejects.toThrow('detached during resize')
    expect(requests).toHaveLength(1)
    manager.clearViewportObserversForWindow('workspace-one')
    await rejected
    await expect(manager.requestViewportResize('browser', null, signal.signal)).rejects.toThrow(
      'Browser viewport controls are detached'
    )
  } finally {
    signal.abort()
    await dispose()
  }
})

test('waits for the panel viewport after clearing the fixed device metrics', async () => {
  const requests: BrowserHostEvent[] = []
  const { manager, contents, command, dispose } = await browser(event => {
    if (event.type === 'resize-request') requests.push(event)
  })
  const signal = new AbortController()
  const measured = deferred()
  const restored = { width: 259, height: 560 }
  let viewport = { width: 200, height: 400 }
  contents.debugger.sendCommand.mockImplementation(async (method, params) => {
    if (method !== 'Runtime.evaluate') return command(method, params)
    const value = viewport
    measured.resolve()
    return { result: { value } }
  })
  try {
    let completed = false
    const pending = manager.requestViewportResize('browser', null, signal.signal).then(result => {
      completed = true
      return result
    })
    const confirmation = manager.completeViewportResize(
      'browser',
      requests[0]!.payload.id as string
    )
    await measured.promise
    expect(completed).toBe(false)
    viewport = restored
    await confirmation
    await expect(pending).resolves.toEqual(restored)
  } finally {
    signal.abort()
    await dispose()
  }
})

test('keeps the selected viewport after an overlapping page read releases its debugger', async () => {
  const { manager, contents, command, dispose } = await browser()
  const reading = deferred()
  contents.debugger.sendCommand.mockImplementation(async (method, params) => {
    if (method === 'Runtime.evaluate') await reading.promise
    return command(method, params)
  })
  try {
    const read = manager.evaluate('browser', 'window.innerWidth')
    await manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 0.664 })
    reading.resolve()
    await expect(read).resolves.toBe(390)
    await expect(manager.evaluate('browser', 'window.innerWidth')).resolves.toBe(390)
    expect(contents.debugger.detach).not.toHaveBeenCalled()
    await manager.setDeviceMetrics('browser', null)
    expect(contents.debugger.detach).toHaveBeenCalledOnce()
  } finally {
    reading.resolve()
    await dispose()
  }
})

test('clears device metrics without disconnecting an overlapping page read', async () => {
  const { manager, contents, command, dispose } = await browser()
  const reading = deferred()
  try {
    await manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 0.664 })
    contents.debugger.sendCommand.mockImplementation(async (method, params) => {
      if (method === 'Runtime.evaluate') await reading.promise
      return command(method, params)
    })
    const read = manager.evaluate('browser', 'window.innerWidth')
    await manager.setDeviceMetrics('browser', null)
    expect(contents.debugger.detach).not.toHaveBeenCalled()
    reading.resolve()
    await expect(read).resolves.toBe(259)
    expect(contents.debugger.detach).toHaveBeenCalledOnce()
  } finally {
    reading.resolve()
    await dispose()
  }
})

test('applies a replacement viewport after the previous clear acknowledges', async () => {
  const { manager, contents, command, dispose } = await browser()
  const clearing = deferred()
  try {
    await manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 0.664 })
    contents.debugger.sendCommand.mockImplementation(async (method, params) => {
      if (method === 'Emulation.clearDeviceMetricsOverride') await clearing.promise
      return command(method, params)
    })
    const clear = manager.setDeviceMetrics('browser', null)
    await vi.waitFor(() =>
      expect(contents.debugger.sendCommand).toHaveBeenCalledWith(
        'Emulation.clearDeviceMetricsOverride'
      )
    )
    const replacement = manager.setDeviceMetrics('browser', { width: 844, height: 390, scale: 0.5 })
    clearing.resolve()
    await Promise.all([clear, replacement])
    await expect(manager.evaluate('browser', 'window.innerWidth')).resolves.toBe(844)
    expect(contents.debugger.isAttached()).toBe(true)
  } finally {
    clearing.resolve()
    await dispose()
  }
})

test('keeps device metrics when an overlapping file upload finishes', async () => {
  const { manager, contents, command, dispose } = await browser()
  const uploading = deferred()
  contents.debugger.sendCommand.mockImplementation(async (method, params) => {
    if (method === 'DOM.getDocument') {
      await uploading.promise
      return { root: { nodeId: 1 } }
    }
    if (method === 'DOM.querySelector') return { nodeId: 2 }
    if (method === 'DOM.describeNode') {
      return { node: { backendNodeId: 3, nodeName: 'INPUT', attributes: ['type', 'file'] } }
    }
    return command(method, params)
  })
  try {
    const upload = manager.uploadFiles('browser', null, ['/tmp/example.txt'])
    await manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 0.664 })
    uploading.resolve()
    await expect(upload).resolves.toEqual({ selector: 'input[type="file"]' })
    await expect(manager.evaluate('browser', 'window.innerWidth')).resolves.toBe(390)
    expect(contents.debugger.detach).not.toHaveBeenCalled()
  } finally {
    uploading.resolve()
    await dispose()
  }
})

test('rejects native click approval while metrics are pending or change at dispatch', async () => {
  const { manager, contents, command, dispose } = await browser()
  let metrics = deferred()
  let update: Promise<void> | undefined
  try {
    contents.debugger.sendCommand.mockImplementation(async (method, params) => {
      if (method === 'DOM.getNodeForLocation') return { backendNodeId: 41, frameId: 'fixture' }
      if (method === 'Emulation.setDeviceMetricsOverride') await metrics.promise
      return command(method, params)
    })
    update = manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 1 })
    await vi.waitFor(() =>
      expect(contents.debugger.sendCommand).toHaveBeenCalledWith(
        'Emulation.setDeviceMetricsOverride',
        expect.anything()
      )
    )
    await expect(manager.inspectNativeClickTarget('browser', 100, 100)).rejects.toMatchObject({
      code: 'approval_target_changed',
    })
    metrics.resolve()
    await update
    const approved = await manager.inspectNativeClickTarget('browser', 100, 100)
    metrics = deferred()
    let checks = 0
    await expect(
      manager.clickAt('browser', 100, 100, approved, () => {
        checks += 1
        if (checks === 2)
          update = manager.setDeviceMetrics('browser', { width: 844, height: 390, scale: 1 })
      })
    ).rejects.toMatchObject({ code: 'approval_target_changed' })
    expect(contents.sendInputEvent.mock.calls.map(([event]) => event.type)).toEqual(['mouseMove'])
    metrics.resolve()
    await update
    contents.debugger.sendCommand.mockImplementation(async (method, params) => {
      if (method === 'Emulation.setDeviceMetricsOverride')
        throw new Error('Metrics update unconfirmed')
      if (method === 'DOM.getNodeForLocation') return { backendNodeId: 41, frameId: 'fixture' }
      return command(method, params)
    })
    await expect(
      manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 1 })
    ).rejects.toThrow('Metrics update unconfirmed')
    await expect(manager.inspectNativeClickTarget('browser', 100, 100)).rejects.toMatchObject({
      code: 'approval_target_changed',
    })
    await manager.setDeviceMetrics('browser', null)
    await expect(manager.inspectNativeClickTarget('browser', 100, 100)).resolves.toMatchObject({
      emulated: false,
      scale: 1,
    })
  } finally {
    metrics.resolve()
    await update
    await dispose()
  }
})

test.each(['close', 'destroy'] as const)('releases device metrics on browser %s', async action => {
  const { manager, contents, dispose } = await browser()
  try {
    await manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 0.664 })
    if (action === 'close') manager.close('browser')
    else contents.close()
    expect(contents.debugger.detach).toHaveBeenCalledOnce()
    expect(contents.debugger.isAttached()).toBe(false)
  } finally {
    await dispose()
  }
})

test.each(['close', 'destroy'] as const)(
  'does not reacquire a debugger for queued updates after browser %s',
  async action => {
    const { manager, contents, command, dispose } = await browser()
    const applying = deferred()
    contents.debugger.sendCommand.mockImplementation(async (method, params) => {
      await applying.promise
      return command(method, params)
    })
    try {
      const first = manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 0.664 })
      await vi.waitFor(() => expect(contents.debugger.sendCommand).toHaveBeenCalledOnce())
      const queued = manager.setDeviceMetrics('browser', { width: 844, height: 390, scale: 0.5 })
      const rejected = expect(queued).rejects.toThrow('closed before updating device metrics')
      if (action === 'close') manager.close('browser')
      else contents.close()
      applying.resolve()
      await first
      await rejected
      expect(contents.debugger.attach).toHaveBeenCalledOnce()
      expect(contents.debugger.detach).toHaveBeenCalledOnce()
      expect(contents.debugger.sendCommand).toHaveBeenCalledOnce()
    } finally {
      applying.resolve()
      await dispose()
    }
  }
)

test('preserves device metrics when the same browser entry is relabeled', async () => {
  const { manager, contents, dispose } = await browser()
  try {
    await manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 0.664 })
    manager.relabel('browser', 'renamed')
    await expect(manager.evaluate('renamed', 'window.innerWidth')).resolves.toBe(390)
    await manager.setDeviceMetrics('renamed', null)
    expect(contents.debugger.detach).toHaveBeenCalledOnce()
  } finally {
    manager.close('renamed')
    await dispose()
  }
})

test('releases a rejected initial override and accepts the next update', async () => {
  const { manager, contents, dispose } = await browser()
  try {
    contents.debugger.sendCommand.mockRejectedValueOnce(new Error('Override rejected'))
    await expect(
      manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 0.664 })
    ).rejects.toThrow('Override rejected')
    expect(contents.debugger.detach).toHaveBeenCalledOnce()
    await manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 0.664 })
    await expect(manager.evaluate('browser', 'window.innerWidth')).resolves.toBe(390)
    expect(contents.debugger.isAttached()).toBe(true)
  } finally {
    await dispose()
  }
})

test('borrows an external inspector without disconnecting it after device mode ends', async () => {
  const { manager, contents, dispose } = await browser()
  contents.debugger.attach()
  contents.debugger.attach.mockClear()
  try {
    await manager.setDeviceMetrics('browser', { width: 390, height: 844, scale: 0.664 })
    await manager.setDeviceMetrics('browser', null)
    expect(contents.debugger.attach).not.toHaveBeenCalled()
    expect(contents.debugger.detach).not.toHaveBeenCalled()
    expect(contents.debugger.isAttached()).toBe(true)
  } finally {
    await dispose()
  }
})
