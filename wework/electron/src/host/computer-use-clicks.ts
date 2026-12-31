import { createHash } from 'node:crypto'
import type { ToolResult } from '@trycua/cua-driver'
import { batchSteps, exactWindow, objectArgs, type DesktopWindow } from './computer-use-delivery.js'
import { actionRisk, indexControls } from './computer-use-risk.js'

type Args = Record<string, unknown>
type Control = {
  tool: 'click' | 'set_value'
  revision?: number
  value?: string
  index: number
  signature: string
  point?: { x: number; y: number; bounds: Frame }
}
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

// Only a complete, window-local native tree can establish a control identity.
// Keep no labels or screenshots after the observation.
function complete(
  state: Args,
  target: DesktopWindow,
  filtered = false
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
    (filtered || state.elements.length === state.total_element_count) &&
    state.elements.length === state.returned_element_count &&
    typeof state.snapshot_id === 'string' &&
    /^s[0-9a-f]{8}$/.test(state.snapshot_id) &&
    Number.isSafeInteger(state.ui_tree_revision)
  )
}

function control(
  row: Args,
  index: number,
  snapshot: string,
  tags: Uint8Array
): Control | undefined {
  const edit = row.role === 'AXTextField' || row.role === 'AXTextArea'
  const toggle = row.role === 'AXCheckBox'
  const tool = edit ? 'set_value' : 'click'
  if (
    row.element_index !== index ||
    row.element_token !== snapshot + ':' + index ||
    (!edit && !toggle && row.role !== 'AXButton') ||
    row.enabled !== true ||
    !frame(row.frame) ||
    (!edit && (typeof row.label !== 'string' || !row.label.trim())) ||
    row.subrole != null ||
    (!edit && (!Array.isArray(row.actions) || !row.actions.includes('AXPress'))) ||
    actionRisk(tool, { element_token: row.element_token, value: '' }, tags)
  )
    return
  const { x, y, w, h } = row.frame
  const signature = createHash('sha256')
    .update(
      JSON.stringify([
        row.role,
        row.label,
        row.title,
        row.automation_id,
        row.parent_index,
        toggle ? null : row.value,
        toggle ? null : row.value_description,
        x,
        y,
        w,
        h,
      ])
    )
    .digest('hex')
  return { index, signature, tool }
}

function boundsOf(state: Args) {
  const b = state.window_bounds
  if (!objectArgs(b)) return
  const rect = { x: b.x, y: b.y, w: b.width, h: b.height }
  if (frame(rect)) return rect
}

// A new overlay must invalidate the point even if the old button is still in the tree.
function uniqueHit(areas: Frame[], x: number, y: number) {
  let hit: number | undefined
  for (const [index, f] of areas.entries()) {
    if (!f || x < f.x || y < f.y || x >= f.x + f.w || y >= f.y + f.h) continue
    if (hit !== undefined || Math.min(x - f.x, y - f.y, f.x + f.w - x, f.y + f.h - y) < 2) return
    hit = index
  }
  return hit
}

function geometry(rows: unknown[]) {
  const areas: Frame[] = []
  for (const [i, row] of rows.entries()) {
    if (!objectArgs(row)) return
    if (i === 0 && row.role === 'AXWindow') continue
    if (!frame(row.frame)) return
    areas[i] = row.frame
  }
  return areas
}

const fieldKeys = new Set([
  'pid',
  'window_id',
  'element_token',
  'value',
  'session',
  'ui_tree_revision',
])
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

