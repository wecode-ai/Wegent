import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import type { DriverResponse } from './computer-use-driver-protocol.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  pathField: vi.fn(),
  create: vi.fn(),
  callTool: vi.fn(),
  listToolsJson: vi.fn(),
  shutdown: vi.fn(),
  destroy: vi.fn(),
}))
vi.mock('./computer-use-path-field.js', () => ({ changePathField: mocks.pathField }))
vi.mock('@trycua/cua-driver', () => ({ CuaDriver: { create: mocks.create } }))

const originalPlatform = process.platform
const originalSend = Object.getOwnPropertyDescriptor(process, 'send')
const originalMessages = process.listeners('message')
const originalDisconnects = process.listeners('disconnect')
const catalog = JSON.stringify({
  tools: [
    { name: 'list_windows', annotations: { readOnlyHint: true } },
    { name: 'invoke_menu', annotations: { readOnlyHint: false } },
  ],
})
beforeEach(() => {
  mocks.listToolsJson.mockResolvedValue(catalog)
})
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform })
  if (originalSend) Object.defineProperty(process, 'send', originalSend)
  else Reflect.deleteProperty(process, 'send')
  for (const listener of process.listeners('message')) {
    if (!originalMessages.includes(listener)) process.removeListener('message', listener)
  }
  for (const listener of process.listeners('disconnect')) {
    if (!originalDisconnects.includes(listener)) process.removeListener('disconnect', listener)
  }
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.resetModules()
})

test('cancels read-only native work without acknowledging abort as a successful action', async () => {
  const send = vi.fn()
  Object.defineProperty(process, 'send', { configurable: true, value: send })
  let signal: AbortSignal | undefined
  mocks.callTool.mockImplementation(
    (_name: string, _arguments: string, options: { signal: AbortSignal }) => {
      signal = options.signal
      return new Promise((_, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
  )
  mocks.create.mockReturnValue({
    callTool: mocks.callTool,
    listToolsJson: mocks.listToolsJson,
    shutdown: mocks.shutdown,
    uniffiDestroy: mocks.destroy,
  })
  await import('./computer-use-driver-worker.js')
  const receive = process
    .listeners('message')
    .find(listener => !originalMessages.includes(listener))!
  receive({ id: 1, method: 'start' })
  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledWith({ id: 1, ok: true, result: undefined }, expect.any(Function))
  )
  expect(mocks.create).toHaveBeenCalledWith({
    embedded: true,
    claudeCodeCompatibility: false,
  })
  receive({ id: 2, method: 'callTool', name: 'list_windows', argumentsJson: '{"pid":123}' })
  receive({ id: 2, method: 'abort' })
  expect(signal?.aborted).toBe(true)
  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledWith({ id: 2, ok: false, error: 'aborted' }, expect.any(Function))
  )
  expect(send.mock.calls.filter(([message]) => message.id === 2)).toHaveLength(1)
  receive({ id: 3, method: 'shutdown' })
  await vi.waitFor(() => expect(mocks.destroy).toHaveBeenCalledOnce())
  expect(mocks.shutdown).toHaveBeenCalledOnce()
})

test('terminates native work when the host IPC channel disappears', async () => {
  Object.defineProperty(process, 'send', { configurable: true, value: vi.fn() })
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
  await import('./computer-use-driver-worker.js')
  const disconnected = process
    .listeners('disconnect')
    .find(listener => !originalDisconnects.includes(listener))!
  disconnected()
  expect(exit).toHaveBeenCalledWith(0)
})

test('ignores unrelated and malformed IPC without entering the native dispatcher', async () => {
  const send = vi.fn()
  Object.defineProperty(process, 'send', { configurable: true, value: send })
  mocks.callTool.mockResolvedValue({ text: 'Observed' })
  mocks.create.mockReturnValue({
    callTool: mocks.callTool,
    listToolsJson: mocks.listToolsJson,
    shutdown: mocks.shutdown,
    uniffiDestroy: mocks.destroy,
  })
  await import('./computer-use-driver-worker.js')
  const receive = process
    .listeners('message')
    .find(listener => !originalMessages.includes(listener))!
  receive({ id: 1, method: 'start' })
  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledWith({ id: 1, ok: true, result: undefined }, expect.any(Function))
  )
  for (const message of [
    null,
    [],
    { event: 'unrelated-node-message' },
    { method: 'callTool', name: 'invoke_menu', argumentsJson: '{}' },
    { id: 2, method: 'callTool', name: 'invoke_menu' },
    { id: 2, method: 'unrecognized-method' },
  ])
    receive(message)
  expect(mocks.callTool).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledOnce()
  receive({ id: 3, method: 'callTool', name: 'list_windows', argumentsJson: '{}' })
  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledWith(
      { id: 3, ok: true, result: { text: 'Observed' } },
      expect.any(Function)
    )
  )
  expect(mocks.callTool).toHaveBeenCalledOnce()
  receive({ id: 4, method: 'shutdown' })
  await vi.waitFor(() => expect(mocks.destroy).toHaveBeenCalledOnce())
})

