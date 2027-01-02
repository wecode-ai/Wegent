import type { ToolResult } from '@trycua/cua-driver'
import {
  batchSteps,
  exactWindow,
  objectArgs,
  tokenSnapshot,
  windowInputs,
  windowTools,
  type DesktopWindow,
} from './computer-use-delivery.js'
import {
  matchesPathEdit,
  matchesPathReturn,
  matchesFolderShortcut,
  openSheet,
  type OpenSheet,
  openPanelPath,
  type OpenPanelPath,
} from './computer-use-open-panel.js'
import { ControlSnapshot } from './computer-use-clicks.js'
import { actionRisk, indexControls, type ComputerUseRisk } from './computer-use-risk.js'

export interface BatchStep {
  index: number
  total: number
  tool: string
  windowId: number
}

type BatchRisk = { risk: ComputerUseRisk; pid: number; step: BatchStep }
export type ApprovalRisk = ComputerUseRisk | BatchRisk[]

type Args = Record<string, unknown>
type Prepared = {
  args: Args
  pids: number[] | undefined
  risk?: ApprovalRisk
  navigation?: { target: DesktopWindow; path: (OpenPanelPath & { edit?: string }) | OpenSheet }
}
type Session = string | undefined
const discovery = new Set([
  'list_apps',
  'list_windows',
  'health_report',
  'get_agent_cursor_state',
  'get_config',
  'get_session',
  'list_sessions',
])
// No caller-supplied PID can turn one of these into a remembered app grant.
const systemTools = new Set([
  'launch_app',
  'agent_display',
  'clipboard_read',
  'clipboard_write',
  'get_desktop_state',
  'set_agent_cursor',
  'set_config',
  'browser_cdp',
  'start_session',
  'end_session',
  'parse_visual_regions',
])
const invalidTarget = 'Computer use requires an unambiguous application and window'
const invalidToken = 'Read this window again with get_window_state before using an element token'

function sameWindow(a: DesktopWindow, b: DesktopWindow) {
  return a.pid === b.pid && a.window_id === b.window_id
}

function needsBinding(args: Args) {
  return (
    'element_token' in args && !('target' in args) && (!('pid' in args) || !('window_id' in args))
  )
}

function explicitWindow(args: Args): DesktopWindow | undefined {
  if (args.scope !== undefined && args.scope !== 'window') throw new Error(invalidTarget)
  if (!('pid' in args || 'window_id' in args || 'target' in args)) return
  const window = exactWindow(args)
  if (!window || (objectArgs(args.target) && 'display_id' in args.target))
    throw new Error(invalidTarget)
  return window
}

function sessionOf(args: Args): Session {
  if (args.session !== undefined && typeof args.session !== 'string')
    throw new Error('Invalid computer use session')
  return args.session
}

/** Bounded per-worker indexes. Only the latest native tree for each window can bind input. */
class Snapshots {
  private readonly byId = new Map<string, DesktopWindow>()
  private readonly byWindow = new Map<string, string>()

  forget(window: DesktopWindow) {
    const key = `${window.pid}:${window.window_id}`
    const previous = this.byWindow.get(key)
    if (previous) {
      this.byId.delete(previous)
      this.byWindow.delete(key)
    }
  }

  bind(window: DesktopWindow, snapshot: string) {
    if (this.byId.has(snapshot)) {
      this.byId.clear()
      this.byWindow.clear()
      throw new Error('Conflicting native snapshot identity')
    }
    if (this.byId.size >= 128) {
      const oldest = this.byId.values().next().value!
      this.forget(oldest)
    }
    this.byId.set(snapshot, window)
    this.byWindow.set(`${window.pid}:${window.window_id}`, snapshot)
  }

  current(window: DesktopWindow) {
    const id = this.byWindow.get(`${window.pid}:${window.window_id}`)
    return id ? this.byId.get(id) : undefined
  }

  resolve(token: unknown) {
    const id = tokenSnapshot(token)
    if (!id) throw new Error(invalidToken)
    return this.byId.get(id)
  }
}

// A recording outlives the request and can include other applications.
export const persistentRecording = new Set([
  'start_recording',
  'stop_recording',
  'get_recording_state',
])

/** Decide app scope before either a preview or a native action can run. */
export class ComputerUseTargets {
  candidates?: ControlSnapshot
  private readonly sessions = new Map<Session, Snapshots>()
  // Each native snapshot owns a distinct window object. Only a token resolved
  // through that session's index can retrieve its control categories.
  // Keep the field identity until its snapshot expires, even after a failed write
  // invalidates the proof that it is safe to edit.
  private readonly pathFields = new WeakMap<DesktopWindow, Set<number>>()

