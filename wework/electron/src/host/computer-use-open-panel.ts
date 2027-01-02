import { changePathField } from './computer-use-path-field.js'
import { createHash } from 'node:crypto'
import type { ToolResult } from '@trycua/cua-driver'
import { objectArgs, type DesktopWindow } from './computer-use-delivery.js'

type Args = Record<string, unknown>

// Only the native path sheet navigates within an Open panel. Its label echoes
// the path, so words such as "publish" in that label are not button actions.
function pathText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !/[\r\n\0\u2028\u2029]/.test(value)
}

function pathField(rows: unknown[], snapshot: string, index: number) {
  const node = (i: unknown, role: string, depth: number) => {
    if (typeof i !== 'number' || !Number.isSafeInteger(i) || i < 0) return
    const row = rows[i]
    if (
      objectArgs(row) &&
      row.role === role &&
      row.depth === depth &&
      row.element_index === i &&
      row.element_token === snapshot + ':' + i &&
      !row.in_web_content &&
      !row.is_password &&
      (depth === 0 ? row.subrole === 'AXStandardWindow' : row.subrole == null)
    )
      return row
  }
  const field = node(index, 'AXTextField', 3)
  if (
    field?.automation_id !== 'PathTextField' ||
    field.enabled !== true ||
    !Array.isArray(field.actions) ||
    !field.actions.includes('AXConfirm')
  )
    return
  // Cua omits empty AX values and labels the field with its placeholder or ID.
  // The helper must still read an actual empty string and match its digest.
  const value = field.value === undefined ? '' : field.value
  const emptyLabel =
    value === '' &&
    (field.label === field.automation_id ||
      (typeof field.placeholder === 'string' && field.label === field.placeholder))
  if (!pathText(value) || (field.label !== value && !emptyLabel)) return
  const sheet = node(field.parent_index, 'AXSheet', 2)
  if (sheet?.automation_id !== 'GoToWindow' || sheet.label !== 'GoToWindow') return
  const panel = node(sheet.parent_index, 'AXSheet', 1)
  if (panel?.automation_id !== 'open-panel' || panel.parent_index !== 0 || !node(0, 'AXWindow', 0))
    return
  return {
    token: field.element_token,
    digest: createHash('sha256').update(value).digest('hex'),
    absolute: value.startsWith('/'),
  }
}

const keys = new Set([
  'pid',
  'window_id',
  'scope',
  'session',
  'element_token',
  'delivery_mode',
  'key',
  'modifiers',
  'ui_tree_revision',
])

export function openPanelPath(state: Args, index: number, scope: string) {
  const revision = state.ui_tree_revision
  if (
    typeof state.snapshot_id !== 'string' ||
    !Array.isArray(state.elements) ||
    !Number.isSafeInteger(revision) ||
    state.degraded
  )
    return
  const field = pathField(state.elements, state.snapshot_id, index)
  if (field) return { ...field, revision, scope }
}
export function openSheet(state: Args, scope: string) {
  const root = Array.isArray(state.elements) && state.elements[0]
  if (
    !objectArgs(root) ||
    root.role !== 'AXSheet' ||
    root.automation_id !== 'open-panel' ||
    root.depth !== 0 ||
    root.element_index !== 0 ||
    root.element_token !== state.snapshot_id + ':0' ||
    root.in_web_content ||
    root.subrole != null ||
    state.degraded ||
    typeof state.ui_tree_revision !== 'number' ||
    !Number.isSafeInteger(state.ui_tree_revision)
  )
    return
  return { scope, revision: state.ui_tree_revision }
}
export type OpenSheet = NonNullable<ReturnType<typeof openSheet>>
export type OpenPanelPath = NonNullable<ReturnType<typeof openPanelPath>>

export function matchesFolderShortcut(panel: OpenSheet, args: Args, scope?: string) {
  const modifiers = args.modifiers
  return (
    scope === panel.scope &&
    args.delivery_mode === 'background' &&
    typeof args.key === 'string' &&
    ((/^g$/i.test(args.key) &&
      Array.isArray(modifiers) &&
      modifiers.length === 2 &&
      modifiers.includes('cmd') &&
      modifiers.includes('shift')) ||
      (/^(cmd\+shift|shift\+cmd)\+g$/i.test(args.key) && modifiers === undefined)) &&
    !('element_token' in args) &&
    (args.ui_tree_revision === undefined || args.ui_tree_revision === panel.revision) &&
    Object.keys(args).every(key => keys.has(key))
  )
}