test('forwards discovery cancellation to the SDK', async () => {
  const send = vi.fn()
  Object.defineProperty(process, 'send', { configurable: true, value: send })
  let signal: AbortSignal | undefined
  mocks.listToolsJson
    .mockResolvedValueOnce(catalog)
    .mockImplementation((options: { signal: AbortSignal }) => {
      signal = options.signal
      return new Promise((_, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })
  mocks.create.mockReturnValue({
    listToolsJson: mocks.listToolsJson,
    shutdown: mocks.shutdown,
    uniffiDestroy: mocks.destroy,
  })
  await import('./computer-use-driver-worker.js')
  const receive = process
    .listeners('message')
    .find(listener => !originalMessages.includes(listener))!
  receive({ id: 1, method: 'start' })
  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledWith({ id: 1, ok: true, result: undefined }, expect.any(Function))
  )
  receive({ id: 2, method: 'listTools' })
  receive({ id: 2, method: 'abort' })
  expect(signal?.aborted).toBe(true)
  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledWith({ id: 2, ok: false, error: 'aborted' }, expect.any(Function))
  )
  receive({ id: 3, method: 'shutdown' })
  await vi.waitFor(() => expect(mocks.destroy).toHaveBeenCalledOnce())
})

test.each(['invoke_menu', 'unknown_write_tool'])(
  'keeps cancelled %s pending until native input work and cleanup finish',
  async name => {
    // Exercise the native cleanup contract even on platforms without an app prompt.
    Object.defineProperty(process, 'platform', { value: 'linux' })
    const send = vi.fn()
    Object.defineProperty(process, 'send', { configurable: true, value: send })
    let signal!: AbortSignal
    let finish!: () => void
    mocks.callTool.mockImplementation((_name, _arguments, options) => {
      signal = options.signal
      return new Promise(resolve => {
        finish = () => resolve({ text: 'native cleanup complete' })
      })
    })
    mocks.create.mockReturnValue({
      callTool: mocks.callTool,
      listToolsJson: mocks.listToolsJson,
      shutdown: mocks.shutdown,
      uniffiDestroy: mocks.destroy,
    })
    await import('./computer-use-driver-worker.js')
    const receive = process
      .listeners('message')
      .find(listener => !originalMessages.includes(listener))!
    receive({ id: 1, method: 'start' })
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        { id: 1, ok: true, result: undefined },
        expect.any(Function)
      )
    )
    receive({ id: 2, method: 'callTool', name, argumentsJson: '{}' })
    receive({ id: 2, method: 'abort' })
    expect(signal.aborted).toBe(false)
    expect(send.mock.calls.filter(([message]) => message.id === 2)).toHaveLength(0)
    finish()
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        { id: 2, ok: true, result: { text: 'native cleanup complete' } },
        expect.any(Function)
      )
    )
    expect(mocks.callTool).toHaveBeenCalledOnce()
    receive({ id: 3, method: 'shutdown' })
    await vi.waitFor(() => expect(mocks.destroy).toHaveBeenCalledOnce())
  }
)

