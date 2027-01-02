import type { ToolResult } from '@trycua/cua-driver'
import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten-core'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { exactWindow, objectArgs } from './computer-use-delivery.js'
import { toolArgumentError } from './tool-arguments.js'

export class DesktopApprovalError extends Error {}

const SCRIPT_BYTES = 64 * 1024
const MESSAGE_BYTES = 2 * 1024 * 1024
const CPU_MS = 2_000
const MAX_CALLS = 500
const MAX_MS = 90_000
const TIME_LIMIT = 'Desktop script time limit exceeded'

export const scriptTool = {
  name: 'run_script',
  description:
    'Run an async JavaScript body in isolated QuickJS. Await each call in sequence and return JSON. ' +
    'Use cua.listApps(), cua.listWindows({pid}), cua.getApp(nameOrBundleId | {pid,windowId}), ' +
    'app.getState(options), app.query({role,name,text}), app.verify({window:{exists:true}}), ' +
    'app.click(target), app.typeText(text,target?), ' +
    'app.pressKey(key), app.scroll(target,direction,amount), app.setValue(target,value) or app.drag(from,to). ' +
    'On a macOS Open sheet use app.selectOpenPanelFile({folder,name}) to select only, returning ready, reopen or unverified. ' +
    'Targets are element tokens, [x,y] or {role,name,nth?}. Use explicit IDs for ambiguous windows. ' +
    'No filesystem, network, clipboard, session changes or parallel actions.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    type: 'object',
    required: ['script'],
    additionalProperties: false,
    properties: {
      script: {
        type: 'string',
        minLength: 1,
        maxLength: SCRIPT_BYTES,
        description: `Supply an async JavaScript body up to ${SCRIPT_BYTES} UTF-8 bytes.`,
      },
      max_calls: { type: 'integer', minimum: 1, maximum: MAX_CALLS, default: 100 },
      timeout_ms: { type: 'integer', minimum: 100, maximum: MAX_MS, default: 30_000 },
    },
  },
} as const

type Fields = Record<string, unknown>
type Dispatch = (name: string, args: Fields, signal: AbortSignal) => Promise<ToolResult>

// Never forward a guest-supplied tool name, target override, session, output path,
// foreground escalation or held pointer across the isolate boundary unchecked.
const allowed = new Map<string, Set<string>>([
  ['list_apps', new Set<string>()],
  ['list_windows', new Set(['app', 'on_screen_only', 'pid'])],
  ['sleep', new Set(['ms'])],
])
const windowKeys = ['pid', 'window_id']
const targetKeys = [...windowKeys, 'element_token', 'x', 'y', 'capture_id', 'ui_tree_revision']
allowed.set(
  'get_window_state',
  new Set([
    ...windowKeys,
    'include_accessibility_tree',
    'include_screenshot',
    'max_depth',
    'max_elements',
    'max_image_dimension',
    'query',
    'since',
    'timeout_ms',
    'tree_format',
    'verbose',
    'region',
    'screenshot_format',
  ])
)
allowed.set('click', new Set([...targetKeys, 'button', 'modifier', 'count']))
allowed.set('verify_state', new Set([...windowKeys, 'expect', 'timeout_ms', 'include_screenshot']))
allowed.set('type_text', new Set([...targetKeys, 'text', 'delay_ms', 'literal']))
allowed.set('press_key', new Set([...targetKeys, 'key', 'modifiers']))
allowed.set('scroll', new Set([...targetKeys, 'direction', 'amount', 'by']))
allowed.set('set_value', new Set([...windowKeys, 'element_token', 'value', 'ui_tree_revision']))
allowed.set(
  'drag',
  new Set([...windowKeys, 'from_x', 'from_y', 'to_x', 'to_y', 'duration_ms', 'path', 'modifier'])
)

const scriptIssues = new Map([
  ['app', 'Use cua.getApp with an exact app name, bundle ID or {pid, windowId}.'],
  [
    'window',
    'Use cua.listWindows() to choose one window w. Pass cua.getApp({pid: w.pid, windowId: w.window_id}).',
  ],
  [
    'incomplete',
    'The control list is incomplete. Inspect app.getState() and use a verified current element_token.',
  ],
  ['target', 'Provide a current element token, [x,y] or a selector such as {role, name}.'],
  [
    'ambiguous',
    'Several controls matched. Inspect app.query({role, name}) and narrow the selector or specify a zero-based nth.',
  ],
  [
    'missing',
    'No control matched. Inspect app.query() for current controls and check the selector and zero-based nth.',
  ],
])

