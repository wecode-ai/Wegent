import { mkdtemp, rm } from 'node:fs/promises'
import type { DriverResponse } from './computer-use-driver-protocol.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  callTool: vi.fn(),
  listToolsJson: vi.fn(),
  shutdown: vi.fn(),
  destroy: vi.fn(),
}))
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
  mocks.create.mockReturnValue({
    callTool: native,
    listToolsJson: async () =>
      JSON.stringify({
        tools: ['click', 'run_steps'].map(name => ({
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
