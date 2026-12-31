export interface DesktopWindow {
  pid: number
  window_id: number
}

/** The native window ID is the middle component of Electron's window:id:other_id. */
export function hostWindowTarget(source: string): DesktopWindow | undefined {
  const [kind, id] = source.split(':')
  if (kind !== 'window' || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return
  return { pid: process.pid, window_id: Number(id) }
}

type Args = Record<string, unknown>
export const windowInputs: ReadonlySet<string> = new Set([
  'click',
  'hover',
  'drag',
  'type_text',
  'press_key',
  'scroll',
  'set_value',
])
export const windowTools: ReadonlySet<string> = new Set([
  ...windowInputs,
  'get_window_state',
  'verify_state',
  'invoke_menu',
  'set_window_frame',
  'bring_to_front',
])
const foregroundError =
  'Computer use is in background-only mode. Ask the user before switching to foreground input.'

export function objectArgs(value: unknown): value is Args {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** Never choose a frontmost window or infer one from a process or a title. */
export function exactWindow(args: Args): DesktopWindow | undefined {
  if (args.scope !== undefined && args.scope !== 'window') return
  let source = args
  if (args.target !== undefined) {
    if (
      !objectArgs(args.target) ||
      args.target.kind !== 'window' ||
      'pid' in args ||
      'window_id' in args
    )
      return
    source = args.target
  }
  const { pid, window_id } = source
  if (positiveId(pid) && positiveId(window_id)) return { pid, window_id }
}

/** Read each of the three step forms accepted by the native batch parser. */
function readStep(step: unknown): [string, Args] {
  if (objectArgs(step)) {
    const { tool, args, ...fields } = step
    if (typeof tool === 'string') {
      if (args == null) return [tool, fields]
      if (objectArgs(args) && Object.keys(fields).length === 0) return [tool, args]
    } else if (!('tool' in step) && !('args' in step)) {
      const entries = Object.entries(step)
      if (entries.length === 1 && objectArgs(entries[0][1])) return [entries[0][0], entries[0][1]]
    }
  }
  throw new Error('Invalid computer use batch step')
}

function assertBackground(name: string, args: Args, windowsTools?: ReadonlySet<string>): void {
  if (
    (windowsTools &&
      (windowInputs.has(name) ||
        name === 'run_steps' ||
        name === 'browser_prepare' ||
        name === 'browser_cdp') &&
      !windowsTools.has(name)) ||
    (args.delivery_mode !== undefined && args.delivery_mode !== 'background') ||
    (args.foreground_fallback !== undefined && args.foreground_fallback !== false) ||
    (args.scope !== undefined && args.scope !== 'window') ||
    (args.target !== undefined && (!objectArgs(args.target) || args.target.kind !== 'window')) ||
    args.coordinate_frame === 'desktop' ||
    args.locked_input === true
  ) {
    throw new Error(foregroundError)
  }
}

function assertInlineCapture(args: Args) {
  if ('screenshot_out_file' in args)
    throw new Error('Desktop observations must return screenshots inline')
}

export function tokenSnapshot(token: unknown): string | undefined {
  return typeof token === 'string' ? /^(s[0-9a-f]{8}):[0-9]+$/.exec(token)?.[1] : undefined
}

function hasWindowToken(args: Args, bindTokens: boolean) {
  return (
    !('target' in args) &&
    (!('pid' in args) || (bindTokens && positiveId(args.pid))) &&
    (!('window_id' in args) || (bindTokens && positiveId(args.window_id))) &&
    Boolean(tokenSnapshot(args.element_token))
  )
}

/** Share the exact native batch grammar between delivery and app approval. */
export function* batchSteps(args: Args): Generator<[string, Args, number]> {
  if (!Array.isArray(args.steps) || args.steps.length === 0 || args.steps.length > 64)
    throw new Error('Computer use expects 1 to 64 actions')
  for (const raw of args.steps) {
    const [name, step] = readStep(raw)
    assertInlineCapture(step)
    if (!windowInputs.has(name) && name !== 'get_window_state')
      throw new Error('Invalid computer use batch action')
    yield [name, step, args.steps.length]
  }
}

/** Validate all steps before dispatch. Only a single unambiguous window may be previewed. */
function batchWindow(
  args: Args,
  backgroundOnly: boolean,
  bindTokens: boolean,
  windowsTools?: ReadonlySet<string>
): DesktopWindow | undefined {
  let target = exactWindow(args)
  let multiple = false
  let tokenWindow = false
  for (const [name, step] of batchSteps(args)) {
    if (backgroundOnly) assertBackground(name, step, windowsTools)
    const own = 'pid' in step || 'window_id' in step || 'target' in step
    const window = own ? exactWindow(step) : target
    if (!window && backgroundOnly) {
      // The approval boundary resolves a token's window before sending the batch.
      if (hasWindowToken(step, bindTokens)) tokenWindow = bindTokens
      else if (!tokenWindow || own) throw new Error(foregroundError)
    }
    if (!window || (target && (target.pid !== window.pid || target.window_id !== window.window_id)))
      multiple = true
    if (own) target = window
  }
  if (objectArgs(args.observe)) {
    assertInlineCapture(args.observe)
    if (backgroundOnly) assertBackground('get_window_state', args.observe, windowsTools)
    if ('pid' in args.observe || 'window_id' in args.observe || 'target' in args.observe) {
      const observed = exactWindow(args.observe)
      if (!observed || observed.pid !== target?.pid || observed.window_id !== target.window_id)
        multiple = true
    }
  }
  return multiple ? undefined : target
}

/** Use the installed platform's catalog: e.g. set_value only has a delivery mode on some OSes. */
export function prepareDesktopCall(
  name: string,
  args: Args,
  backgroundOnly: boolean,
  deliveryTools: ReadonlySet<string>,
  platform: NodeJS.Platform = process.platform
): { args: Args; target?: DesktopWindow } {
  assertInlineCapture(args)
  const windowsTools = platform === 'win32' ? deliveryTools : undefined
  const bindTokens = platform === 'win32' || platform === 'darwin'
  const target =
    name === 'run_steps'
      ? batchWindow(args, backgroundOnly, bindTokens, windowsTools)
      : windowTools.has(name)
        ? exactWindow(args)
        : undefined
  if (!backgroundOnly) return { args, target }
  assertBackground(name, args, windowsTools)
  if (
    name === 'bring_to_front' ||
    (name === 'invoke_menu' && platform === 'win32') ||
    (windowInputs.has(name) && !target && !hasWindowToken(args, bindTokens))
  )
    throw new Error(foregroundError)
  if (name === 'run_steps')
    return { args: { ...args, delivery_mode: 'background', foreground_fallback: false }, target }
  if (deliveryTools.has(name)) return { args: { ...args, delivery_mode: 'background' }, target }
  return { args, target }
}