// Only the isolate sees this API. The host steps its event loop explicitly;
// no native function, live object, module loader or timer is installed in it.
// Capture intrinsics before evaluating guest code. Only the original errors have
// a code. Guest messages, prototypes and serialization hooks cannot supply one.
const bootstrap = `
((create) => {
  const issues = Object.create(null), codes = new Map()
  for (const [code, text] of ${JSON.stringify([...scriptIssues])}) {
    issues[code] = new Error(text)
    codes.set(issues[code], code)
  }
  return create(JSON.stringify, issues, codes.get.bind(codes))
})((encode, issues, codeFor) => program => {
  let pending, result, concurrent = false
  const call = (name, args = {}) => new Promise(resolve => {
    if (pending) { concurrent = true; return }
    pending = { name, args, resolve }
  })
  const listWindows = async options => {
    const data = await call('list_windows', options)
    return data.windows ?? data
  }
  const listApps = async () => {
    const data = await call('list_apps')
    return data.apps ?? data
  }
  const lower = text => String(text ?? '').toLowerCase()
  const role = text => lower(text).replace(/^ax/, '')
  const getApp = async which => {
    const ref = typeof which === 'string' ? { app: which } : which
    if (!ref || (ref.app !== undefined && (typeof ref.app !== 'string' || !ref.app)))
      throw issues.app
    const id = ref.windowId ?? ref.window_id
    let appName, title
    let pid = ref.pid, windowId = id
    if (pid == null || id == null || ref.app || ref.title) {
      if (!ref.app && !pid) throw issues.app
      const windows = await listWindows({ app: ref.app, pid })
      let matches = windows.filter(w => !w.kind && (pid == null || w.pid === pid) &&
        (id == null || w.window_id === id) && (!ref.title || w.title === ref.title))
      // list_windows matches substrings and only list_apps reports bundle IDs.
      if (ref.app && matches.some(w => w.app_name !== ref.app)) {
        const bundlePids = new Set((await listApps())
          .filter(a => a.running === true && a.pid > 0 && a.bundle_id === ref.app)
          .map(a => a.pid))
        matches = matches.filter(w => w.app_name === ref.app || bundlePids.has(w.pid))
      }
      if (matches.length !== 1) throw issues.window
      const w = matches[0]
      pid = w.pid
      windowId = w.window_id
      appName = w.app_name
      title = w.title
    }
    const send = (name, opts = {}) => call(name, { ...opts, pid, window_id: windowId })
    let snapshot
    const getState = async (opts = {}) => {
      const state = await send('get_window_state', { include_screenshot: false, ...opts })
      if (state.snapshot_id) snapshot = state.snapshot_id
      return state
    }
    const query = async (selector = {}, forAction = false) => {
      const view = await getState({ tree_format: 'elements' })
      if (forAction && (view.truncated || view.observations_truncated ||
          view.elements_complete === false || view.degraded ||
          (view.returned_element_count != null && view.total_element_count != null &&
            view.returned_element_count < view.total_element_count)))
        throw issues.incomplete
      const label = selector.name ?? selector.label
      return [...(view.elements ?? []), ...(view.observations ?? [])].filter(row =>
        (!selector.role || role(row.role) === role(selector.role)) &&
        (label == null || lower(row.label) === lower(label)) &&
        (selector.text == null || (lower(row.label) + ' ' + lower(row.value)).includes(lower(selector.text))))
    }
    const target = async t => {
      if (t == null) return {}
      if (typeof t === 'string') return { element_token: t }
      if (typeof t === 'number' && snapshot) return { element_token: snapshot + ':' + t }
      if (Array.isArray(t)) return { x: t[0], y: t[1] }
      if (t.element_token || t.x != null) return t
      if (!t.role && !t.name && !t.label && !t.text) throw issues.target
      const matches = (await query(t, true)).filter(row => row.element_token)
      if (!matches.length) throw issues.missing
      if (t.nth == null && matches.length > 1) throw issues.ambiguous
      const row = matches[t.nth ?? 0]
      if (!row) throw issues.missing
      return { element_token: row.element_token }
    }
    const act = async (name, t, opts) => send(name, { ...opts, ...await target(t) })
    const pressKey = (key, t, opts) => act('press_key', t,
      { ...opts, key: Array.isArray(key) ? key.join('+') : key })
    // Column view exposes file rows as AXTextField even though clicking one
    // tries to focus an editor. Only navigate the list, never accept the sheet.
    const selectOpenPanelFile = async ({folder, name}) => {
      if (typeof folder !== 'string' || !folder || typeof name !== 'string' || !name) return 'unverified'
      const initial = lower(name[0])
      const inspect = async entered => {
        // The native walk also counts nodes omitted from the result. Leave
        // traversal headroom for ancestor columns, still cap accepted rows below.
        const s = await getState({tree_format:'elements', max_depth:5, max_elements:4096, timeout_ms:6000})
        const rows = s.elements
        if (s.pid !== pid || s.window_id !== windowId || !Number.isSafeInteger(s.ui_tree_revision) ||
            s.degraded || s.truncated !== false || s.elements_complete !== true ||
            !Array.isArray(rows) || rows.length !== s.total_element_count ||
            rows.length !== s.returned_element_count || rows.length > 2048 ||
            rows[0]?.role !== 'AXSheet' || rows[0].automation_id !== 'open-panel') return
        let where, ok, browser, list, parent
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i]
          if (r.element_index !== i || r.in_web_content || (i && r.role === 'AXSheet') ||
              (r.role === 'AXTextField' && r.focused)) return
          if (r.automation_id === 'where popup') {
            if (where) return
            where = r
          } else if (r.automation_id === 'OKButton') {
            if (ok) return
            ok = r
          } else if (r.automation_id === 'ColumnView') {
            if (browser) return
            browser = r
          } else if (browser && r.parent_index === browser.element_index && r.role === 'AXList') {
            parent = list
            list = r
          }
        }
        if (where?.role !== 'AXPopUpButton' || where.value !== folder ||
            ok?.role !== 'AXButton' || typeof ok.enabled !== 'boolean' ||
            browser?.role !== 'AXBrowser' || !list) return
        // Type-select can be ignored while the folder, not its child column,
        // owns the selection. Enter the column before moving to the next row.
        let folderSelected = false
        let first, second, file, unique = /^[a-z0-9]$/.test(initial)
        for (const r of rows) {
          if (r.parent_index !== list.element_index) {
            if (!entered && !ok.enabled && parent && r.parent_index === parent.element_index &&
                r.selected === true && r.role === 'AXTextField' && r.value === folder && r.label === folder)
              folderSelected = true
            continue
          }
          if (!first) first = r
          else second ??= r
          if (r.label === name) {
            if (file) return
            file = r
          } else {
            if (r.selected !== false && !(entered && r === first && r.selected === true)) return
            if (lower(r.label).startsWith(initial)) unique = false
          }
        }
        if (file?.role !== 'AXTextField' || file.value !== name || file.enabled !== true ||
            !Array.isArray(file.actions) || !file.actions.includes('AXOpen')) return
        const canStep = second === file && first.role === 'AXTextField' && first.enabled === true &&
          first.value === first.label && typeof first.label === 'string' && first.label &&
          Array.isArray(first.actions) && first.actions.includes('AXOpen')
        if (entered) {
          if (!canStep || first.label !== entered || first.selected !== true ||
              file.selected !== false || !ok.enabled) return
          return {key:'down', revision:s.ui_tree_revision}
        }
        if (file.selected === true) return {status:ok.enabled ? 'ready' : 'reopen'}
        if (file.selected !== false || ok.enabled) return
        if (folderSelected && (first === file || canStep))
          return {key:'right', revision:s.ui_tree_revision, enter:canStep ? first.label : null}
        return {key:unique ? initial : first === file ? 'right' : null, revision:s.ui_tree_revision}
      }
      const before = await inspect()
      if (before?.status) return before.status
      const key = before?.key
      if (!key) return 'unverified'
      await pressKey(key, null, {ui_tree_revision:before.revision})
      if (before.enter) {
        const step = await inspect(before.enter)
        if (step?.key !== 'down') return 'unverified'
        await pressKey(step.key, null, {ui_tree_revision:step.revision})
      }
      return (await inspect())?.status ?? 'unverified'
    }
    return {
      selectOpenPanelFile, pid, windowId, name: appName, title, getState, query, pressKey, hotkey: pressKey,
      verify: (expect, opts) => send('verify_state', { ...opts, expect: Array.isArray(expect) ? expect : [expect] }),
      click: (t, opts) => act('click', t, opts),
      doubleClick: (t, opts) => act('click', t, { ...opts, count: 2 }),
      rightClick: (t, opts) => act('click', t, { ...opts, button: 'right' }),
      typeText: (text, t, opts) => act('type_text', t, { ...opts, text: String(text) }),
      setValue: (t, value, opts) => act('set_value', t, { ...opts, value: String(value) }),
      scroll: (t, direction = 'down', amount, opts) => act('scroll', t, { ...opts, direction, amount }),
      drag: ([from_x, from_y], [to_x, to_y], opts) => send('drag', { ...opts, from_x, from_y, to_x, to_y }),
    }
  }
  const cua = {
    call, getApp, listWindows, listApps, sleep: ms => call('sleep', { ms }),
  }
  Promise.resolve().then(() => program(cua)).then(
    value => { result = { __proto__: null, ok: true, value: value ?? null } },
    error => { result = { __proto__: null, ok: false, issue: codeFor(error) } }
  )
  return (reply, degraded) => {
    if (reply !== undefined) {
      const request = pending
      pending = undefined
      const data = JSON.parse(reply)
      if (degraded && data && typeof data === 'object') data.degraded = true
      request.resolve(data)
      return
    }
    if (concurrent || (pending && result)) throw Error('Await calls one at a time')
    if (result) return encode(result)
    if (pending) return encode({ __proto__: null, name: pending.name, args: pending.args })
    throw Error('Unresolved script')
  }
})
`