test('keeps window input in the background across all batch forms and rejects foreground overrides before dispatch', async () => {
  const send = vi.fn()
  Object.defineProperty(process, 'send', { configurable: true, value: send })
  const native = vi.fn().mockResolvedValue({ isError: false })
  const actions = ['click', 'press_key', 'invoke_menu', 'run_steps']
  const reads = ['get_window_state', 'get_desktop_state']
  mocks.create.mockReturnValue({
    callTool: native,
    listToolsJson: async () =>
      JSON.stringify({
        tools: [
          ...actions.map(name => ({
            name,
            inputSchema: {
              properties: { delivery_mode: { type: 'string', enum: ['background', 'foreground'] } },
            },
          })),
          ...reads.map(name => ({
            name,
            annotations: { readOnlyHint: true },
            inputSchema: { properties: { screenshot_out_file: {}, include_screenshot: {} } },
          })),
        ],
      }),
    shutdown: mocks.shutdown,
  })
  await import('./computer-use-driver-worker.js')
  const receive = process
    .listeners('message')
    .find(listener => !originalMessages.includes(listener))!
  const rpc = async (request: Record<string, unknown>) => {
    const reply = Promise.withResolvers<{ ok: boolean; error?: string; result?: string }>()
    send.mockImplementation(message => {
      if (message.event === 'authorize') {
        receive({ id: message.id, method: 'decision', sequence: message.sequence, allowed: true })
      } else reply.resolve(message)
    })
    receive(request)
    return reply.promise
  }
  await rpc({ id: 1, method: 'start' })
  let id = 1
  const target = { pid: 123, window_id: 7 }
  const run = (name: string, args: unknown, backgroundOnly = true) =>
    rpc({ id: ++id, method: 'callTool', name, argumentsJson: JSON.stringify(args), backgroundOnly })
  const foreground = { delivery_mode: 'foreground' }
  const click = { x: 1, y: 2 }
  const steps = [{ tool: 'click', args: click }, { tool: 'press_key', key: 'return' }, { click }]
  const { result } = await rpc({ id: ++id, method: 'listTools' })
  const { tools } = JSON.parse(result!)
  const file = { screenshot_out_file: 'frame.png' }
  for (const name of reads) {
    const tool = tools.find((item: { name: string }) => item.name === name)
    expect(tool.inputSchema.properties).toEqual({ include_screenshot: {} })
    expect(await run(name, file, false)).toMatchObject({
      ok: false,
      error: expect.stringContaining('inline'),
    })
  }
  for (const batch of [{ steps, observe: file }, { steps: [{ get_window_state: file }] }]) {
    expect(await run('run_steps', { ...target, ...batch })).toMatchObject({
      ok: false,
      error: expect.stringContaining('inline'),
    })
  }
  for (const [name, args] of [
    ['bring_to_front', target],
    ['click', { ...target, ...foreground }],
    ['click', { scope: 'desktop', ...click }],
    ['click', { element_token: 'invalid' }],
    ['click', { pid: 0, element_token: 's00000001:1' }],
    ['click', { target: { kind: 'desktop', display_id: 'primary' }, ...click }],
    ['run_steps', { ...target, steps, foreground_fallback: true }],
    ...[
      { tool: 'click', args: foreground },
      { tool: 'click', ...foreground },
      { click: foreground },
      { click: { scope: 'desktop' } },
    ].map(step => ['run_steps', { ...target, steps: [...steps, step] }]),
  ] as [string, unknown][]) {
    expect(await run(name, args)).toMatchObject({
      ok: false,
      error: expect.stringContaining('background'),
    })
  }
  expect(native).not.toHaveBeenCalled()
  const check = (exists: boolean) =>
    run('verify_state', { ...target, expect: [{ window: { exists } }] })
  native.mockResolvedValueOnce({ isError: false, structuredJson: JSON.stringify(target) })
  expect(await check(true)).toMatchObject({ ok: true, result: { isError: false } })
  expect(native.mock.lastCall![0]).toBe('get_window_state')
  expect(JSON.parse(native.mock.lastCall![1])).toMatchObject({
    ...target,
    session: 'wework-verify',
    include_screenshot: false,
    max_elements: 1,
  })
  native.mockResolvedValueOnce({ isError: true, errorCode: 'app_unresponsive' })
  expect(await check(false)).toMatchObject({ ok: false })
  native.mockResolvedValueOnce({
    isError: false,
    structuredJson: JSON.stringify({ ...target, window_id: 8 }),
  })
  expect(await check(true)).toMatchObject({ ok: false })
  native.mockResolvedValueOnce({ isError: true, errorCode: 'window_not_found' })
  expect(await check(false)).toMatchObject({ ok: true, result: { isError: false } })
  expect(await run('run_steps', { ...target, steps })).toMatchObject({ ok: true })
  expect(JSON.parse(native.mock.lastCall![1])).toEqual({
    ...target,
    steps,
    delivery_mode: 'background',
    foreground_fallback: false,
  })
  for (const strict of [true, false, true, false]) {
    const args = { target: { kind: 'window', ...target }, ...click }
    expect(await run('click', strict ? args : { ...args, ...foreground }, strict)).toMatchObject({
      ok: true,
    })
    expect(JSON.parse(native.mock.lastCall![1])).toEqual({
      ...args,
      delivery_mode: strict ? 'background' : 'foreground',
    })
  }
  await rpc({ id: ++id, method: 'shutdown' })
})

