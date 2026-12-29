import type { WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import {
  acquireDebuggerSession,
  type DebuggerLease,
  type DebuggerSession,
} from './debugger-session.js'
import { approvalTargetChanged } from './browser-approved-targets.js'
import { withTimeout } from './browser-operation-timeout.js'

const EVALUATION_TIMEOUT_MESSAGE = 'Timed out waiting for embedded browser evaluation'

function remainingEvaluationMs(deadline: number, signal?: AbortSignal): number | undefined {
  if (signal?.aborted) throw new Error('Browser operation cancelled')
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) throw new Error(EVALUATION_TIMEOUT_MESSAGE)
  return Number.isFinite(remaining) ? remaining : undefined
}

export interface BrowserScriptEvaluationOptions {
  awaitPromise?: boolean
  readOnly?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  captureDomApproval?: boolean
  approvedDomTarget?: BrowserDomApprovalTarget
  beforeApprovedReplay?: () => void
}

const DOM_APPROVAL_TARGET = Symbol('domApprovalTarget')

/** Retain the actual DOM references in Chromium for the lifetime of one approval. */
export class BrowserDomApprovalTarget {
  constructor(
    private readonly contents: WebContents,
    private readonly lease: DebuggerLease,
    readonly objectId: string
  ) {}

  assertCurrent(contents: WebContents): void {
    if (contents !== this.contents || !this.lease.isActive()) {
      throw approvalTargetChanged('The approved browser document is no longer available.')
    }
  }

  release(): void {
    if (this.lease.isActive()) {
      void this.lease.session
        .sendCommand('Runtime.releaseObject', { objectId: this.objectId })
        .catch(() => undefined)
    }
    this.lease.release()
  }
}

export function takeDomApprovalTarget(
  result: Record<string, unknown>
): BrowserDomApprovalTarget | null {
  const value = (result as Record<symbol, BrowserDomApprovalTarget | undefined>)[
    DOM_APPROVAL_TARGET
  ]
  delete (result as Record<symbol, unknown>)[DOM_APPROVAL_TARGET]
  return value ?? null
}

export class BrowserExpressionError extends Error {
  constructor(
    readonly kind: 'read_only_rejected' | 'javascript_exception',
    message: string
  ) {
    super(message)
  }
}

/** Evaluate a synchronous, host-owned helper outside the site's JS world. Hidden
 * guests use the same Chromium reply channel as the main-world evaluator. */
export async function evaluateIsolated<T>(
  contents: WebContents,
  expression: string,
  valid: () => boolean,
  signal?: AbortSignal
): Promise<T | null> {
  const deadline = performance.now() + 10000
  const lease = acquireDebuggerSession(contents)
  try {
    const { session } = lease
    const remaining = () => remainingEvaluationMs(deadline, signal)
    const { frameTree } = await withTimeout(
      session.sendCommand('Page.getFrameTree'),
      remaining(),
      EVALUATION_TIMEOUT_MESSAGE,
      signal
    )
    if (!lease.isActive() || !valid()) return null
    const { executionContextId } = await withTimeout(
      session.sendCommand('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id,
        worldName: 'wework.browser.document',
      }),
      remaining(),
      EVALUATION_TIMEOUT_MESSAGE,
      signal
    )
    if (!Number.isInteger(executionContextId) || !lease.isActive() || !valid()) return null
    // Keep the mutation lease until Chromium actually completes or terminates the script.
    const { result, exceptionDetails } = await session.sendCommand('Runtime.evaluate', {
      expression,
      contextId: executionContextId,
      returnByValue: true,
      awaitPromise: false,
      userGesture: false,
      timeout: remaining(),
    })
    if (exceptionDetails)
      throw new BrowserExpressionError('javascript_exception', 'Browser document operation failed.')
    return lease.isActive() && valid() ? (result.value as T) : null
  } finally {
    lease.release()
  }
}

export class BrowserScriptEvaluator {
  private readonly actions = new Set<Promise<void>>()
  private approvalSlot?: string
  private approvalSequence = 0
  private approvedTail: Promise<void> = Promise.resolve()

  constructor(private readonly contents: WebContents) {}

