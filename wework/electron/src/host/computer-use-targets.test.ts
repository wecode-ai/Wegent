import type { ToolResult } from '@trycua/cua-driver'
import { expect, test } from 'vitest'
import { prepareDesktopCall } from './computer-use-delivery.js'
import { ComputerUseTargets } from './computer-use-targets.js'

const first = { pid: 18, window_id: 12 }
const second = { pid: 19, window_id: 13 }
const token = { element_token: 's00000001:5' }
function snapshot(window = first, snapshot_id = 's00000001'): ToolResult {
  return {
    text: '',
    images: [],
    structuredJson: JSON.stringify({ ...window, snapshot_id }),
    isError: false,
    degraded: false,
    rawJson: '{}',
  }
}

test('only explicit discovery bypasses approval, regardless of a supplied pid', () => {
  const targets = new ComputerUseTargets()
  for (const name of ['list_apps', 'list_windows', 'check_permissions'])
    expect(targets.prepare(name, {}).pids).toBeUndefined()
  for (const name of ['get_desktop_state', 'launch_app', 'clipboard_read', 'browser_cdp'])
    expect(targets.prepare(name, first).pids).toEqual([])
  expect(targets.prepare('type_text', { scope: 'desktop' }).pids).toEqual([])
  expect(targets.prepare('kill_app', { pid: first.pid }).pids).toEqual([first.pid])
  expect(targets.prepare('verify_state', first).pids).toEqual([first.pid])
  expect(targets.prepare('click', { target: { kind: 'window', ...first } }).pids).toEqual([
    first.pid,
  ])
  expect(() => targets.prepare('check_permissions', { prompt: true })).toThrow()
  expect(() => targets.prepare('unknown', first)).toThrow()
  expect(() => targets.prepare('start_recording', first)).toThrow(/recording/)
  expect(() => targets.prepare('click', { ...first, target: { kind: 'desktop' } })).toThrow()
  expect(() => targets.prepare('get_window_state', { pid: first.pid })).toThrow()
})

test('only matching, successful native snapshots bind tokens, scoped to a live session and window', () => {
  const targets = new ComputerUseTargets()
  const request = { ...first, session: 'one' }
  const action = { ...token, session: 'one' }
  targets.observe('get_window_state', request, { ...snapshot(), isError: true })
  expect(() => targets.observe('get_window_state', request, snapshot(second))).toThrow()
  expect(() => targets.prepare('click', { ...action, ...first })).toThrow()
  targets.observe('get_window_state', request, snapshot())
  expect(targets.prepare('click', action)).toEqual({
    args: { ...action, ...first },
    pids: [first.pid],
    risk: 'unverified',
  })
  expect(targets.prepare('click', { ...action, pid: first.pid }).args).toEqual({
    ...action,
    ...first,
  })
  expect(() => targets.prepare('click', { ...action, pid: second.pid })).toThrow()
  expect(() => targets.prepare('click', { ...action, ...second })).toThrow()
  expect(() => targets.prepare('set_value', { ...action, session: 'two' })).toThrow()
  targets.observe('get_window_state', request, snapshot(first, 's00000002'))
  expect(() => targets.prepare('click', action)).toThrow()
  const latest = { session: 'one', element_token: 's00000002:5' }
  expect(targets.prepare('click', latest).pids).toEqual([first.pid])
  targets.observe('end_session', { session: 'one' }, snapshot())
  expect(() => targets.prepare('click', latest)).toThrow()
  targets.observe('get_window_state', first, snapshot())
  expect(() => targets.observe('get_window_state', second, snapshot(second))).toThrow()
  expect(() => targets.prepare('click', token)).toThrow()
  targets.observe('get_window_state', first, snapshot())
  expect(() =>
    targets.observe('get_window_state', first, { ...snapshot(), structuredJson: '{' })
  ).toThrow()
  expect(() => targets.prepare('click', token)).toThrow()
})

