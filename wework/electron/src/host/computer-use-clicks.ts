import { createHash } from 'node:crypto'
import type { ToolResult } from '@trycua/cua-driver'
import { batchSteps, exactWindow, objectArgs, type DesktopWindow } from './computer-use-delivery.js'
import { actionRisk, indexControls } from './computer-use-risk.js'

type Args = Record<string, unknown>
type Button = { index: number; signature: string }
type Frame = { x: number; y: number; w: number; h: number }
type Read = (name: string, json: string, options?: { signal: AbortSignal }) => Promise<ToolResult>

function frame(value: unknown): value is Frame {
  return (
    objectArgs(value) &&
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    typeof value.w === 'number' &&
    Number.isFinite(value.w) &&
    value.w > 0 &&
    typeof value.h === 'number' &&
    Number.isFinite(value.h) &&
    value.h > 0
  )
}

// Only a complete, window-local native tree can establish a button identity.
// Keep no labels or screenshots after the observation.
function complete(
  state: Args,
  target: DesktopWindow
): state is Args & { elements: unknown[]; snapshot_id: string; ui_tree_revision: number } {
  return (
    state.pid === target.pid &&
    state.window_id === target.window_id &&
    state.coordinate_frame === 'window' &&
    state.elements_complete === true &&
    state.truncated === false &&
    !state.degraded &&
    !state.observations_truncated &&
    Array.isArray(state.elements) &&
    state.elements.length <= 512 &&
    state.elements.length === state.total_element_count &&
    state.elements.length === state.returned_element_count &&
    typeof state.snapshot_id === 'string' &&
    /^s[0-9a-f]{8}$/.test(state.snapshot_id) &&
    Number.isSafeInteger(state.ui_tree_revision)
  )
}

function button(row: Args, index: number, snapshot: string, tags: Uint8Array): Button | undefined {
  if (
    row.element_index !== index ||
    row.element_token !== snapshot + ':' + index ||
    row.role !== 'AXButton' ||
    row.enabled !== true ||
    !frame(row.frame) ||
    typeof row.label !== 'string' ||
    !row.label.trim() ||
    row.subrole != null ||
    !Array.isArray(row.actions) ||
    !row.actions.includes('AXPress') ||
    actionRisk('click', { element_token: row.element_token }, tags)
  )
    return
  const { x, y, w, h } = row.frame
  const signature = createHash('sha256')
    .update(
      JSON.stringify([
        row.label,
        row.title,
        row.automation_id,
        row.parent_index,
        row.value,
        row.value_description,
        x,
        y,
        w,
        h,
      ])
    )
    .digest('hex')
  return { index, signature }
}

const plain = new Set([
  'pid',
  'window_id',
  'scope',
  'session',
  'element_token',
  'x',
  'y',
  'delivery_mode',
  'button',
  'count',
  'action',
])
const batch = new Set([
  'pid',
  'window_id',
  'steps',
  'session',
  'delivery_mode',
  'foreground_fallback',
  'observe',
])

/** A candidate is never authority to click. Re-read and match before each dispatch. */
export class ClickSnapshot {
  private readonly buttons = new Map<string, Button>()
  private readonly areas: { frame: Frame; button?: Button }[] = []
  private pixels?: { x: number; y: number; width: number; height: number; sx: number; sy: number }

  constructor(
    readonly target: DesktopWindow,
    readonly session: unknown,
    readonly scope: string,
    state: Args,
    tags: Uint8Array,
    args: Args
  ) {
    if (!complete(state, target) || args.query != null || args.region != null || args.since != null)
      return
    const bounds = state.window_bounds
    let mapped = true
    for (const [i, row] of state.elements.entries()) {
      if (!objectArgs(row)) return
      if (i === 0 && row.role === 'AXWindow') continue
      const candidate = button(row, i, state.snapshot_id, tags)
      if (candidate) this.buttons.set(state.snapshot_id + ':' + i, candidate)
      if (!frame(row.frame)) mapped = false
      else this.areas.push({ frame: row.frame, button: candidate })
    }
    const width = state.screenshot_width,
      height = state.screenshot_height
    if (
      mapped &&
      state.screenshot_frame_valid === true &&
      !state.screenshot_composited &&
      typeof width === 'number' &&
      width > 0 &&
      typeof height === 'number' &&
      height > 0 &&
      objectArgs(bounds) &&
      typeof bounds.x === 'number' &&
      typeof bounds.y === 'number' &&
      typeof bounds.width === 'number' &&
      bounds.width > 0 &&
      typeof bounds.height === 'number' &&
      bounds.height > 0
    )
      this.pixels = {
        x: bounds.x,
        y: bounds.y,
        width,
        height,
        sx: bounds.width / width,
        sy: bounds.height / height,
      }
  }