  async evaluate(
    expression: string,
    options: BrowserScriptEvaluationOptions = {}
  ): Promise<unknown> {
    if (options.signal?.aborted) {
      throw new Error('Browser operation cancelled')
    }
    const awaitPromise = options.readOnly ? false : (options.awaitPromise ?? true)
    const timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.ceil(options.timeoutMs)
        : undefined
    const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs
    let complete: (() => void) | undefined
    const action = !awaitPromise
      ? new Promise<void>(resolve => {
          complete = resolve
        })
      : null
    if (action) this.actions.add(action)
    let lease: DebuggerLease | undefined
    let retained = false
    try {
      lease = acquireDebuggerSession(this.contents)
      if (options.signal?.aborted) throw new Error('Browser operation cancelled')
      const target = lease.session
      const approved = options.approvedDomTarget
      approved?.assertCurrent(this.contents)
      const capture = options.captureDomApproval && !approved
      const actionExpression =
        capture || approved ? expression.trimStart().replace(/^;/, '') : expression
      // Ordinary action results remain a single round-trip. Only a result
      // requiring approval retains a remote object with actual DOM references.
      const evaluated = approved
        ? await this.evaluateApproved(
            target,
            approved,
            actionExpression,
            timeoutMs,
            options.signal,
            options.beforeApprovedReplay
          )
        : await target.sendCommand('Runtime.evaluate', {
            expression: capture
              ? `(() => { const result = (${actionExpression}); return result.approvalTarget ? result : JSON.stringify(result) })()`
              : expression,
            returnByValue: !capture,
            awaitPromise,
            userGesture: !options.readOnly,
            ...(options.readOnly ? { throwOnSideEffect: true } : {}),
            ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
          })
      const { result, exceptionDetails } = evaluated
      if (exceptionDetails) {
        const description = exceptionDetails.exception?.description ?? exceptionDetails.text
        if (options.readOnly) {
          const rejected = /^EvalError: Possible side-effect in debug-evaluate(?:\n|$)/.test(
            description
          )
          throw new BrowserExpressionError(
            rejected ? 'read_only_rejected' : 'javascript_exception',
            rejected
              ? 'Read-only browser evaluation rejected'
              : 'Browser expression evaluation failed'
          )
        }
        throw new Error(description)
      }
      if (capture && result.objectId) {
        const handle = new BrowserDomApprovalTarget(this.contents, lease, result.objectId)
        try {
          const remaining = remainingEvaluationMs(deadline, options.signal)
          const exposed = await withTimeout(
            target.sendCommand('Runtime.callFunctionOn', {
              objectId: result.objectId,
              functionDeclaration:
                'function () { const { approvalTarget, ...response } = this; return response }',
              returnByValue: true,
              awaitPromise: false,
              userGesture: false,
            }),
            remaining,
            EVALUATION_TIMEOUT_MESSAGE,
            options.signal
          )
          if (
            exposed.exceptionDetails ||
            exposed.result?.value?.error?.code !== 'approval_required'
          ) {
            throw approvalTargetChanged('The browser approval target could not be captured.')
          }
          if (options.signal?.aborted) throw new Error('Browser operation cancelled')
          const value = exposed.result.value as Record<string, unknown>
          Object.defineProperty(value, DOM_APPROVAL_TARGET, { value: handle, configurable: true })
          retained = true
          return value
        } finally {
          if (!retained) handle.release()
        }
      }
      return capture && typeof result.value === 'string' ? JSON.parse(result.value) : result.value
    } catch (error) {
      console.warn('[embedded-browser-evaluation]', {
        contentsId: this.contents.id,
        awaitPromise,
        pendingActions: this.actions.size,
        error: options.readOnly
          ? 'Read-only browser evaluation failed'
          : error instanceof Error
            ? error.message
            : String(error),
      })
      throw error
    } finally {
      if (!retained) lease?.release()
      if (action) {
        this.actions.delete(action)
        complete?.()
      }
    }
  }