/** A candidate is never authority to write. Re-read and match before each dispatch. */
export class ControlSnapshot {
  private readonly fields = new Map<string, Control>()
  private readonly revision?: number
  readonly baseline?: string
  private readonly controls = new Map<string, Control>()
  private pixels?: { bounds: Frame; width: number; height: number; areas: Frame[] }
  private readonly byIndex = new Map<number, Control>()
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
    this.revision = state.ui_tree_revision
    this.baseline = state.snapshot_id
    const bounds = boundsOf(state)
    const width = state.screenshot_width
    const height = state.screenshot_height
    if (
      bounds &&
      state.screenshot_frame_valid === true &&
      !state.screenshot_composited &&
      typeof width === 'number' &&
      Number.isSafeInteger(width) &&
      width > 0 &&
      typeof height === 'number' &&
      Number.isSafeInteger(height) &&
      height > 0
    ) {
      const areas = geometry(state.elements)
      if (areas) this.pixels = { bounds, width, height, areas }
    }
    for (const [i, row] of state.elements.entries()) {
      if (!objectArgs(row)) continue
      const candidate = control(row, i, state.snapshot_id, tags)
      if (candidate?.tool === 'set_value') this.fields.set(state.snapshot_id + ':' + i, candidate)
      else if (candidate) {
        this.controls.set(state.snapshot_id + ':' + i, candidate)
        if (row.role === 'AXButton') this.byIndex.set(i, candidate)
      }
    }
  }

  private match(args: Args, points?: Map<string, Control>) {
    if (
      Object.keys(args).some(key => !plain.has(key)) ||
      (args.delivery_mode ?? 'background') !== 'background' ||
      (args.button ?? 'left') !== 'left' ||
      (args.count ?? 1) !== 1 ||
      (args.action ?? 'press') !== 'press'
    )
      return
    if (typeof args.element_token === 'string' && !('x' in args || 'y' in args))
      return this.controls.get(args.element_token)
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
    const key = String(args.x) + ':' + args.y
    const prior = points?.get(key)
    if (prior) return prior
    const { bounds } = p
    const x = bounds.x + (args.x * bounds.w) / p.width
    const y = bounds.y + (args.y * bounds.h) / p.height
    const index = uniqueHit(p.areas, x, y)
    const hit = index === undefined ? undefined : this.byIndex.get(index)
    if (!hit) return
    const matched = { ...hit, point: { x, y, bounds } }
    points?.set(key, matched)
    return matched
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
    const candidates: Control[] = []
    const repeated = new Map<string, Control>()
    for (const [tool, step] of batchSteps(args)) {
      if (
        (('pid' in step || 'window_id' in step) && !same(exactWindow(step))) ||
        ('session' in step && step.session !== this.session)
      )
        return
      if (tool === 'set_value') {
        const { element_token: token, value } = step
        if (
          typeof token !== 'string' ||
          typeof value !== 'string' ||
          /[\r\n\u2028\u2029]/u.test(value) ||
          Object.keys(step).some(key => !fieldKeys.has(key)) ||
          ('ui_tree_revision' in step && step.ui_tree_revision !== this.revision)
        )
          return
        const field = this.fields.get(token)
        if (!field) return
        candidates.push({
          ...field,
          value,
          revision: step.ui_tree_revision === undefined ? undefined : this.revision,
        })
        continue
      }
      if (tool !== 'click') return
      const candidate = this.match(step, repeated)
      if (!candidate) return
      candidates.push(candidate)
    }
    return candidates
  }
}

const observation = { tree_format: 'elements', include_screenshot: false, max_elements: 512 }
function revalidate(
  state: unknown,
  snapshot: ControlSnapshot,
  expected: Control,
  filtered: boolean
) {
  const { target, session } = snapshot
  if (!objectArgs(state) || !complete(state, target, filtered)) return
  if (expected.revision !== undefined && expected.revision !== state.ui_tree_revision) return
  const point = expected.point
  if (point) {
    const b = boundsOf(state)
    const areas = geometry(state.elements)
    if (
      !b ||
      b.x !== point.bounds.x ||
      b.y !== point.bounds.y ||
      b.w !== point.bounds.w ||
      b.h !== point.bounds.h ||
      !areas ||
      uniqueHit(areas, point.x, point.y) !== expected.index
    )
      return
  }
  const row = filtered
    ? state.elements.find(r => objectArgs(r) && r.element_index === expected.index)
    : state.elements[expected.index]
  if (!objectArgs(row)) return
  const tags = indexControls(state.snapshot_id, [row])?.tags
  if (
    !tags ||
    control(row, expected.index, state.snapshot_id, tags)?.signature !== expected.signature
  )
    return
  return {
    ...target,
    session,
    element_token: row.element_token,
    ui_tree_revision: state.ui_tree_revision,
    ...(expected.tool === 'set_value'
      ? { value: expected.value }
      : { delivery_mode: 'background' }),
  }
}