test('uses only the current native controls for approval and returns the requested tree representation', () => {
  const targets = new ComputerUseTargets()
  const native = {
    ...first,
    snapshot_id: 's00000001',
    tree_format: 'both',
    tree_markdown: '[5] AXLink "Details"',
    observations: [{ role: 'AXStaticText', label: 'Unrelated' }],
    elements: [
      { element_index: 1, role: 'AXStaticText', label: 'Description' },
      { ...token, element_index: 5, role: 'AXLink', label: 'Details' },
      { element_token: 's00000001:6', element_index: 6, role: 'AXButton', label: '发送消息' },
      {
        element_token: 's00000001:7',
        element_index: 7,
        role: 'Button',
        automation_id: 'deleteAccount',
      },
      { element_token: 's00000001:8', element_index: 8, role: 'AXButton', value: 'Pay now' },
      { element_token: 's00000001:10', element_index: 10, role: 'AXButton', label: '提交搜索' },
      ...[
        'Buy',
        'Move to Bin',
        'Clear history',
        '清除历史记录',
        '购买',
        'Ｃｏｎｆｉｒｍ',
        'Con\u200bfirm',
        'ConFirm',
        'oK',
        'YeS',
      ].map((label, i) => ({
        element_token: 's00000001:' + (13 + i),
        element_index: 13 + i,
        automation_id: 'actionButton',
        role: 'AXButton',
        label,
      })),
      {
        element_token: 's00000001:11',
        element_index: 11,
        role: 'AXButton',
        label: 'Submit search',
      },
      {
        element_token: 's00000001:9',
        element_index: 9,
        role: 'AXComboBox',
        label: '搜索',
        value: 'Delete',
      },
    ],
  }
  const result = { ...snapshot(), structuredJson: JSON.stringify(native) }
  const prepare = (name: string, args: Record<string, unknown>) => {
    targets.observe('get_window_state', first, result)
    return targets.prepare(name, args)
  }
  const markdown = targets.observe('get_window_state', first, result)!
  expect(JSON.parse(markdown.structuredJson!)).toEqual({
    ...first,
    snapshot_id: native.snapshot_id,
    tree_markdown: native.tree_markdown,
    tree_format: 'markdown',
  })
  expect(markdown.rawJson).toBe(markdown.structuredJson)
  expect(JSON.parse(result.structuredJson)).toEqual(native)
  expect(targets.prepare('click', token).risk).toBeUndefined()
  for (const [i, risk] of [
    [6, 'send'],
    [7, 'delete'],
    [8, 'payment'],
    [10, undefined],
    [11, undefined],
    [12, 'unverified'],
    [13, 'payment'],
    [14, 'delete'],
    [15, 'delete'],
    [16, 'delete'],
    [17, 'payment'],
    [18, 'unverified'],
    [19, 'unverified'],
    [20, 'unverified'],
    [21, 'unverified'],
    [22, 'unverified'],
  ] as const) {
    const action = { element_token: 's00000001:' + i, label: 'Search', name: 'Search' }
    expect(prepare('click', action).risk).toBe(risk)
  }
  const search = { element_token: 's00000001:9' }
  expect(prepare('type_text', { ...search, text: 'Example' }).risk).toBeUndefined()
  expect(prepare('set_value', { ...search, value: 'Example' }).risk).toBeUndefined()
  expect(prepare('press_key', { ...search, key: 'Return' }).risk).toBeUndefined()
  expect(prepare('press_key', { ...search, key: 'cmd+return' }).risk).toBe('send')
  expect(targets.prepare('press_key', { ...first, key: 'enter', label: 'Search' }).risk).toBe(
    'unverified'
  )
  expect(
    targets.prepare('press_key', { ...first, modifiers: ['cmd'], key: 'backspace' }).risk
  ).toBe('delete')
  expect(targets.prepare('type_text', { ...first, text: 'hello\r' }).risk).toBe('unverified')
  expect(targets.prepare('invoke_menu', { ...first, path: ['File', 'Move to Trash'] }).risk).toBe(
    'delete'
  )
  expect(prepare('click', { ...token, x: 10, y: 10 }).risk).toBe('unverified')
  expect(targets.prepare('click', { ...first, x: 10, y: 10, role: 'AXLink' }).risk).toBe(
    'unverified'
  )
  targets.observe('click', first, { ...snapshot(), isError: true })
  expect(targets.prepare('click', token).risk).toBe('unverified')
  expect(
    targets.observe('get_window_state', { ...first, tree_format: 'elements' }, result)
  ).toBeUndefined()
  expect(targets.prepare('click', token).risk).toBeUndefined()
})

