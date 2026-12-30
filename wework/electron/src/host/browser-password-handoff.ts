import type { WebContents } from 'electron'
import { acquireDebuggerSession, type DebuggerLease } from './debugger-session.js'
import { withTimeout } from './browser-operation-timeout.js'

type Send = DebuggerLease['session']['sendCommand']
type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] }
type Renderer = {
  targetId: string
  send: Send
  frames: Set<string>
  contexts: Map<string, number>
  paused: boolean
  ready: () => void
  waiting: Promise<void>
}

// A closed component can hide a password even from a capturing preload. Read
// only a verdict in the isolated world, never the value or a serialized DOM.
const checkOpaqueInputs = `function (...inputs) {
  return inputs.every(field => {
    if (field.localName !== 'input' || !field.value) return true
    for (let root = field.getRootNode(); root.nodeType === 11; root = root.host.getRootNode()) {
      if (root.mode === 'closed') {
        // Closed roots retarget input events, so a revealed password may
        // be indistinguishable from an ordinary text field here.
        return field.type !== 'password' && field.type !== 'text' &&
          !/password|passwd|otp|one-time-code/i.test(field.autocomplete + ' ' + field.name)
      }
    }
    return true
  })
}`

async function checkInputs({ send, frames, contexts, targetId }: Renderer) {
  let seen = 0
  for (const id of frames) {
    const contextId = contexts.get(id)
    if (!contextId) return false
    const { result } = await send('Runtime.evaluate', {
      contextId,
      expression: 'document[Symbol.for("wework.browser.checkPasswordFields")]()',
      returnByValue: true,
    })
    if (!Number.isSafeInteger(result.value) || result.value < 0) return false
    seen += result.value
  }
  await send('DOM.enable')
  await send('DOM.getDocument', { depth: 0 })
  const { searchId, resultCount } = await send('DOM.performSearch', {
    query: '<input>',
    includeUserAgentShadowDOM: false,
  })
  // Chromium's search pierces author shadow roots. Only resolve nodes when
  // the preload couldn't account for every input in this renderer.
  if (resultCount === seen) return true
  if (resultCount < seen || !Number.isSafeInteger(resultCount)) return false
  const executionContextId = contexts.get(targetId)
  for (let fromIndex = 0; fromIndex < resultCount; fromIndex += 16) {
    const toIndex = Math.min(fromIndex + 16, resultCount)
    const { nodeIds } = await send('DOM.getSearchResults', { searchId, fromIndex, toIndex })
    if (nodeIds.length !== toIndex - fromIndex) return false
    const args = await Promise.all(
      nodeIds.map(async (nodeId: number) => {
        const { object } = await send('DOM.resolveNode', { nodeId, executionContextId })
        if (!object.objectId) throw new Error('Missing handoff input')
        return { objectId: object.objectId }
      })
    )
    const { result } = await send('Runtime.callFunctionOn', {
      executionContextId,
      functionDeclaration: checkOpaqueInputs,
      arguments: args,
      returnByValue: true,
    })
    if (result.value !== true) return false
  }
  return true
}

function frameIds(tree: FrameTree) {
  const ids = new Set<string>()
  const stack = [tree]
  while (stack.length) {
    const node = stack.pop()!
    ids.add(node.frame.id)
    if (node.childFrames) stack.push(...node.childFrames)
  }
  return ids
}

// Separate child sessions keep the debugger domains and object lifetimes
// independent of any other consumers of the guest's debugger lease.
async function attach(
  lease: DebuggerLease,
  targetId: string,
  renderers: Map<string, Renderer>,
  signal: AbortSignal
) {
  signal.throwIfAborted()
  const { sessionId: id } = await lease.session.sendCommand('Target.attachToTarget', {
    targetId,
    flatten: true,
  })
  if (signal.aborted) {
    if (lease.session.isAttached())
      await lease.session.sendCommand('Target.detachFromTarget', { sessionId: id })
    throw new Error('Handoff cancelled')
  }
  const send: Send = async (method, params) => {
    signal.throwIfAborted()
    return lease.session.sendCommand(method, params, id)
  }
  let ready!: () => void
  const waiting = new Promise<void>(resolve => {
    ready = resolve
  })
  const renderer: Renderer = {
    targetId,
    send,
    frames: new Set(),
    contexts: new Map(),
    paused: false,
    ready,
    waiting,
  }
  renderers.set(id, renderer)
  const { frameTree } = await send('Page.getFrameTree')
  if (frameTree.frame.id !== targetId) throw new Error('Handoff target changed')
  renderer.frames = frameIds(frameTree)
  await send('Runtime.enable')
  await send('Debugger.enable')
  return renderer
}