class ScriptError extends Error {}

// The native driver no longer checks its previous script opt-outs. Honor both
// switches and the user's config before creating a guest, even on a direct call.
async function checkScriptPermission(signal: AbortSignal) {
  const disabled = new ScriptError('Desktop scripts are disabled by Cua configuration')
  const env = process.env
  if (
    /^(1|true|yes|on)$/i.test(env.CUA_DRIVER_DISABLE_RUN_SCRIPT?.trim() ?? '') ||
    /^(0|false|no|off)$/i.test(env.CUA_DRIVER_EXPERIMENTAL_SCRIPT?.trim() ?? '')
  )
    throw disabled
  const home = env.HOME ?? env.USERPROFILE
  if (!home || !isAbsolute(home)) throw disabled
  let config: unknown
  try {
    config = JSON.parse(
      await readFile(join(home, '.cua-driver', 'config.json'), { encoding: 'utf8', signal })
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw disabled
  }
  if (
    !objectArgs(config) ||
    ('disable_run_script' in config && config.disable_run_script !== false) ||
    ('experimental_script' in config && config.experimental_script !== true)
  )
    throw disabled
}

function take(result: ReturnType<QuickJSContext['evalCode']>): QuickJSHandle {
  if (result.error) {
    result.error.dispose()
    throw new ScriptError('Invalid or stalled script. Await one desktop call at a time.')
  }
  return result.value
}

function read(vm: QuickJSContext, bridge: QuickJSHandle): Fields {
  const jobs = vm.runtime.executePendingJobs(8192)
  if (jobs.error) {
    jobs.error.dispose()
    throw new ScriptError('Desktop script execution failed')
  }
  if (jobs.value === 8192) throw new ScriptError('Desktop script job limit exceeded')
  using output = take(vm.callFunction(bridge, vm.undefined))
  if (vm.typeof(output) !== 'string') throw new ScriptError('Invalid desktop script result')
  const json = vm.getString(output)
  if (Buffer.byteLength(json) > MESSAGE_BYTES)
    throw new ScriptError('Desktop script result too large')
  return JSON.parse(json)
}

function milliseconds(field: string, value: unknown, available: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > available)
    throw new ScriptError(
      `${field} must be a non-negative integer within the remaining script timeout.`
    )
  return value
}