  private match(args: Args) {
    if (
      Object.keys(args).some(key => !plain.has(key)) ||
      (args.delivery_mode ?? 'background') !== 'background' ||
      (args.button ?? 'left') !== 'left' ||
      (args.count ?? 1) !== 1 ||
      (args.action ?? 'press') !== 'press'
    )
      return
    if (typeof args.element_token === 'string' && !('x' in args || 'y' in args))
      return this.buttons.get(args.element_token)
    const p = this.pixels
    if (
      !p ||
      !Number.isFinite(args.x) ||
      !Number.isFinite(args.y) ||
      'element_token' in args ||
      typeof args.x !== 'number' ||
      typeof args.y !== 'number' ||
      args.x < 0 ||
      args.x >= p.width ||
      args.y < 0 ||
      args.y >= p.height
    )
      return
    const x = p.x + args.x * p.sx,
      y = p.y + args.y * p.sy
    let hit: Button | undefined
    for (const { frame: f, button } of this.areas) {
      if (x < f.x || y < f.y || x >= f.x + f.w || y >= f.y + f.h) continue
      if (hit || !button || Math.min(x - f.x, y - f.y, f.x + f.w - x, f.y + f.h - y) < 2) return
      hit = button
    }
    return hit
  }

  plan(name: string, args: Args, scope?: string) {
    if (
      scope !== this.scope ||
      args.session !== this.session ||
      args.delivery_mode !== 'background'
    )
      return
    const same = (window?: DesktopWindow) =>
      window?.pid === this.target.pid && window.window_id === this.target.window_id
    if (name === 'click' && same(exactWindow(args))) {
      const candidate = this.match(args)
      if (candidate) return [candidate]
    }
    if (
      name !== 'run_steps' ||
      Object.keys(args).some(key => !batch.has(key)) ||
      args.foreground_fallback !== false ||
      !same(exactWindow(args))
    )
      return
    const clicks: Button[] = []
    for (const [tool, step] of batchSteps(args)) {
      if (tool !== 'click' || (('pid' in step || 'window_id' in step) && !same(exactWindow(step))))
        return
      const candidate = this.match(step)
      if (!candidate) return
      clicks.push(candidate)
    }
    return clicks
  }
}

async function refresh(
  read: Read,
  target: DesktopWindow,
  session: unknown,
  expected: Button,
  signal: AbortSignal
) {
  const result = await read(
    'get_window_state',
    JSON.stringify({
      ...target,
      session,
      tree_format: 'elements',
      include_screenshot: false,
      max_elements: 512,
    }),
    { signal }
  )
  signal.throwIfAborted()
  if (result.isError !== false || result.degraded || !result.structuredJson) return
  const state: unknown = JSON.parse(result.structuredJson)
  if (!objectArgs(state) || !complete(state, target)) return
  const row = state.elements[expected.index]
  if (!objectArgs(row)) return
  const tags = indexControls(state.snapshot_id, [row])
  if (
    !tags ||
    button(row, expected.index, state.snapshot_id, tags)?.signature !== expected.signature
  )
    return
  return {
    ...target,
    session,
    element_token: row.element_token,
    ui_tree_revision: state.ui_tree_revision,
    delivery_mode: 'background',
  }
}

// Never retry a partially delivered batch. Preserve its original observation and step order.
export async function clickVerified(
  read: Read,
  snapshot: ClickSnapshot,
  name: string,
  args: Args,
  clicks: Button[],
  signal: AbortSignal
) {
  const steps: Args[] = []
  for (const [index, expected] of clicks.entries()) {
    signal.throwIfAborted()
    const current = await refresh(read, snapshot.target, snapshot.session, expected, signal)
    signal.throwIfAborted()
    if (!current)
      throw new Error(
        `Click target changed or could not be verified after ${index} clicks. Read this window again before continuing.`
      )
    if (name === 'click') return read('click', JSON.stringify(current))
    const last = index === clicks.length - 1
    const result = await read(
      'run_steps',
      JSON.stringify({
        ...args,
        steps: [{ click: current }],
        observe: last ? args.observe : undefined,
      })
    )
    const report: unknown = result.structuredJson && JSON.parse(result.structuredJson)
    if (
      !objectArgs(report) ||
      typeof report.executed !== 'number' ||
      !Array.isArray(report.steps) ||
      report.steps.length !== 1 ||
      !objectArgs(report.steps[0])
    )
      throw new Error(
        `Unexpected click result at step ${index + 1}. Check the window before continuing.`
      )
    const step = report.steps[0]
    steps.push({ ...step, index })
    const failed = result.isError !== false || report.ok !== true || step.ok !== true
    if (failed || last) {
      const structuredJson = JSON.stringify({
        ...report,
        steps,
        total: clicks.length,
        executed: index + report.executed,
        failed_step: failed ? index : null,
      })
      const text = [
        `run_steps: ${failed ? index : steps.length}/${clicks.length} steps ok`,
        ...steps.map((s, i) => `${i + 1}. click ${s.ok ? 'ok' : 'failed'}: ${s.message}`),
        ...result.text.split('\n').slice(2),
      ].join('\n')
      return { ...result, isError: failed, structuredJson, rawJson: structuredJson, text }
    }
  }
  throw new Error('Empty click batch')
}