test('preflights batch submissions and denies stale control evidence after interrupted work', () => {
  const targets = new ComputerUseTargets()
  const state = {
    ...first,
    snapshot_id: 's00000001',
    elements: [{ ...token, element_index: 5, role: 'AXButton', label: '确认付款' }],
  }
  const observe = () =>
    targets.observe('get_window_state', first, {
      ...snapshot(),
      structuredJson: JSON.stringify(state),
    })
  observe()
  for (const step of [
    { click: token },
    { tool: 'click', ...token },
    { tool: 'click', args: token },
  ]) {
    const prepared = targets.prepare('run_steps', { ...first, steps: [step] })
    expect(prepared.risk).toEqual([
      {
        risk: 'payment',
        pid: first.pid,
        step: { index: 1, total: 1, tool: 'click', windowId: first.window_id },
      },
    ])
    targets.observe('run_steps', prepared.args, { ...snapshot(), isError: true })
    expect(targets.prepare('click', token).risk).toBe('unverified')
    observe()
  }
  expect(
    targets.prepare('run_steps', {
      ...first,
      steps: [{ type_text: { text: 'hello' } }, { click: token }],
    }).risk
  ).toEqual([
    {
      risk: 'unverified',
      pid: first.pid,
      step: { index: 2, total: 2, tool: 'click', windowId: first.window_id },
    },
  ])
  expect(
    targets.prepare('run_steps', {
      ...first,
      steps: [
        { press_key: { key: 'cmd+return' } },
        { press_key: { ...second, key: 'cmd+delete' } },
      ],
    }).risk
  ).toEqual([
    {
      risk: 'send',
      pid: first.pid,
      step: { index: 1, total: 2, tool: 'press_key', windowId: first.window_id },
    },
    {
      risk: 'delete',
      pid: second.pid,
      step: { index: 2, total: 2, tool: 'press_key', windowId: second.window_id },
    },
  ])
  state.elements[0].element_index = 4
  observe()
  expect(targets.prepare('click', token).risk).toBe('unverified')
})

test('preflights every batch step and final observation before approving any input', () => {
  const targets = new ComputerUseTargets()
  targets.observe('get_window_state', first, snapshot())
  const batch = {
    steps: [
      { click: token },
      { tool: 'press_key', key: 'enter' },
      { tool: 'click', args: { ...second, x: 15, y: 24 } },
    ],
    observe: { pid: 20, window_id: 14 },
  }
  const prepared = prepareDesktopCall('run_steps', batch, true, new Set(), 'darwin')
  const result = targets.prepare('run_steps', prepared.args)
  expect(result.pids).toEqual([first.pid, second.pid, 20])
  expect(result.args.steps).toContainEqual({ tool: 'click', args: { ...first, ...token } })
  for (const unsafe of [
    { ...batch, ...second },
    { ...batch, observe: { pid: 19 } },
    { ...batch, steps: [...batch.steps, { click: token }] },
    { ...batch, steps: [...batch.steps, { click: { session: 'other' } }] },
    { ...batch, steps: [...batch.steps, { tool: 'click', ...first, args: second }] },
  ])
    expect(() => targets.prepare('run_steps', unsafe)).toThrow()
})

test('Windows background delivery requires both the batch and every input to declare support', () => {
  const run = (name: string, args: Record<string, unknown>, declared: string[]) =>
    prepareDesktopCall(name, args, true, new Set(declared), 'win32')
  const batch = {
    ...first,
    steps: [{ click: { x: 10, y: 12 } }, { tool: 'type_text', text: 'hello' }],
  }
  expect(() => run('set_value', first, [])).toThrow(/background/)
  expect(() => run('run_steps', batch, ['run_steps', 'click'])).toThrow(/background/)
  expect(() => run('run_steps', batch, ['click', 'type_text'])).toThrow(/background/)
  expect(run('run_steps', batch, ['run_steps', 'click', 'type_text']).args).toMatchObject({
    delivery_mode: 'background',
    foreground_fallback: false,
  })
})
