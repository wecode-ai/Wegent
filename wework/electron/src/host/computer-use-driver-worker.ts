import { CuaDriver, GetWindowStateInput, ListWindowsInput } from '@trycua/cua-driver'
import { navigateOpenPanel } from './computer-use-open-panel.js'
import { dispatchVerified } from './computer-use-clicks.js'
import { objectArgs, prepareDesktopCall } from './computer-use-delivery.js'
import {
  ComputerUseTargets,
  persistentRecording,
  type ApprovalRisk,
} from './computer-use-targets.js'
import { windowsBackgroundTools } from './computer-use-windows.js'
import { captureArguments, previewFrame } from './computer-use-preview.js'
import { DesktopApprovalError, runDesktopScript, scriptTool } from './computer-use-script.js'
import { verifyWindow, windowCheckTool } from './computer-use-window-check.js'
import {
  APP_ACCESS_DECLINED,
  isDriverRequest,
  type DriverRequest,
  type DriverResponse,
} from './computer-use-driver-protocol.js'

if (!process.send) throw new Error('Computer use driver requires a parent IPC channel')
const send = process.send.bind(process)

let driver: (ReturnType<typeof CuaDriver.create> & { uniffiDestroy?: () => void }) | null = null
let readOnlyTools = new Set<string>()
let deliveryTools = new Set<string>()
let supportsCaptureTimeout = false
const targets =
  process.platform === 'darwin' || process.platform === 'win32'
    ? new ComputerUseTargets()
    : undefined
let sequence = 0
const approvals = new Map<
  number,
  { sequence: number; decide: (allowed: boolean, error?: string) => void }
>()
const actions = new Map<number, { controller: AbortController; cancellable: boolean }>()