function request(message: Fields): { name: string; args: Fields } {
  const { name, args } = message
  const keys = typeof name === 'string' && allowed.get(name)
  if (!keys || typeof name !== 'string')
    throw new ScriptError(
      'Unsupported desktop call. Use the cua and app methods listed by run_script.'
    )
  if (!objectArgs(args) || Object.keys(args).some(key => !keys.has(key)))
    throw new ScriptError(`${name} accepts only ${[...keys].join(', ') || 'an empty object'}.`)
  if (keys.has('window_id') && !exactWindow(args)) throw new ScriptError(scriptIssues.get('window'))
  return { name, args }
}

function report(value: Fields, images: ToolResult['images'] = []): ToolResult {
  const text = JSON.stringify(value)
  return {
    text,
    structuredJson: text,
    rawJson: text,
    images,
    isError: value.ok !== true,
    degraded: false,
  }
}

async function run(
  script: string,
  call: Dispatch,
  signal: AbortSignal,
  deadline: number,
  limit: number
) {
  const [{ newQuickJSWASMModuleFromVariant }, { default: variant }] = await Promise.all([
    import('quickjs-emscripten-core'),
    import('@jitl/quickjs-singlefile-browser-release-sync'),
  ])
  const engine = await newQuickJSWASMModuleFromVariant(variant)
  using vm = engine.newContext()
  vm.runtime.setMemoryLimit(32 * 1024 * 1024)
  vm.runtime.setMaxStackSize(512 * 1024)
  let start = performance.now()
  let budget = CPU_MS
  const expired = () => performance.now() > Math.min(deadline, start + budget)
  vm.runtime.setInterruptHandler(() => signal.aborted || expired())
  using api = take(vm.evalCode(bootstrap, 'desktop.js', { type: 'global' }))
  using program = take(
    vm.evalCode('(async cua => {\n' + script + '\n})', 'script.js', { type: 'global' })
  )
  using bridge = take(vm.callFunction(api, vm.undefined, program))
  const images: ToolResult['images'] = []
  for (let step = 0; ; step++) {
    signal.throwIfAborted()
    const message = read(vm, bridge)
    if (expired()) throw new ScriptError(TIME_LIMIT)
    if (message.ok === true) return report({ ok: true, value: message.value }, images)
    if (message.ok === false) {
      const hint = typeof message.issue === 'string' && scriptIssues.get(message.issue)
      throw new ScriptError(hint || 'Desktop script rejected')
    }
    if (step >= limit) throw new ScriptError('Desktop script call limit exceeded')
    const { name, args } = request(message)
    budget -= performance.now() - start
    // Give queued cancellation/deactivation IPC a turn before dispatching native input.
    await setImmediate(undefined, { signal })
    if (budget <= 0 || performance.now() >= deadline) throw new ScriptError(TIME_LIMIT)
    signal.throwIfAborted()
    let reply = 'null'
    let degraded = false
    if (name === 'sleep') {
      await delay(milliseconds('sleep.ms', args.ms, deadline - performance.now()), undefined, {
        signal,
      })
    } else {
      if ('timeout_ms' in args)
        milliseconds('timeout_ms', args.timeout_ms, deadline - performance.now())
      const result = await call(name, args, signal)
      signal.throwIfAborted()
      if (result.isError) return result
      degraded = name === 'get_window_state' && result.degraded
      reply = result.structuredJson ?? JSON.stringify(result.text)
      for (const image of result.images) {
        images.push(image)
        if (images.length > 2) images.shift()
      }
    }
    signal.throwIfAborted()
    if (Buffer.byteLength(reply) > MESSAGE_BYTES)
      throw new ScriptError('Desktop response too large')
    start = performance.now()
    using response = vm.newString(reply)
    take(vm.callFunction(bridge, vm.undefined, response, degraded ? vm.true : vm.false)).dispose()
  }
}