async function inspect(
  lease: DebuggerLease,
  renderers: Map<string, Renderer>,
  count: number,
  controller: AbortController
) {
  const { targetInfo } = await lease.session.sendCommand('Target.getTargetInfo')
  const root = await attach(lease, targetInfo.targetId, renderers, controller.signal)
  const known = new Set(root.frames)
  if (known.size < count) {
    const { targetInfos } = await root.send('Target.getTargets', { filter: [{ type: 'iframe' }] })
    const children = new Map<string, string[]>()
    for (const { targetId, parentFrameId } of targetInfos) {
      const list = children.get(parentFrameId) ?? []
      list.push(targetId)
      children.set(parentFrameId, list)
    }
    // Only follow descendants of this tab, including nested process boundaries.
    for (const parent of known) {
      for (const target of children.get(parent) ?? []) {
        if (known.has(target)) continue
        const child = await attach(lease, target, renderers, controller.signal)
        for (const id of child.frames) known.add(id)
      }
    }
  }
  if (known.size !== count) return false
  const targets = [...renderers.values()]
  await Promise.all(
    targets.map(async r => {
      // Disabling script execution drops callbacks. A debugger pause instead
      // defers them until the synchronous handoff decision has been committed.
      const contextId = r.contexts.get(r.targetId)
      if (!contextId) throw new Error('Missing isolated preload')
      void r.send('Runtime.evaluate', { contextId, expression: 'debugger;' }).then(
        () => controller.abort(),
        () => controller.abort()
      )
      await r.waiting
    })
  )
  for (const target of targets) if (!(await checkInputs(target))) return false
  return targets.every(r => r.paused)
}

export async function withPausedPasswordCheck(
  guest: WebContents,
  signal: AbortSignal,
  complete: () => boolean,
  deadline = performance.now() + 2000
) {
  if (signal.aborted || performance.now() >= deadline) return false
  const frames = guest.mainFrame.framesInSubtree
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const renderers = new Map<string, Renderer>()
  const lease = acquireDebuggerSession(guest)
  const message = (
    _: Electron.Event,
    method: string,
    params: {
      context?: { id: number; name: string; auxData?: { type: string; frameId: string } }
      sessionId?: string
    },
    id: string
  ) => {
    if (
      method === 'Target.detachedFromTarget' &&
      params.sessionId &&
      renderers.has(params.sessionId)
    )
      cancel()
    const r = renderers.get(id)
    if (!r) return
    if (method === 'Runtime.executionContextCreated') {
      const c = params.context
      if (c?.name === 'Electron Isolated Context' && c.auxData?.type === 'isolated')
        r.contexts.set(c.auxData.frameId, c.id)
    }
    if (method === 'Debugger.paused') {
      r.paused = true
      r.ready()
    }
    if (method === 'Debugger.resumed' || method === 'Runtime.executionContextsCleared') cancel()
  }
  guest.debugger.on('message', message)
  guest.debugger.once('detach', cancel)
  guest.once('destroyed', cancel)
  guest.once('frame-created', cancel)
  guest.once('did-start-navigation', cancel)
  guest.once('did-frame-navigate', cancel)
  signal.addEventListener('abort', cancel)
  try {
    const safe = await withTimeout(
      inspect(lease, renderers, frames.length, controller),
      deadline - performance.now(),
      'Handoff check timed out',
      controller.signal
    )
    if (
      !safe ||
      performance.now() >= deadline ||
      controller.signal.aborted ||
      signal.aborted ||
      !lease.isActive() ||
      guest.isDestroyed()
    )
      return false
    const current = guest.mainFrame.framesInSubtree
    return (
      frames.length === current.length &&
      frames.every((f, i) => f === current[i] && !f.detached && !f.isDestroyed()) &&
      complete()
    )
  } finally {
    controller.abort()
    signal.removeEventListener('abort', cancel)
    guest.removeListener('destroyed', cancel)
    guest.removeListener('frame-created', cancel)
    guest.removeListener('did-start-navigation', cancel)
    guest.removeListener('did-frame-navigate', cancel)
    guest.debugger.off('message', message)
    guest.debugger.off('detach', cancel)
    try {
      if (lease.isActive()) {
        // Detaching destroys only our child sessions. Explicitly resume as
        // well so a shared debugger can't retain a paused target.
        const cleanup = [...renderers].map(async ([sessionId, r]) => {
          if (r.paused)
            await withTimeout(
              lease.session.sendCommand('Debugger.resume', {}, sessionId),
              250,
              'Resume timed out'
            ).catch(() => undefined)
          if (lease.isActive())
            await lease.session.sendCommand('Target.detachFromTarget', { sessionId })
        })
        await withTimeout(Promise.allSettled(cleanup), 500, 'Handoff cleanup timed out').catch(
          () => undefined
        )
      }
    } finally {
      lease.release()
    }
  }
}