process.once('disconnect', () => process.exit(0))
process.on('message', (data: unknown) => {
  if (!isDriverRequest(data)) return
  if (data.method === 'decision') {
    const pending = approvals.get(data.id)
    if (pending?.sequence === data.sequence) pending.decide(data.allowed, data.error)
    return
  }
  if (data.method === 'abort') {
    const action = actions.get(data.id)
    if (action && (action.cancellable || approvals.has(data.id))) action.controller.abort()
    return
  }
  void handleRequest(data).then(
    result => respond({ id: data.id, ok: true, result }),
    error =>
      respond({
        id: data.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
  )
})

/** Stop immediately when replies can no longer reach the owning host. */
function respond(response: DriverResponse): void {
  send(response, error => {
    if (error) process.exit(1)
  })
}

/** Keep cancellation controllers in the process that owns their native calls. */
async function handleRequest(request: Exclude<DriverRequest, { method: 'abort' | 'decision' }>) {
  if (request.method === 'start') {
    // Keep native work and TCC attribution in Wework's isolated helper; never
    // discover or launch an independently installed CuaDriver.app daemon.
    driver = CuaDriver.create({ embedded: true, claudeCodeCompatibility: false })
    const catalog = JSON.parse(await driver.listToolsJson()) as {
      tools?: Array<{
        name: string
        annotations?: { readOnlyHint?: boolean }
        inputSchema?: { properties?: Record<string, unknown> }
      }>
    }
    if (!Array.isArray(catalog.tools)) throw new Error('CUA tool catalog is invalid')
    // Linux Cua rejects capture_timeout_ms. Its timeout_ms controls the tree walk only.
    const captureTimeout = catalog.tools.find(tool => tool.name === 'get_window_state')?.inputSchema
      ?.properties?.capture_timeout_ms
    supportsCaptureTimeout = objectArgs(captureTimeout) && captureTimeout.type === 'integer'
    deliveryTools =
      process.platform === 'win32'
        ? windowsBackgroundTools(catalog.tools)
        : new Set(
            catalog.tools
              .filter(tool => tool.inputSchema?.properties?.delivery_mode)
              .map(tool => tool.name)
          )
    readOnlyTools = new Set(
      catalog.tools.filter(tool => tool.annotations?.readOnlyHint === true).map(tool => tool.name)
    )
    return
  }
  if (!driver) throw new Error('Computer use driver is not running')
  if (request.method === 'shutdown') {
    for (const action of actions.values()) {
      if (action.cancellable) action.controller.abort()
    }
    await driver.shutdown()
    driver.uniffiDestroy?.()
    driver = null
    return
  }
  const controller = new AbortController()
  // Dropping a mutating Rust future can leave spawn_blocking input running and
  // skip native release cleanup. Keep its RPC pending until it actually settles;
  // the parent terminates this generation if the cancellation deadline expires.
  actions.set(request.id, {
    controller,
    cancellable:
      request.method === 'listTools' ||
      request.method === 'listWindows' ||
      request.method === 'getWindowState' ||
      request.method === 'preview' ||
      request.name === 'run_script' ||
      request.name === 'verify_state' ||
      readOnlyTools.has(request.name),
  })
  try {
    if (request.method === 'listTools') {
      const catalog = JSON.parse(await driver.listToolsJson({ signal: controller.signal }))
      if (!Array.isArray(catalog.tools)) throw new Error('CUA tool catalog is invalid')
      if (targets)
        catalog.tools = catalog.tools.filter(
          (tool: { name: string }) => !persistentRecording.has(tool.name)
        )
      // Only the host's private AppShots API may redirect screenshots to files.
      for (const tool of catalog.tools) delete tool.inputSchema?.properties?.screenshot_out_file
      catalog.tools.push(scriptTool, windowCheckTool)
      return JSON.stringify(catalog)
    }
    if (request.method === 'preview') {
      const result = await driver.callTool(
        'get_window_state',
        captureArguments(request.target, supportsCaptureTimeout),
        { signal: controller.signal }
      )
      return previewFrame(request.target, result)
    }
    if (request.method === 'listWindows')
      return await driver.listWindows(ListWindowsInput.new(request.input), {
        signal: controller.signal,
      })
    if (request.method === 'getWindowState')
      return await driver.getWindowState(GetWindowStateInput.new(request.input), {
        signal: controller.signal,
      })
    return await runTool(driver, request, controller.signal)
  } finally {
    actions.delete(request.id)
  }
}

/** Only the matching host decision can release this step, including a step in a script. */
async function askHost(
  id: number,
  tool: string,
  pids: number[],
  signal: AbortSignal,
  risk?: ApprovalRisk
) {
  const current = ++sequence
  let cancel: () => void
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      approvals.set(id, {
        sequence: current,
        decide: (allowed, error) => {
          if (allowed) resolve()
          else
            reject(
              new DesktopApprovalError(
                error === APP_ACCESS_DECLINED ? APP_ACCESS_DECLINED : 'App access denied'
              )
            )
        },
      })
      respond({ id, event: 'authorize', sequence: current, tool, pids, risk })
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    approvals.delete(id)
  }
}

/** All native input, including each isolated script step, crosses the same policy boundary. */
async function runTool(
  native: ReturnType<typeof CuaDriver.create>,
  request: Extract<DriverRequest, { method: 'callTool' }>,
  requestSignal: AbortSignal
) {
  const args: unknown = JSON.parse(request.argumentsJson)
  if (!objectArgs(args)) throw new Error('Invalid computer use arguments')
  const call = async (name: string, input: Record<string, unknown>, signal: AbortSignal) => {
    signal.throwIfAborted()
    const prepared = prepareDesktopCall(
      name,
      input,
      request.backgroundOnly !== false,
      deliveryTools
    )
    const access = targets?.prepare(name, prepared.args, request.approvalScope)
    // Only accelerate a fully matched plan. Unmatched batches retain whole-batch preflight.
    const snapshot = targets?.candidates
    // The accelerated batch pins its final diff to the input window's snapshot.
    // A separate observation window must keep its own native baseline.
    const plan =
      access?.risk &&
      (name !== 'run_steps' || prepared.target) &&
      snapshot?.plan(name, access.args, request.approvalScope)
    if (targets && !plan && !(name === 'click' && !access?.risk)) targets.candidates = undefined
    if (access?.pids) {
      await askHost(request.id, name, access.pids, signal, plan ? undefined : access.risk)
      signal.throwIfAborted()
    }
    const effective = access?.args ?? prepared.args
    if (request.preview) {
      // Token-only calls acquire a concrete window during authorization.
      const target =
        effective === prepared.args
          ? prepared.target
          : prepareDesktopCall(name, effective, request.backgroundOnly !== false, deliveryTools)
              .target
      respond({ id: request.id, event: 'target', target })
    }
    if (access?.navigation || (plan && snapshot)) {
      const action = actions.get(request.id)
      if (!action) throw new Error('Computer use action ended')
      action.cancellable = true
    }
    if (access?.navigation) {
      const { target, path } = access.navigation
      return navigateOpenPanel(
        native.callTool.bind(native),
        target,
        effective.session,
        path,
        signal
      )
    }
    if (plan && snapshot) {
      try {
        return await dispatchVerified(
          native.callTool.bind(native),
          snapshot,
          name,
          effective,
          plan,
          signal
        )
      } finally {
        if (name === 'run_steps' && targets) targets.candidates = undefined
      }
    }
    if (name === 'verify_state') {
      return verifyWindow(
        input,
        json => native.callTool('get_window_state', json, { signal }),
        signal
      )
    }
    // Stop a script between steps, but let a dispatched write finish native cleanup.
    const options =
      request.name === 'run_script' && !readOnlyTools.has(name) ? undefined : { signal }
    // Bind action risk to native controls even when the caller only asks for markdown.
    const includeElements =
      targets &&
      name === 'get_window_state' &&
      effective.display_only !== true &&
      effective.include_accessibility_tree !== false &&
      (effective.tree_format === undefined || effective.tree_format === 'markdown')
    const inputArgs = includeElements ? { ...effective, tree_format: 'both' } : effective
    const result = await native.callTool(name, JSON.stringify(inputArgs), options)
    return targets?.observe(name, effective, result, request.approvalScope) ?? result
  }
  if (request.name === 'run_script') {
    const result = await runDesktopScript(args, call, requestSignal)
    // The bridge consumes structuredJson. Avoid copying identical multi-MiB strings over IPC.
    if (
      result.structuredJson &&
      result.text === result.structuredJson &&
      result.rawJson === result.text
    )
      return { ...result, text: '', rawJson: '' }
    return result
  }
  return call(request.name, args, requestSignal)
}
