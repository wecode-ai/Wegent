import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { withDebuggerSession, type DebuggerSession } from './debugger-session.js'
import { browserCommand, cleanupBrowserCommand } from './browser-debugger-command.js'
import { withTimeout } from './browser-operation-timeout.js'
import { MAX_WEB_TOOL_ARGUMENTS_CHARS } from './browser-site-access.js'
import { staleTab } from './browser-tab-actions.js'

interface WebTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}
interface Registration {
  tool: WebTool
  signature: string
}
interface PageTools {
  frameId: string
  loaderId: string
  documentId: string
  tools: Map<string, Registration>
}

interface ToolContext {
  page: WebContents
  documentId: string
  options: Record<string, unknown>
  signal: AbortSignal
  valid: () => boolean
}

function fail(code: string, message: string) {
  return { ok: false, error: { code, message, recoverable: false } }
}

function collect(
  tools: Map<string, Registration>,
  items: unknown,
  frameId: string,
  removed: boolean
) {
  if (!Array.isArray(items)) return
  for (const item of items) {
    if (item?.frameId !== frameId || typeof item.name !== 'string') continue
    if (removed) {
      tools.delete(item.name)
      continue
    }
    if (
      tools.size >= 64 ||
      !item.name ||
      item.name.length > 160 ||
      /[\p{Cc}\p{Cf}]/u.test(item.name) ||
      item.annotations?.debugging ||
      typeof item.description !== 'string' ||
      item.description.length > 4096
    )
      continue
    const tool = {
      name: item.name,
      description: item.description,
      inputSchema: item.inputSchema ?? {},
    }
    const signature = JSON.stringify([tool, item.backendNodeId, item.annotations, item.toolId])
    if (signature.length <= 12288) tools.set(tool.name, { tool, signature })
  }
}

/** Chromium 150 addresses invocations by frame and name. Re-read registrations
 * inside the same debugger lease and compare the exact definition before invoking. */
export class BrowserWebTools {
  private readonly inventories = new WeakMap<WebContents, PageTools>()

  async dispatch(context: ToolContext, call: boolean) {
    const { page, documentId, valid, options, signal } = context
    const inventory = this.inventories.get(page)
    const requested = inventory?.tools.get(String(options.toolId))
    if (
      call &&
      (!requested ||
        inventory?.documentId !== documentId ||
        requested.tool.name !== options.name ||
        !options.arguments ||
        typeof options.arguments !== 'object' ||
        Array.isArray(options.arguments))
    ) {
      return fail('web_tool_changed', 'List the tools again on this document.')
    }
    if (call) {
      try {
        if (JSON.stringify(options.arguments).length > MAX_WEB_TOOL_ARGUMENTS_CHARS) {
          return fail(
            'invalid_arguments',
            `Web tool arguments exceed the reviewable approval limit (${MAX_WEB_TOOL_ARGUMENTS_CHARS} characters).`
          )
        }
      } catch {
        return fail('invalid_arguments', 'Web tool arguments must be a JSON object.')
      }
    }
    return withDebuggerSession(page, async session => {
      const { frameTree } = await browserCommand(session, 'Page.getFrameTree', undefined, signal)
      const { id: frameId, loaderId } = frameTree.frame
      if (
        !valid() ||
        (call && (inventory?.frameId !== frameId || inventory?.loaderId !== loaderId))
      )
        return staleTab()
      const current = new Map<string, Registration>()
      const receive = (_: unknown, method: string, params: Record<string, unknown>) => {
        if (method === 'WebMCP.toolsAdded' || method === 'WebMCP.toolsRemoved')
          collect(current, params.tools, frameId, method === 'WebMCP.toolsRemoved')
      }
      let pendingCancelInvocationId: string | undefined
      page.debugger.on('message', receive)
      try {
        try {
          await browserCommand(session, 'WebMCP.enable', undefined, signal)
        } catch (error) {
          if (signal.aborted) throw error
          return fail('webmcp_unavailable', 'This browser does not expose the WebMCP protocol.')
        }
        // Flush the initial toolsAdded callbacks and revalidate the document.
        const tree = await browserCommand(session, 'Page.getFrameTree', undefined, signal)
        if (!valid() || tree.frameTree.frame.loaderId !== loaderId) return staleTab()
        if (!call) return this.list(context, frameId, loaderId, current)
        if (!requested || current.get(requested.tool.name)?.signature !== requested.signature)
          return fail('web_tool_changed', 'The tool registration changed. Review a new list.')
        return await this.invoke(context, session, frameId, requested.tool.name, invocationId => {
          pendingCancelInvocationId = invocationId
        })
      } finally {
        page.debugger.off('message', receive)
        await Promise.all([
          pendingCancelInvocationId
            ? cleanupBrowserCommand(session, 'WebMCP.cancelInvocation', {
                invocationId: pendingCancelInvocationId,
              })
            : Promise.resolve(),
          cleanupBrowserCommand(session, 'WebMCP.disable'),
        ])
      }
    })
  }