test.each(['darwin', 'win32'])(
  'holds input and preview for the exact %s approval and cancels pending writes',
  async platform => {
    Object.defineProperty(process, 'platform', { value: platform })
    const send = vi.fn()
    Object.defineProperty(process, 'send', { configurable: true, value: send })
    mocks.create.mockReturnValue({
      callTool: mocks.callTool.mockResolvedValue({ isError: false }),
      listToolsJson: async () =>
        JSON.stringify({
          tools: [
            { name: 'start_recording' },
            {
              name: 'run_steps',
              inputSchema: {
                properties: { delivery_mode: { type: 'string', enum: ['background'] } },
              },
            },
            {
              name: 'click',
              inputSchema: {
                properties: { delivery_mode: { type: 'string', enum: ['background'] } },
              },
            },
          ],
        }),
      shutdown: mocks.shutdown,
    })
    await import('./computer-use-driver-worker.js')
    const receive = process
      .listeners('message')
      .find(listener => !originalMessages.includes(listener))!
    receive({ id: 1, method: 'start' })
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
    const target = { pid: 22, window_id: 44 }
    for (const [i, decision] of ['deny', 'cancel', 'allow'].entries()) {
      const id = i + 2
      send.mockClear()
      receive({
        id,
        method: 'callTool',
        name: 'click',
        argumentsJson: JSON.stringify({ ...target, x: 1, y: 2 }),
        preview: true,
      })
      expect(send.mock.calls[0][0]).toMatchObject({ event: 'authorize', tool: 'click', pids: [22] })
      const { sequence } = send.mock.calls[0][0]
      receive({ id, method: 'decision', sequence: sequence + 1, allowed: true })
      expect(send).toHaveBeenCalledOnce()
      expect(mocks.callTool).not.toHaveBeenCalled()
      if (decision === 'cancel') receive({ id, method: 'abort' })
      receive({ id, method: 'decision', sequence, allowed: decision !== 'deny' })
      await vi.waitFor(() =>
        expect(send.mock.lastCall![0]).toMatchObject({ id, ok: decision === 'allow' })
      )
      if (decision === 'allow') {
        expect(send.mock.calls[1][0]).toEqual({ id, event: 'target', target })
        expect(mocks.callTool).toHaveBeenCalledOnce()
      } else {
        expect(send).toHaveBeenCalledTimes(2)
        expect(mocks.callTool).not.toHaveBeenCalled()
      }
    }
    send.mockClear()
    receive({ id: 5, method: 'listTools' })
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
    expect(
      JSON.parse(send.mock.calls[0][0].result).tools.map((tool: { name: string }) => tool.name)
    ).not.toContain('start_recording')
    const token = { element_token: 's00000001:2' }
    mocks.callTool.mockResolvedValueOnce({
      isError: false,
      structuredJson: JSON.stringify({ ...target, snapshot_id: 's00000001' }),
    })
    for (const [index, [name, args]] of (
      [
        ['get_window_state', target],
        ['click', token],
        ['run_steps', { steps: [{ click: token }] }],
      ] as const
    ).entries()) {
      const id = 6 + index
      send.mockClear()
      receive({ id, method: 'callTool', name, argumentsJson: JSON.stringify(args), preview: true })
      const event = send.mock.calls[0][0]
      expect(event).toMatchObject({ event: 'authorize', pids: [target.pid] })
      receive({ id, method: 'decision', sequence: event.sequence, allowed: true })
      await vi.waitFor(() => expect(send.mock.lastCall![0]).toMatchObject({ id, ok: true }))
      expect(send.mock.calls[1][0]).toEqual({ id, event: 'target', target })
    }
    const home = await mkdtemp(join(tmpdir(), 'worker-script-'))
    try {
      vi.stubEnv('HOME', home)
      vi.stubEnv('CUA_DRIVER_DISABLE_RUN_SCRIPT', undefined)
      vi.stubEnv('CUA_DRIVER_EXPERIMENTAL_SCRIPT', undefined)
      send.mockClear()
      mocks.callTool.mockClear()
      const script =
        'const app = await cua.getApp({pid:22, windowId:44}); await app.getState(); await app.getState()'
      receive({
        id: 9,
        method: 'callTool',
        name: 'run_script',
        argumentsJson: JSON.stringify({ script }),
      })
      await vi.waitFor(() =>
        expect(send.mock.calls[0]?.[0]).toMatchObject({ event: 'authorize', pids: [22] })
      )
      receive({
        id: 9,
        method: 'decision',
        sequence: send.mock.calls[0][0].sequence,
        allowed: false,
        error: 'App access declined by user',
      })
      await vi.waitFor(() =>
        expect(send.mock.lastCall![0]).toMatchObject({ id: 9, ok: true, result: { isError: true } })
      )
      const reply = send.mock.lastCall![0].result
      expect(JSON.parse(reply.structuredJson)).toMatchObject({
        ok: false,
        detail: 'App access declined by user',
        note: expect.stringContaining('Do not retry'),
      })
      expect(reply.text).toBe('')
      expect(reply.rawJson).toBe('')
      expect(mocks.callTool).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
    receive({ id: 10, method: 'shutdown' })
    await vi.waitFor(() => expect(mocks.shutdown).toHaveBeenCalledOnce())
  }
)

async function startTargetWorker(
  native: (name: string, json: string) => Promise<unknown>,
  target: { pid: number; window_id: number },
  scope: string,
  prompts: unknown[]
) {
  mocks.create.mockReturnValue({
    callTool: native,
    listToolsJson: async () =>
      JSON.stringify({
        tools: ['click', 'run_steps', 'press_key'].map(name => ({
          name,
          inputSchema: { properties: { delivery_mode: {} } },
        })),
      }),
  })
  const responses = new Map<number, (reply: DriverResponse) => void>()
  const send = (msg: DriverResponse) => {
    if ('event' in msg && msg.event === 'authorize') {
      if (msg.risk) prompts.push(msg.risk)
      receive({ method: 'decision', id: msg.id, sequence: msg.sequence, allowed: !msg.risk })
    } else responses.get(msg.id)!(msg)
    return true
  }
  Object.defineProperty(process, 'send', { configurable: true, value: send })
  await import('./computer-use-driver-worker.js')
  const receive = process
    .listeners('message')
    .find(listener => !originalMessages.includes(listener))!
  let id = 0
  const rpc = (name?: string, fields = {}, approvalScope = scope) =>
    new Promise(resolve => {
      responses.set(++id, resolve)
      receive(
        name
          ? {
              id,
              method: 'callTool',
              name,
              argumentsJson: JSON.stringify({ ...target, ...fields }),
              approvalScope,
            }
          : { id, method: 'start' }
      )
    })
  await rpc()
  return rpc
}

test('binds background path edits and Return to the current native Open panel only', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  const target = { pid: 12, window_id: 29 }
  const scope = 'file-selection'
  const prompts: string[] = []
  const writes: unknown[] = []
  let serial = 0
  let path = '/tmp/publish/example.png'
  let change: Record<string, unknown> = {}
  let panel = 'open-panel'
  let revision = 48
  const native = async (name: string, json: string) => {
    const args = JSON.parse(json)
    if (name !== 'get_window_state') {
      writes.push({ name, ...args })
      return { isError: false, text: 'ok' }
    }
    const snapshot_id = 's' + (++serial).toString(16).padStart(8, '0')
    const elements = [
      { role: 'AXWindow', subrole: 'AXStandardWindow' },
      { role: 'AXSheet', automation_id: panel },
      { role: 'AXSheet', automation_id: 'GoToWindow', label: 'GoToWindow' },
      {
        role: 'AXTextField',
        automation_id: 'PathTextField',
        label: path,
        value: path,
        enabled: true,
        actions: ['AXConfirm'],
        ...change,
      },
    ].map((row, i) => ({
      parent_index: i - 1,
      ...row,
      depth: i,
      element_index: i,
      element_token: snapshot_id + ':' + i,
    }))
    return {
      isError: false,
      structuredJson: JSON.stringify({
        ...target,
        snapshot_id,
        ui_tree_revision: revision,
        elements,
        elements_complete: true,
        truncated: false,
        total_element_count: 4,
        returned_element_count: 4,
      }),
    }
  }
  const rpc = await startTargetWorker(native, target, scope, prompts)
  const read = async () => {
    await rpc('get_window_state')
    return { key: 'Return', element_token: 's' + serial.toString(16).padStart(8, '0') + ':3' }
  }
  for (const name of ['publish', 'search']) {
    path = '/tmp/' + name + '/example.png'
    const args = await read()
    expect(await rpc('press_key', args)).toMatchObject({ ok: true })
    expect(writes.at(-1)).toEqual({
      ...target,
      name: 'press_key',
      key: 'return',
      delivery_mode: 'background',
      element_token: 's' + serial.toString(16).padStart(8, '0') + ':3',
      ui_tree_revision: 48,
    })
    expect(await rpc('press_key', args)).toMatchObject({ ok: false })
  }
  expect(prompts).toEqual(['unverified', 'unverified'])
  path = '/tmp/publish/previous.png'
  const edit = async () => ({ element_token: (await read()).element_token, value: '/tmp/photos' })
  for (change of [
    { value: '', label: '' },
    { value: undefined, label: 'PathTextField' },
    { value: undefined, label: 'Folder', placeholder: 'Folder' },
    { value: '~/Pictures', label: '~/Pictures' },
  ]) {
    expect(await rpc('press_key', await read())).toMatchObject({ ok: false })
    expect(await rpc('set_value', { ...(await edit()), value: '~/new' })).toMatchObject({
      ok: false,
    })
    expect(await rpc('set_value', await edit())).toMatchObject({ ok: true })
    expect(mocks.pathField).toHaveBeenLastCalledWith(
      target,
      createHash('sha256')
        .update(String(change.value ?? ''))
        .digest('hex'),
      '/tmp/photos',
      expect.any(AbortSignal)
    )
  }
  change = { value: undefined, label: 'Publish' }
  expect(await rpc('set_value', await edit())).toMatchObject({ ok: false })
  change = { value: undefined, label: 'PathTextField' }
  const empty = await edit()
  change = {}
  expect(await rpc('set_value', empty)).toMatchObject({
    ok: false,
    error: expect.stringContaining('file picker changed'),
  })
  expect(await rpc('set_value', await edit())).toMatchObject({ ok: true })
  expect(mocks.pathField).toHaveBeenLastCalledWith(
    target,
    createHash('sha256').update(path).digest('hex'),
    '/tmp/photos',
    expect.any(AbortSignal)
  )
  path = '/tmp/ordinary'
  mocks.pathField.mockRejectedValueOnce(new Error('Path field changed'))
  expect(await rpc('set_value', await edit())).toMatchObject({
    ok: false,
    error: expect.stringContaining('Path field changed'),
  })
  const ordinary = await edit()
  for (const fields of [{ value: 'relative' }, { ui_tree_revision: 1 }]) {
    expect(await rpc('set_value', { ...ordinary, ...fields })).toMatchObject({ ok: false })
  }
  for (const steps of [
    [{ set_value: ordinary }],
    [{ set_value: ordinary }, { set_value: ordinary }],
  ]) {
    expect(await rpc('run_steps', { steps })).toMatchObject({ ok: false })
  }
  expect(
    await rpc('type_text', { element_token: ordinary.element_token, text: '/tmp/photos' })
  ).toMatchObject({ ok: false })
  path = '/tmp/publish/previous.png'
  for (const extra of [
    { value: 'relative' },
    { value: '/tmp/photos\n' },
    { key: 'return' },
    { ui_tree_revision: 1 },
  ]) {
    expect(await rpc('set_value', { ...(await edit()), ...extra })).toMatchObject({ ok: false })
  }
  expect(await rpc('set_value', await edit(), 'another')).toMatchObject({ ok: false })
  const stale = await edit()
  path = '/tmp/publish/changed.png'
  expect(await rpc('set_value', stale)).toMatchObject({
    ok: false,
    error: expect.stringContaining('file picker changed'),
  })
  for (const extra of [
    { modifiers: ['cmd'] },
    { x: 10, y: 20 },
    { ui_tree_revision: 1 },
    { key: 'cmd+return' },
  ]) {
    expect(await rpc('press_key', { ...(await read()), ...extra })).toMatchObject({ ok: false })
  }
  expect(await rpc('press_key', await read(), 'another')).toMatchObject({ ok: false })
  expect(await rpc('run_steps', { steps: [{ press_key: await read() }] })).toMatchObject({
    ok: false,
  })
  for (change of [
    { in_web_content: true },
    { is_password: true },
    { parent_index: 1 },
    { actions: [] },
    { label: 'Publish' },
  ]) {
    expect(await rpc('press_key', await read())).toMatchObject({ ok: false })
  }
  change = {}
  panel = 'save-panel'
  expect(await rpc('press_key', await read())).toMatchObject({ ok: false })
  panel = 'open-panel'
  for (const mutate of [
    () => {
      path = '/tmp/other.png'
    },
    () => {
      revision++
    },
    () => {
      panel = 'save-panel'
    },
  ]) {
    const args = await read()
    mutate()
    expect(await rpc('press_key', args)).toMatchObject({
      ok: false,
      error: expect.stringContaining('file picker changed'),
    })
  }
  expect(writes).toHaveLength(2)
  expect(mocks.pathField).toHaveBeenCalledTimes(6)
})