export async function runDesktopScript(
  args: Fields,
  call: Dispatch,
  signal: AbortSignal
): Promise<ToolResult> {
  const timeout = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    signal.throwIfAborted()
    const error = toolArgumentError(scriptTool.inputSchema, args)
    if (error) throw new ScriptError(error)
    const { script, max_calls, timeout_ms } = scriptTool.inputSchema.properties
    const source = args.script
    if (typeof source !== 'string' || Buffer.byteLength(source) > SCRIPT_BYTES)
      throw new ScriptError(script.description)
    const duration = Number(args.timeout_ms ?? timeout_ms.default)
    const deadline = performance.now() + duration
    timer = setTimeout(() => timeout.abort(), duration)
    const active = AbortSignal.any([signal, timeout.signal])
    await checkScriptPermission(active)
    return await run(source, call, active, deadline, Number(args.max_calls ?? max_calls.default))
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof DesktopApprovalError)
      return report({ ok: false, detail: error.message, note: 'Stop. Do not retry this action.' })
    // Never echo script source, window data, or arbitrary host exceptions.
    const detail = timeout.signal.aborted
      ? TIME_LIMIT
      : error instanceof ScriptError
        ? error.message
        : 'Desktop script failed'
    return report({
      ok: false,
      detail,
      note: 'Check the current window before repeating any action.',
    })
  } finally {
    clearTimeout(timer)
  }
}