  private list(
    { page, documentId }: ToolContext,
    frameId: string,
    loaderId: string,
    current: Map<string, Registration>
  ) {
    const entries = new Map<string, Registration>()
    const tools = Array.from(current.values(), entry => {
      const toolId = randomUUID()
      entries.set(toolId, entry)
      return { ...entry.tool, toolId }
    })
    this.inventories.set(page, { frameId, loaderId, documentId, tools: entries })
    return { ok: true, kind: 'browser.webTools', documentId, untrusted: true, tools }
  }

  private async invoke(
    { page, options, valid, signal }: ToolContext,
    session: DebuggerSession,
    frameId: string,
    toolName: string,
    onCancel: (invocationId: string) => void
  ) {
    let invocationId: string | undefined
    let settled = false
    let toolResponded = false
    let complete!: (event: Record<string, unknown>) => void
    const earlyResponses = new Map<string, Record<string, unknown>>()
    const response = new Promise<Record<string, unknown>>(resolve => {
      complete = event => {
        if (settled) return
        settled = true
        resolve(event)
      }
    })
    const receive = (_: unknown, method: string, event: Record<string, unknown>) => {
      if (method !== 'WebMCP.toolResponded') return
      const id = typeof event.invocationId === 'string' ? event.invocationId : undefined
      if (!id) return
      if (invocationId) {
        if (id === invocationId) {
          toolResponded = true
          complete(event)
        }
        return
      }
      if (earlyResponses.size < 32) earlyResponses.set(id, event)
    }
    const changed = () => complete({ status: 'Canceled' })
    const inPageNavigation = (_event: unknown, _url: string, isMainFrame: boolean) => {
      if (isMainFrame) changed()
    }
    const startNavigation = (
      details: unknown,
      _url?: string,
      _isInPlace?: boolean,
      isMainFrame?: boolean
    ) => {
      const mainFrame =
        typeof details === 'object' &&
        details !== null &&
        'isMainFrame' in details &&
        (details as { isMainFrame?: unknown }).isMainFrame === true
      if (mainFrame || isMainFrame === true) changed()
    }
    page.debugger.on('message', receive)
    page.once('destroyed', changed)
    page.on('did-navigate', changed)
    page.on('did-navigate-in-page', inPageNavigation)
    page.on('did-start-navigation', startNavigation)
    try {
      if (!valid()) return staleTab()
      const started = session.sendCommand('WebMCP.invokeTool', {
        frameId,
        toolName,
        input: options.arguments,
      })
      try {
        const invocation = await withTimeout(started, undefined, 'Web tool cancelled', signal)
        invocationId = invocation.invocationId
        const early = invocationId ? earlyResponses.get(invocationId) : undefined
        earlyResponses.clear()
        if (early) {
          toolResponded = true
          complete(early)
        }
      } catch (error) {
        // Abort may precede the invocation receipt. Only cancel the exact late ID.
        void started.then(
          ({ invocationId }) =>
            cleanupBrowserCommand(session, 'WebMCP.cancelInvocation', { invocationId }),
          () => {}
        )
        throw error
      }
      const event = await withTimeout(response, undefined, 'Tool invocation cancelled', signal)
      if (!valid()) return staleTab()
      if (event.status !== 'Completed') {
        if (toolResponded) invocationId = undefined
        return fail('web_tool_failed', 'The site cancelled or failed this tool invocation.')
      }
      invocationId = undefined
      const output =
        typeof event.output === 'string' ? event.output : JSON.stringify(event.output ?? null)
      return {
        ok: true,
        kind: 'browser.webToolResult',
        untrusted: true,
        output: output.slice(0, 32000),
        truncated: output.length > 32000,
      }
    } catch {
      return fail(
        'web_tool_failed',
        'The website did not complete the requested tool. Check its state before retrying.'
      )
    } finally {
      page.debugger.off('message', receive)
      page.off('destroyed', changed)
      page.off('did-navigate', changed)
      page.off('did-navigate-in-page', inPageNavigation)
      page.off('did-start-navigation', startNavigation)
      if (invocationId && !toolResponded) onCancel(invocationId)
    }
  }
}