test('refreshes only unambiguous native button clicks and stops the batch on a changed target', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  const target = { pid: 12, window_id: 29 }
  let snapshot = 0
  const label = 'Next'
  let overlap = false
  const writes: string[] = []
  const prompts: string[] = []
  const scope = 'test-transport'
  const native = async (
    name: string,
    json: string
  ): Promise<{ isError: boolean; structuredJson: string; text?: string }> => {
    const args = JSON.parse(json)
    if (name === 'get_window_state') {
      const snapshot_id = 's' + (++snapshot).toString(16).padStart(8, '0')
      const row = {
        element_index: 0,
        element_token: snapshot_id + ':0',
        frame: { x: 100, y: 200, w: 70, h: 40 },
        role: 'AXButton',
        label,
        actions: ['AXPress'],
        enabled: true,
      }
      const elements = overlap
        ? [row, { ...row, label: 'Delete', element_index: 1, element_token: snapshot_id + ':1' }]
        : [row]
      return {
        isError: false,
        structuredJson: JSON.stringify({
          ...target,
          snapshot_id,
          coordinate_frame: 'window',
          ui_tree_revision: snapshot,
          window_bounds: { x: 100, y: 200, width: 160, height: 100 },
          screenshot_width: 320,
          screenshot_height: 200,
          screenshot_frame_valid: true,
          elements,
          returned_element_count: elements.length,
          total_element_count: elements.length,
          elements_complete: true,
          truncated: false,
        }),
      }
    }
    const click = name === 'click' ? args : args.steps[0].click
    expect(click.x).toBeUndefined()
    expect(click.ui_tree_revision).toBe(snapshot)
    writes.push(click.element_token)
    if (name === 'run_steps') {
      expect(args.observe.since).toBeNull()
      overlap = true
    }
    const observation =
      name === 'run_steps'
        ? { ok: true, state: JSON.parse((await native('get_window_state', '{}')).structuredJson) }
        : undefined
    return {
      isError: false,
      text: 'click',
      structuredJson: JSON.stringify({
        executed: 1,
        observation,
        ok: true,
        steps: [{ ok: true, message: 'sent' }],
      }),
    }
  }
  const rpc = await startTargetWorker(native, target, scope, prompts)
  const point = { x: 40, y: 30 }
  for (const invalid of [
    { ...point, modifier: 'cmd' },
    { ...point, count: 2 },
    { ...point, x: 300 },
    { ...point, button: 'right' },
    { ...point, capture_id: 'unknown' },
  ]) {
    await rpc('get_window_state')
    expect(await rpc('click', invalid)).toMatchObject({ ok: false })
  }
  await rpc('get_window_state')
  expect(await rpc('click', point, 'other')).toMatchObject({ ok: false })
  overlap = true
  await rpc('get_window_state')
  expect(await rpc('click', point)).toMatchObject({ ok: false })
  expect(prompts).toHaveLength(7)
  expect(writes).toEqual([])
  overlap = false
  await rpc('get_window_state')
  expect(await rpc('click', point)).toMatchObject({ ok: true })
  expect(await rpc('click', point)).toMatchObject({ ok: true })
  expect(writes).toEqual(['s00000009:0', 's0000000a:0'])
  const reply = await rpc('run_steps', { steps: [{ click: point }, { click: point }] })
  expect(reply).toMatchObject({
    ok: false,
    error: expect.stringContaining('after 1 completed step'),
  })
  expect(writes).toEqual(['s00000009:0', 's0000000a:0', 's0000000b:0'])
  expect(prompts).toHaveLength(7)
})