  private rejectPathInput(window: DesktopWindow, name: string, args: Args) {
    if (
      (name === 'set_value' || name === 'type_text') &&
      typeof args.element_token === 'string' &&
      this.pathFields.get(window)?.has(Number(args.element_token.slice(10)))
    )
      throw new Error('Read the file picker again and set an absolute path in a standalone call')
  }

  private controls = new WeakMap<
    DesktopWindow,
    { tags: Uint8Array; path?: OpenPanelPath; sheet?: OpenSheet }
  >()

  prepare(name: string, args: Args, scope?: string): Prepared {
    const prepared = this.prepareAction(name, args, scope)
    // Invalidate before dispatch, even when the worker throws or a batch stops
    // partway. A write may also affect another session targeting the same UI.
    if (
      windowInputs.has(name) ||
      name === 'run_steps' ||
      name === 'invoke_menu' ||
      name === 'launch_app' ||
      name === 'kill_app' ||
      name === 'browser_cdp'
    ) {
      this.controls = new WeakMap()
    }
    return prepared
  }

  private prepareAction(name: string, args: Args, scope?: string): Prepared {
    if (persistentRecording.has(name)) throw new Error('Persistent recording is unavailable')
    if (discovery.has(name)) return { args, pids: undefined }
    if (name === 'check_permissions') {
      if (args.prompt || args.probe_direct_capture)
        throw new Error('Use Settings to request permissions')
      return { args, pids: undefined }
    }
    if (systemTools.has(name) || (name === 'browser_prepare' && args.allow_launch === true))
      return { args, pids: [] }
    if (name === 'kill_app' || name === 'bring_to_front' || name === 'browser_prepare') {
      if (
        'target' in args ||
        'scope' in args ||
        'element_token' in args ||
        typeof args.pid !== 'number' ||
        !Number.isSafeInteger(args.pid) ||
        args.pid <= 0 ||
        ('window_id' in args && !exactWindow(args))
      )
        throw new Error(invalidTarget)
      return { args, pids: [args.pid] }
    }
    const session = sessionOf(args)
    if (name === 'run_steps') return this.batch(args, session)
    if (!windowTools.has(name) && name !== 'get_browser_state')
      throw new Error('Unknown computer use tool')
    if (args.scope === 'desktop' || (objectArgs(args.target) && args.target.kind === 'desktop')) {
      if (
        !windowInputs.has(name) ||
        name === 'set_value' ||
        'pid' in args ||
        'window_id' in args ||
        'element_token' in args ||
        (args.scope !== undefined && args.scope !== 'desktop') ||
        (args.target !== undefined &&
          (!objectArgs(args.target) ||
            args.target.kind !== 'desktop' ||
            'pid' in args.target ||
            'window_id' in args.target))
      )
        throw new Error(invalidTarget)
      return { args, pids: [] }
    }
    const target = this.resolve(args, session)
    const controls = this.controls.get(target)
    const risk = actionRisk(name, args, controls?.tags)
    if (name === 'press_key' && risk === 'unverified' && !('element_token' in args)) {
      const current = this.sessions.get(session)?.current(target)
      const sheet = current && this.controls.get(current)?.sheet
      if (sheet && matchesFolderShortcut(sheet, args, scope))
        return { args, pids: [target.pid], navigation: { target, path: sheet } }
    }
    if (name === 'set_value' && controls?.path && matchesPathEdit(controls.path, args, scope))
      return {
        args: { ...args, ...target },
        pids: [target.pid],
        navigation: { target, path: { ...controls.path, edit: args.value } },
      }
    if (name === 'press_key' && controls?.path && matchesPathReturn(controls.path, args, scope))
      return {
        args: { ...args, ...target },
        pids: [target.pid],
        navigation: { target, path: controls.path },
      }
    this.rejectPathInput(target, name, args)
    return {
      args: needsBinding(args) ? { ...args, ...target } : args,
      pids: [target.pid],
      ...(risk ? { risk } : {}),
    }
  }

