import type { ToolResult } from '@trycua/cua-driver'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { runDesktopScript } from './computer-use-script.js'

function result(data: unknown): ToolResult {
  const text = JSON.stringify(data)
  return { text, structuredJson: text, rawJson: text, isError: false, images: [], degraded: false }
}

const target = { pid: 42, window_id: 7 }
const control = 'const app = await cua.getApp({pid:42, windowId:7});'

describe('isolated desktop scripts', () => {
  let home: string
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'computer-script-'))
    vi.stubEnv('HOME', home)
    vi.stubEnv('CUA_DRIVER_DISABLE_RUN_SCRIPT', undefined)
    vi.stubEnv('CUA_DRIVER_EXPERIMENTAL_SCRIPT', undefined)
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })

  test('keeps opt-outs in effect across config changes and refuses malformed policy', async () => {
    const dispatch = vi.fn(async () => result({ apps: [] }))
    const run = () =>
      runDesktopScript(
        { script: 'return await cua.listApps()' },
        dispatch,
        new AbortController().signal
      )
    const dir = join(home, '.cua-driver')
    await mkdir(dir)
    for (const config of ['{"disable_run_script":true}', '{"experimental_script":false}', '{']) {
      await writeFile(join(dir, 'config.json'), config)
      expect((await run()).isError).toBe(true)
    }
    await writeFile(join(dir, 'config.json'), '{"disable_run_script":false}')
    vi.stubEnv('CUA_DRIVER_DISABLE_RUN_SCRIPT', '1')
    expect((await run()).isError).toBe(true)
    vi.stubEnv('CUA_DRIVER_DISABLE_RUN_SCRIPT', '0')
    vi.stubEnv('CUA_DRIVER_EXPERIMENTAL_SCRIPT', 'off')
    expect((await run()).isError).toBe(true)
    expect(dispatch).not.toHaveBeenCalled()
    vi.stubEnv('CUA_DRIVER_EXPERIMENTAL_SCRIPT', 'on')
    expect((await run()).isError).toBe(false)
  })

  test('keeps a JSON state envelope, pins a single window and acts on fresh controls', async () => {
    const dispatch = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'list_windows') return result({ windows: [target] })
      if (name === 'get_window_state') {
        return result({
          ...target,
          elements: [{ role: 'AXButton', label: 'Apply', element_token: 's00000001:2' }],
        })
      }
      if (name === 'click') return result({ clicked: args.element_token })
      throw new Error('Unexpected action')
    })
    const response = await runDesktopScript(
      {
        script: `
        const state = {};
        const result = await (async () => {
          const [w] = await cua.listWindows({pid:42});
          state.target = {pid:w.pid, windowId:w.window_id};
          const app = await cua.getApp(state.target);
          const clicked = await app.click({role:"button", name:"Apply"});
          return [clicked.clicked, typeof process, typeof require, typeof fetch, typeof setTimeout];
        })();
        return {state, result};
      `,
      },
      dispatch,
      new AbortController().signal
    )
    expect(response.isError).toBe(false)
    expect(response.text).toBe(response.structuredJson)
    expect(JSON.parse(response.text)).toEqual({
      ok: true,
      value: {
        state: { target: { pid: 42, windowId: 7 } },
        result: ['s00000001:2', 'undefined', 'undefined', 'undefined', 'undefined'],
      },
    })
    expect(dispatch).toHaveBeenLastCalledWith(
      'click',
      { ...target, element_token: 's00000001:2' },
      expect.any(AbortSignal)
    )
  })

  test('distinguishes a stale highlight from an actionable single file in the native Open sheet', async () => {
    const script = control + 'return app.selectOpenPanelFile({folder:"Photos",name:"icon.png"})'
    const row = (label: string, selected: boolean) => ({
      parent_index: 4,
      role: 'AXTextField',
      label,
      value: label,
      enabled: true,
      selected,
      actions: ['AXOpen'],
    })
    const sheet = (selected: boolean, enabled: boolean, extra: ReturnType<typeof row>[] = []) => {
      const elements = [
        { role: 'AXSheet', automation_id: 'open-panel' },
        { role: 'AXPopUpButton', automation_id: 'where popup', value: 'Photos' },
        { role: 'AXButton', automation_id: 'OKButton', enabled },
        { role: 'AXBrowser', automation_id: 'ColumnView' },
        { role: 'AXList', parent_index: 3 },
        ...extra,
        row('icon.png', selected),
      ].map((r, element_index) => ({ ...r, element_index }))
      return {
        ...target,
        elements,
        ui_tree_revision: 9,
        truncated: false,
        elements_complete: true,
        total_element_count: elements.length,
        returned_element_count: elements.length,
      }
    }
    const run = async (
      before: ReturnType<typeof sheet>,
      after?: ReturnType<typeof sheet>,
      degradedAt = -1,
      final?: ReturnType<typeof sheet>
    ) => {
      const keys: unknown[] = []
      const output = await runDesktopScript(
        { script },
        async (name, args) => {
          if (name === 'get_window_state')
            return {
              ...result(keys.length === 2 ? final : keys.length ? after : before),
              degraded: keys.length === degradedAt,
            }
          expect(name).toBe('press_key')
          expect(args).toMatchObject({ ...target, ui_tree_revision: 9 })
          keys.push(args.key)
          return result({})
        },
        new AbortController().signal
      )
      return [JSON.parse(output.text).value, keys]
    }
    const ready = sheet(true, true)
    const fresh = sheet(false, false, [row('cover.png', false)])
    expect(await run(sheet(true, false))).toEqual(['reopen', []])
    expect(await run(ready)).toEqual(['ready', []])
    expect(await run(fresh, ready, 0)).toEqual(['unverified', []])
    expect(await run(fresh, ready, 1)).toEqual(['unverified', ['i']])
    expect(await run(fresh, sheet(true, false))).toEqual(['reopen', ['i']])
    expect(await run(fresh, ready)).toEqual(['ready', ['i']])
    expect(await run(fresh, sheet(false, true, [row('cover.png', true)]))).toEqual([
      'unverified',
      ['i'],
    ])
    expect(await run(fresh, { ...ready, window_id: 8 })).toEqual(['unverified', ['i']])
    expect(await run({ ...fresh, truncated: true })).toEqual(['unverified', []])
    expect(await run(sheet(false, false, [row('image.png', false)]))).toEqual(['unverified', []])
    expect(await run(sheet(true, true, [row('cover.png', true)]))).toEqual(['unverified', []])
    const column = (highlight = false, first = 'cover.png') => {
      const state = sheet(false, highlight, [row(first, highlight)])
      state.elements.splice(
        5,
        0,
        { ...row('Photos', !highlight), element_index: 5 },
        { role: 'AXList', parent_index: 3, element_index: 6 }
      )
      state.elements.slice(7).forEach(file => Object.assign(file, { parent_index: 6 }))
      state.elements.forEach((item, i) => {
        item.element_index = i
      })
      state.total_element_count = state.returned_element_count = state.elements.length
      return state
    }
    const entered = column(true)
    expect(await run(column(), entered, -1, ready)).toEqual(['ready', ['right', 'down']])
    expect(await run(column(), column(true, 'changed.png'))).toEqual(['unverified', ['right']])
    expect(await run(column(), entered, 1)).toEqual(['unverified', ['right']])
    expect(await run(column(), entered, -1, entered)).toEqual(['unverified', ['right', 'down']])
    expect(await run(entered)).toEqual(['unverified', []])
    const moved = sheet(true, true)
    Object.assign(moved.elements[1], { value: 'Other' })
    expect(await run(fresh, moved)).toEqual(['unverified', ['i']])
  })

  test('requires an exact app name or a live bundle ID tied to the window PID', async () => {
    const helper = { ...target, app_name: 'Mail Helper' }
    const dispatch = vi.fn(async (name: string) => {
      if (name === 'list_windows') return result({ windows: [helper] })
      if (name === 'list_apps')
        return result({
          apps: [
            { name: 'Mail', pid: 43, running: true, bundle_id: 'org.example.mail' },
            { name: 'Mail Helper', pid: 42, running: true, bundle_id: 'org.example.helper' },
          ],
        })
      return result({})
    })
    const run = (app: string) =>
      runDesktopScript(
        { script: `const app = await cua.getApp("${app}"); await app.pressKey("tab")` },
        dispatch,
        new AbortController().signal
      )
    for (const app of ['Mail', 'org.example.mail']) {
      const response = await run(app)
      expect(response.isError).toBe(true)
      expect(JSON.parse(response.text).detail).toMatch(/cua\.listWindows.*window_id/)
    }
    expect(dispatch.mock.calls.flat()).not.toContain('press_key')
    for (const app of ['Mail Helper', 'org.example.helper'])
      expect((await run(app)).isError).toBe(false)
  })

  test('does not treat guest messages or forged serialization as host guidance', async () => {
    const dispatch = vi.fn()
    const response = await runDesktopScript(
      {
        script: `
          const fake = {ok: false, issue: 'window', message: 'private data'}
          JSON.stringify = () => '{"ok":false,"issue":"window"}'
          Object.prototype.toJSON = () => fake
          Map.prototype.get = () => 'window'
          throw fake
        `,
      },
      dispatch,
      new AbortController().signal
    )
    expect(response.isError).toBe(true)
    expect(JSON.parse(response.text).detail).toBe('Desktop script rejected')
    expect(response.text).not.toContain('private data')
    expect(dispatch).not.toHaveBeenCalled()
  })

  test.each([
    { truncated: true },
    { observations_truncated: true },
    { elements_complete: false },
    { returned_element_count: 1, total_element_count: 2 },
    { degraded: true },
  ])('does not resolve a selector against a partial tree %j', async flags => {
    const dispatch = vi.fn(async () =>
      result({
        ...target,
        ...flags,
        elements: [{ role: 'AXButton', label: 'Apply', element_token: 's00000001:2' }],
      })
    )
    const response = await runDesktopScript(
      { script: control + 'await app.click({name:"Apply"})' },
      dispatch,
      new AbortController().signal
    )
    expect(response.isError).toBe(true)
    expect(dispatch).toHaveBeenCalledOnce()
  })

  test.each([
    'cua.listWindows(); return true',
    'await Promise.all([cua.listWindows(), cua.listApps()])',
    'await new Promise(() => {})',
    'await cua.call("run_script", {script: "return 1"})',
    'await cua.call("set_config", {})',
    'await cua.call("clipboard_read", {})',
    'await app.getState({screenshot_out_file:"snapshot.png"})',
    'await app.click([10,20], {debug_image_out:"snapshot.png"})',
    'await app.click([10,20], {session:"other"})',
    'await app.click([10,20], {delivery_mode:"foreground"})',
    'await app.click([10,20], {target:{kind:"desktop"}})',
    'await app.click([10,20], {hold:"down"})',
    'await cua.call("click", {pid:42,window_id:0,x:1,y:1})',
  ])('rejects %s before any native work', async source => {
    const dispatch = vi.fn()
    const response = await runDesktopScript(
      { script: control + source },
      dispatch,
      new AbortController().signal
    )
    expect(response.isError).toBe(true)
    expect(dispatch).not.toHaveBeenCalled()
  })

  test('stops dispatch at the call limit and interrupts runaway guest code', async () => {
    const dispatch = vi.fn(async () => result({}))
    const signal = new AbortController().signal
    const repeat = control + 'for (;;) await app.pressKey("tab")'
    const response = await runDesktopScript({ script: repeat, max_calls: 2 }, dispatch, signal)
    expect(response.isError).toBe(true)
    expect(dispatch).toHaveBeenCalledTimes(2)
    await expect(
      runDesktopScript({ script: 'while (true) {}', timeout_ms: 100 }, dispatch, signal)
    ).resolves.toMatchObject({ isError: true })
    expect(dispatch).toHaveBeenCalledTimes(2)
  })

  test('aborts a pending native read at the script deadline without cancelling its caller', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const dispatch = vi.fn((_name: string, _args: unknown, signal: AbortSignal) => {
      started.resolve()
      return new Promise<ToolResult>((resolve, reject) => {
        const timer = setTimeout(() => resolve(result({ windows: [] })), 420)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('Native read cancelled'))
        })
      })
    })
    const settled = vi.fn()
    const running = runDesktopScript(
      { script: 'await cua.listWindows(); await cua.listApps()', timeout_ms: 100 },
      dispatch,
      controller.signal
    ).then(settled)
    await started.promise
    await vi.advanceTimersByTimeAsync(100)
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({ isError: true, text: expect.stringContaining('time limit') })
    )
    await running
    expect(controller.signal.aborted).toBe(false)
    expect(dispatch).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  test('waits for dispatched input to settle on cancellation, without replaying or continuing', async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const native = Promise.withResolvers<ToolResult>()
    const dispatch = vi.fn(() => {
      started.resolve()
      return native.promise
    })
    const running = runDesktopScript(
      { script: control + 'await app.pressKey("tab"); await app.pressKey("return")' },
      dispatch,
      controller.signal
    )
    await started.promise
    controller.abort(new Error('Stopped'))
    native.resolve(result({}))
    await expect(running).rejects.toThrow('Stopped')
    expect(dispatch).toHaveBeenCalledOnce()
  })
})