const editKeys = new Set([
  'pid',
  'window_id',
  'scope',
  'session',
  'element_token',
  'value',
  'ui_tree_revision',
])

export function matchesPathEdit(
  path: OpenPanelPath,
  args: Args,
  scope?: string
): args is Args & { value: string } {
  return (
    scope === path.scope &&
    args.element_token === path.token &&
    pathText(args.value) &&
    args.value.startsWith('/') &&
    (args.ui_tree_revision === undefined || args.ui_tree_revision === path.revision) &&
    Object.keys(args).every(key => editKeys.has(key))
  )
}

export function matchesPathReturn(path: OpenPanelPath, args: Args, scope?: string) {
  return (
    path.absolute &&
    scope === path.scope &&
    args.element_token === path.token &&
    args.delivery_mode === 'background' &&
    typeof args.key === 'string' &&
    /^(return|enter)$/i.test(args.key) &&
    (args.modifiers === undefined || (Array.isArray(args.modifiers) && !args.modifiers.length)) &&
    (args.ui_tree_revision === undefined || args.ui_tree_revision === path.revision) &&
    Object.keys(args).every(key => keys.has(key))
  )
}

export async function navigateOpenPanel(
  call: (name: string, json: string, options?: { signal: AbortSignal }) => Promise<ToolResult>,
  target: DesktopWindow,
  session: unknown,
  path: (OpenPanelPath & { edit?: string }) | OpenSheet,
  signal: AbortSignal
) {
  const result = await call(
    'get_window_state',
    JSON.stringify({
      ...target,
      session,
      tree_format: 'elements',
      include_screenshot: false,
      max_elements: 512,
      max_depth: 'digest' in path ? 3 : 2,
    }),
    { signal }
  )
  const state: unknown =
    result.isError === false &&
    !result.degraded &&
    result.structuredJson &&
    JSON.parse(result.structuredJson)
  const changed = 'The file picker changed or could not be verified. Read this window again.'
  if (
    !objectArgs(state) ||
    state.pid !== target.pid ||
    state.window_id !== target.window_id ||
    state.degraded ||
    state.truncated !== false ||
    state.elements_complete !== true ||
    !Array.isArray(state.elements) ||
    state.elements.length > 512 ||
    state.elements.length !== state.total_element_count ||
    state.elements.length !== state.returned_element_count ||
    typeof state.snapshot_id !== 'string' ||
    !/^s[0-9a-f]{8}$/.test(state.snapshot_id) ||
    state.ui_tree_revision !== path.revision
  )
    throw new Error(changed)
  if (!('digest' in path)) {
    if (
      !openSheet(state, path.scope) ||
      state.elements.some(
        (row, i) =>
          !objectArgs(row) ||
          row.element_index !== i ||
          row.element_token !== state.snapshot_id + ':' + i ||
          (i > 0 && row.role === 'AXSheet')
      )
    )
      throw new Error(changed)
    signal.throwIfAborted()
    return call(
      'press_key',
      JSON.stringify({
        ...target,
        session,
        delivery_mode: 'background',
        key: 'g',
        modifiers: ['cmd', 'shift'],
        ui_tree_revision: path.revision,
      })
    )
  }
  let token: unknown
  for (const [i, row] of state.elements.entries()) {
    if (
      !objectArgs(row) ||
      row.element_index !== i ||
      row.element_token !== state.snapshot_id + ':' + i
    )
      throw new Error(changed)
    if (row.automation_id !== 'PathTextField') continue
    const current = pathField(state.elements, state.snapshot_id, i)
    if (token || current?.digest !== path.digest || (path.edit === undefined && !current.absolute))
      throw new Error(changed)
    token = current.token
  }
  if (!token) throw new Error(changed)
  signal.throwIfAborted()
  // AXConfirm can acknowledge the path without navigating the Open panel.
  // Keep Return a separate, revision-pinned background action on this field.
  if (path.edit === undefined)
    return call(
      'press_key',
      JSON.stringify({
        ...target,
        session,
        element_token: token,
        ui_tree_revision: path.revision,
        delivery_mode: 'background',
        key: 'return',
      })
    )
  await changePathField(target, path.digest, path.edit, signal)
  const text = 'Path written and verified via AXValue. Read the path sheet again before confirming.'
  return { text, isError: false, images: [], degraded: false, rawJson: JSON.stringify({ text }) }
}