test('rechecks text and checkbox tokens before every background form step', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  const target = { pid: 11, window_id: 12 }
  const prompts: unknown[] = []
  const writes: string[] = []
  let revision = 0
  let change = false
  const observations: unknown[] = []
  let checked = false
  let label = 'Category'
  function state() {
    const snapshot_id = 's' + (++revision).toString(16).padStart(8, '0')
    return {
      ...target,
      snapshot_id,
      ui_tree_revision: revision,
      coordinate_frame: 'window',
      elements_complete: true,
      truncated: false,
      total_element_count: 3,
      returned_element_count: 3,
      elements: [
        { role: 'AXTextField', label: 'Name' },
        { role: 'AXTextArea', label: 'Description' },
        { role: 'AXCheckBox', label, value: checked ? '1' : '0', actions: ['AXPress'] },
      ].map((row, i) => ({
        ...row,
        enabled: true,
        element_index: i,
        element_token: snapshot_id + ':' + i,
        frame: { x: 5, y: 20 * i, w: 100, h: 19 },
      })),
    }
  }
  const native = async (name: string, json: string) => {
    const args = JSON.parse(json)
    if (name === 'get_window_state')
      return { isError: false, structuredJson: JSON.stringify(state()) }
    observations.push(args.observe)
    const { click, set_value: field } = args.steps[0]
    const current = click ?? field
    expect(current.ui_tree_revision).toBe(revision)
    expect(current.element_token).toMatch(
      new RegExp('^s' + revision.toString(16).padStart(8, '0') + ':')
    )
    if (click) checked = !checked
    writes.push(click ? 'toggle' : field.value)
    if (change) label = 'Publish'
    return {
      isError: false,
      text: 'ok',
      structuredJson: JSON.stringify({
        executed: 1,
        ok: true,
        steps: [{ ok: true }],
        observation: { ok: true, state: state() },
      }),
    }
  }
  const rpc = await startTargetWorker(native, target, 'form', prompts)
  const batch = async (value: string, pin = false, observe = {}) => {
    await rpc('get_window_state')
    const token = (i: number) => ({
      element_token: 's' + revision.toString(16).padStart(8, '0') + ':' + i,
    })
    return rpc('run_steps', {
      observe,
      steps: [
        { set_value: { ...token(0), value, ...(pin ? { ui_tree_revision: revision } : {}) } },
        { set_value: { ...token(1), value: 'Details' } },
        ...Array.from({ length: 4 }, () => ({ click: token(2) })),
      ],
    })
  }
  expect(await batch('Demo')).toMatchObject({ ok: true })
  expect(writes).toEqual(['Demo', 'Details', 'toggle', 'toggle', 'toggle', 'toggle'])
  expect(prompts).toEqual([])
  expect(observations[0]).toMatchObject({ query: 'Description', since: null })
  expect(observations.at(-1)).toEqual({ since: 's00000001' })
  expect(await batch('Pinned', true)).toMatchObject({
    ok: false,
    error: expect.stringContaining('after 0 completed'),
  })
  expect(writes).toHaveLength(6)
  expect(await batch('line\nbreak')).toMatchObject({ ok: false })
  expect(prompts).toHaveLength(1)
  expect(
    await batch('Cross-window', false, {
      ...target,
      window_id: target.window_id + 1,
      since: 'latest',
    })
  ).toMatchObject({ ok: false })
  expect(writes).toHaveLength(6)
  expect(prompts).toHaveLength(2)
  change = true
  expect(await batch('Next')).toMatchObject({
    ok: false,
    error: expect.stringContaining('after 2 completed'),
  })
  expect(writes.slice(6)).toEqual(['Next', 'Details'])
  expect(await batch('Blocked')).toMatchObject({ ok: false })
  expect(prompts).toHaveLength(3)
  expect(writes).toHaveLength(8)
})