  private async evaluateApproved(
    target: DebuggerSession,
    approved: BrowserDomApprovalTarget,
    expression: string,
    timeoutMs?: number,
    signal?: AbortSignal,
    beforeApprovedReplay?: () => void
  ) {
    const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs
    const preceding = this.approvedTail
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    this.approvedTail = preceding.then(() => gate)
    const slot = (this.approvalSlot ??= `__weworkApproval_${randomUUID().replaceAll('-', '')}`)
    const sequence = ++this.approvalSequence
    const nonce = JSON.stringify(randomUUID())
    let restoreStarted = false
    let consumed = false
    const remainingTimeout = () => remainingEvaluationMs(deadline, signal)
    const restoreTarget = async () => {
      const timeout = remainingTimeout()
      approved.assertCurrent(this.contents)
      restoreStarted = true
      const response = await withTimeout(
        target
          .sendCommand('Runtime.callFunctionOn', {
            objectId: approved.objectId,
            functionDeclaration: `function () { 'use strict'; if (typeof ${slot} === 'undefined') return null; if (${slot}.sequence >= ${sequence}) return false; ${slot} = { sequence: ${sequence}, nonce: ${nonce}, target: this.approvalTarget }; return true }`,
            returnByValue: true,
            awaitPromise: false,
            userGesture: false,
          })
          .catch(() => {
            throw approvalTargetChanged('The approved browser target could not be restored.')
          }),
        timeout,
        EVALUATION_TIMEOUT_MESSAGE,
        signal
      )
      if (response.exceptionDetails) {
        throw approvalTargetChanged('The approved browser target could not be restored.')
      }
      if (response.result?.subtype === 'null') return false
      if (response.result?.value !== true) {
        throw approvalTargetChanged('The approved browser target could not be restored.')
      }
      return true
    }
    try {
      await withTimeout(preceding, remainingTimeout(), EVALUATION_TIMEOUT_MESSAGE, signal)
      // A debugger-created lexical binding has no page global property and is
      // reused for this document. Keep the actual mutation in Runtime.evaluate:
      // callFunctionOn itself has no native execution timeout.
      if (!(await restoreTarget())) {
        const timeout = remainingTimeout()
        const initialized = await withTimeout(
          target.sendCommand('Runtime.evaluate', {
            expression: `let ${slot} = { sequence: 0, target: null }; true`,
            returnByValue: true,
            awaitPromise: false,
            userGesture: false,
            ...(timeout !== undefined ? { timeout } : {}),
          }),
          timeout,
          EVALUATION_TIMEOUT_MESSAGE,
          signal
        )
        if (initialized.exceptionDetails || initialized.result?.value !== true) {
          throw approvalTargetChanged('The approved browser target could not be restored.')
        }
        if (!(await restoreTarget())) {
          throw approvalTargetChanged('The approved browser target could not be restored.')
        }
      }
      const timeout = remainingTimeout()
      approved.assertCurrent(this.contents)
      beforeApprovedReplay?.()
      const evaluated = await target.sendCommand('Runtime.evaluate', {
        expression: `(() => { 'use strict'; const envelope = typeof ${slot} === 'undefined' ? null : ${slot}; if (!envelope || envelope.sequence !== ${sequence} || envelope.nonce !== ${nonce} || !envelope.target) return { approvalReplayUnavailable: true }; const __WEWORK_APPROVED_DOM_TARGET__ = envelope.target; envelope.target = null; return (${expression}) })()`,
        returnByValue: true,
        awaitPromise: false,
        userGesture: true,
        ...(timeout !== undefined ? { timeout } : {}),
      })
      if (evaluated.result?.value?.approvalReplayUnavailable === true) {
        throw approvalTargetChanged('The approved browser target could not be restored.')
      }
      consumed = !evaluated.exceptionDetails
      return evaluated
    } finally {
      try {
        if (restoreStarted && !consumed) {
          // Leave the sequence in the slot after cleanup so delayed restores
          // cannot replace a newer target. Cleanup itself has a bounded wait.
          const timeout = Number.isFinite(deadline)
            ? Math.max(1, Math.ceil(deadline - performance.now()))
            : 1_000
          await withTimeout(
            target.sendCommand('Runtime.evaluate', {
              expression: `if (typeof ${slot} !== 'undefined' && ${slot}.sequence <= ${sequence}) ${slot} = { sequence: ${sequence}, target: null }; true`,
              returnByValue: true,
              awaitPromise: false,
              userGesture: false,
              timeout,
            }),
            timeout,
            EVALUATION_TIMEOUT_MESSAGE
          )
        }
      } catch {
        // The document or debugger may have closed during cleanup.
      } finally {
        release()
      }
    }
  }

  async afterActions<T>(operation: () => Promise<T>): Promise<T> {
    // Host-driven navigation must not destroy an action's pending CDP response.
    while (this.actions.size) await Promise.all([...this.actions])
    return operation()
  }
}