// Never retry a partially delivered batch. Preserve its original observation and step order.
export async function dispatchVerified(
  read: Read,
  snapshot: ControlSnapshot,
  name: string,
  args: Args,
  candidates: Control[],
  signal: AbortSignal
) {
  const initial = await read(
    'get_window_state',
    JSON.stringify({ ...snapshot.target, session: snapshot.session, ...observation }),
    { signal }
  )
  if (initial.isError !== false || initial.degraded || !initial.structuredJson)
    throw new Error('Cannot verify control target. Read this window again.')
  const first: unknown = JSON.parse(initial.structuredJson)
  let state = first
  let filtered = false
  // Intermediate observations move the native "latest" cursor. Pin the caller's
  // baseline so the final diff covers the entire batch, including earlier writes.
  const observe =
    objectArgs(args.observe) &&
    (args.observe.since === undefined || args.observe.since === 'latest')
      ? { ...args.observe, since: snapshot.baseline }
      : args.observe
  const steps: Args[] = []
  for (const [index, expected] of candidates.entries()) {
    signal.throwIfAborted()
    const current = revalidate(state, snapshot, expected, filtered)
    if (!current)
      throw new Error(
        `Control target changed or could not be verified after ${index} completed step(s). Read this window again before continuing.`
      )
    if (name === 'click') return read('click', JSON.stringify(current))
    const last = index === candidates.length - 1
    // Native run_steps can return the next control in the same trip. Keep
    // the full geometry for coordinates, and never retain query text across calls.
    const next = candidates[index + 1]
    const row =
      next && !next.point && objectArgs(first) && Array.isArray(first.elements)
        ? first.elements[next.index]
        : undefined
    const query =
      objectArgs(row) &&
      typeof row.label === 'string' &&
      row.label.trim() &&
      (next?.tool === 'click' || row.label !== row.value) &&
      !row.label.includes('|')
        ? row.label
        : undefined
    filtered = query !== undefined
    const result = await read(
      'run_steps',
      JSON.stringify({
        ...args,
        steps: [{ [expected.tool]: current }],
        // Native observations default to a diff that omits unchanged controls.
        observe: last ? observe : { ...observation, query, since: null },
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
        `Unexpected step result at step ${index + 1}. Check the window before continuing.`
      )
    const step = report.steps[0]
    steps.push({ ...step, index })
    const failed = result.isError !== false || report.ok !== true || step.ok !== true
    if (!failed && !last) {
      state =
        objectArgs(report.observation) && report.observation.ok === true && !result.degraded
          ? report.observation.state
          : undefined
      continue
    }
    if (failed && !last)
      throw new Error(`Step ${index + 1} failed. Check the window before continuing.`)
    const structuredJson = JSON.stringify({
      ...report,
      steps,
      total: candidates.length,
      executed: index + report.executed,
      failed_step: failed ? index : null,
    })
    const text = [
      `run_steps: ${failed ? index : steps.length}/${candidates.length} steps ok`,
      ...steps.map(
        (s, i) => `${i + 1}. ${candidates[i].tool} ${s.ok ? 'ok' : 'failed'}: ${s.message}`
      ),
      ...result.text.split('\n').slice(2),
    ].join('\n')
    return { ...result, isError: failed, structuredJson, rawJson: structuredJson, text }
  }
  throw new Error('Empty verified batch')
}