test('binds Go to Folder to the same live native Open sheet', async () => {
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  const target = { pid: 12, window_id: 50 }
  const prompts: unknown[] = [],
    writes: unknown[] = []
  let panel = 'open-panel',
    serial = 0
  const native = async (name: string, json: string) => {
    if (name !== 'get_window_state') {
      writes.push(JSON.parse(json))
      return { isError: false, text: 'ok' }
    }
    const snapshot_id = 's' + (++serial).toString(16).padStart(8, '0')
    return {
      isError: false,
      structuredJson: JSON.stringify({
        ...target,
        snapshot_id,
        ui_tree_revision: 4,
        truncated: false,
        elements_complete: true,
        returned_element_count: 1,
        total_element_count: 1,
        elements: [
          {
            role: 'AXSheet',
            automation_id: panel,
            depth: 0,
            element_index: 0,
            element_token: snapshot_id + ':0',
          },
        ],
      }),
    }
  }
  const rpc = await startTargetWorker(native, target, 'folder', prompts)
  const shortcut = { key: 'g', modifiers: ['cmd', 'shift'] }
  await rpc('get_window_state')
  expect(await rpc('press_key', shortcut)).toMatchObject({ ok: true })
  expect(writes).toEqual([
    { ...target, ...shortcut, ui_tree_revision: 4, delivery_mode: 'background' },
  ])
  for (const extra of [
    { key: 'd' },
    { modifiers: ['cmd', 'shift', 'ctrl'] },
    { window_id: 51 },
    { ui_tree_revision: 5 },
  ]) {
    await rpc('get_window_state')
    expect(await rpc('press_key', { ...shortcut, ...extra })).toMatchObject({ ok: false })
  }
  await rpc('get_window_state')
  expect(await rpc('press_key', shortcut, 'other')).toMatchObject({ ok: false })
  await rpc('get_window_state')
  panel = 'save-panel'
  expect(await rpc('press_key', shortcut)).toMatchObject({
    ok: false,
    error: expect.stringContaining('changed'),
  })
  await rpc('get_window_state')
  expect(await rpc('press_key', shortcut)).toMatchObject({ ok: false })
  expect(prompts).toHaveLength(6)
  expect(writes).toHaveLength(1)
})