  private resolve(args: Args, session: Session, inherited?: DesktopWindow): DesktopWindow {
    if ('session' in args && args.session !== session) throw new Error(invalidTarget)
    if ('element_token' in args) {
      const issued = this.sessions.get(session)?.resolve(args.element_token)
      if (!issued) throw new Error(invalidToken)
      if (needsBinding(args)) {
        if (
          ('pid' in args && args.pid !== issued.pid) ||
          ('window_id' in args && args.window_id !== issued.window_id) ||
          ('scope' in args && args.scope !== 'window') ||
          (inherited && !sameWindow(inherited, issued))
        )
          throw new Error(invalidToken)
        return issued
      }
      const requested = explicitWindow(args)
      if (!requested || !sameWindow(requested, issued)) throw new Error(invalidToken)
      return issued
    }
    const requested = explicitWindow(args) ?? inherited
    if (!requested) throw new Error(invalidTarget)
    return requested
  }

  private batch(args: Args, session: Session): Prepared {
    if ('target' in args || 'element_token' in args) throw new Error(invalidTarget)
    let window = explicitWindow(args)
    const pids = new Set<number>()
    if (window) pids.add(window.pid)
    const steps = []
    let bound = false
    const risks: BatchRisk[] = []
    let changed = false
    for (const [tool, step, total] of batchSteps(args)) {
      window = this.resolve(step, session, window)
      pids.add(window.pid)
      this.rejectPathInput(window, tool, step)
      const next = actionRisk(tool, step, changed ? undefined : this.controls.get(window)?.tags)
      if (next)
        risks.push({
          risk: next,
          pid: window.pid,
          step: { index: steps.length + 1, total, tool, windowId: window.window_id },
        })
      if (windowInputs.has(tool)) changed = true
      const tokenOnly = needsBinding(step)
      bound ||= tokenOnly
      steps.push({ tool, args: tokenOnly ? { ...step, ...window } : step })
    }
    if ('observe' in args) {
      if (!objectArgs(args.observe) || 'element_token' in args.observe || 'target' in args.observe)
        throw new Error(invalidTarget)
      pids.add(this.resolve(args.observe, session, window).pid)
    }
    return {
      args: bound ? { ...args, steps } : args,
      pids: [...pids],
      ...(risks.length ? { risk: risks } : {}),
    }
  }

  observe(name: string, args: Args, result: ToolResult, scope?: string): ToolResult | undefined {
    if (result.isError !== false) return
    if (name === 'end_session') this.sessions.delete(sessionOf(args))
    if (
      name !== 'get_window_state' ||
      args.display_only === true ||
      args.include_accessibility_tree === false
    )
      return
    const window = exactWindow(args)
    if (!window) throw new Error(invalidTarget)
    const session = sessionOf(args)
    let snapshots = this.sessions.get(session)
    // A new tree replaces the old handles even when its receipt cannot be indexed.
    snapshots?.forget(window)
    if (!result.structuredJson) return
    const state: unknown = JSON.parse(result.structuredJson)
    if (!objectArgs(state) || state.pid !== window.pid || state.window_id !== window.window_id)
      throw new Error('Unexpected native window identity')
    const { elements } = state
    const controls =
      typeof state.snapshot_id === 'string' ? indexControls(state.snapshot_id, elements) : undefined
    if (scope && controls && !result.degraded && process.platform === 'darwin')
      this.candidates = new ControlSnapshot(window, session, scope, state, controls.tags, args)
    if (controls) {
      const nativeScope =
        scope &&
        process.platform === 'darwin' &&
        !result.degraded &&
        args.query == null &&
        args.region == null &&
        args.since == null
          ? scope
          : undefined
      const sheet = nativeScope ? openSheet(state, nativeScope) : undefined
      const indices = controls.pathIndices
      if (process.platform === 'darwin' && indices) this.pathFields.set(window, indices)
      const path =
        nativeScope && indices?.size === 1
          ? openPanelPath(state, indices.values().next().value!, nativeScope)
          : undefined
      this.controls.set(window, { tags: controls.tags, path, sheet })
    }
    // Native markdown reads include private structured rows for the risk check only.
    let output: ToolResult | undefined
    if (
      (args.tree_format == null || args.tree_format === 'markdown') &&
      args.full_output !== true
    ) {
      delete state.elements
      delete state.observations
      delete state.observations_truncated
      state.tree_format = 'markdown'
      const structuredJson = JSON.stringify(state)
      output = { ...result, structuredJson, rawJson: structuredJson }
    }
    if (state.snapshot_id == null) return output
    if (typeof state.snapshot_id !== 'string' || !/^s[0-9a-f]{8}$/.test(state.snapshot_id))
      throw new Error('Invalid native snapshot identity')
    if (!snapshots) {
      if (this.sessions.size >= 64) this.sessions.delete(this.sessions.keys().next().value)
      snapshots = new Snapshots()
      this.sessions.set(session, snapshots)
    }
    snapshots.bind(window, state.snapshot_id)
    return output
  }
}
