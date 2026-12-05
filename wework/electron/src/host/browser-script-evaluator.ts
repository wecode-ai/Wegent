import type { WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import {
  acquireDebuggerSession,
  type DebuggerLease,
  type DebuggerSession,
} from './debugger-session.js'
import { approvalTargetChanged } from './browser-approved-targets.js'

export interface BrowserScriptEvaluationOptions {
  awaitPromise?: boolean
  readOnly?: boolean
  timeoutMs?: number
  signal?: AbortSignal
  captureDomApproval?: boolean
  approvedDomTarget?: BrowserDomApprovalTarget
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

export class BrowserScriptEvaluator {
  private readonly actions = new Set<Promise<void>>()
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
        ? await this.evaluateApproved(target, approved, actionExpression, timeoutMs, options.signal)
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
          const exposed = await target.sendCommand('Runtime.callFunctionOn', {
            objectId: result.objectId,
            functionDeclaration:
              'function () { const { approvalTarget, ...response } = this; return response }',
            returnByValue: true,
            awaitPromise: false,
            userGesture: false,
          })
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
    signal?: AbortSignal
  ) {
    const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs
    const preceding = this.approvedTail
    let release!: () => void
    this.approvedTail = new Promise<void>(resolve => {
      release = resolve
    })
    await preceding
    let envelopeId: string | undefined
    try {
      if (signal?.aborted) throw new Error('Browser operation cancelled')
      approved.assertCurrent(this.contents)
      if (deadline <= performance.now())
        throw new Error('Timed out waiting for embedded browser evaluation')
      const nonce = JSON.stringify(randomUUID())
      // Chromium's console result is private to the debugger until the timed
      // evaluation consumes it. callFunctionOn itself has no execution timeout.
      // Restore the retained object and run the mutation via Runtime.evaluate.
      const restored = await target
        .sendCommand('Runtime.callFunctionOn', {
          objectId: approved.objectId,
          functionDeclaration: `function () { 'use strict'; return { nonce: ${nonce}, target: this.approvalTarget } }`,
          objectGroup: 'console',
          returnByValue: false,
          awaitPromise: false,
          userGesture: false,
        })
        .catch(() => {
          throw approvalTargetChanged('The approved browser target could not be restored.')
        })
      envelopeId = restored.result?.objectId
      if (restored.exceptionDetails || !envelopeId) {
        throw approvalTargetChanged('The approved browser target could not be restored.')
      }
      if (signal?.aborted) throw new Error('Browser operation cancelled')
      const remaining = Math.ceil(deadline - performance.now())
      if (remaining <= 0) throw new Error('Timed out waiting for embedded browser evaluation')
      const evaluated = await target.sendCommand('Runtime.evaluate', {
        expression: `(() => { 'use strict'; const envelope = typeof $_ === 'undefined' ? null : $_; if (!envelope || envelope.nonce !== ${nonce} || !envelope.target) return { approvalReplayUnavailable: true }; const __WEWORK_APPROVED_DOM_TARGET__ = envelope.target; envelope.target = null; envelope.nonce = null; return (${expression}) })()`,
        includeCommandLineAPI: true,
        returnByValue: true,
        awaitPromise: false,
        userGesture: true,
        ...(Number.isFinite(remaining) ? { timeout: remaining } : {}),
      })
      if (evaluated.result?.value?.approvalReplayUnavailable === true) {
        throw approvalTargetChanged('The approved browser target could not be restored.')
      }
      return evaluated
    } finally {
      if (envelopeId) {
        // Also clear the reference if the timed evaluation never started.
        void target
          .sendCommand('Runtime.callFunctionOn', {
            objectId: envelopeId,
            functionDeclaration: 'function () { this.target = null; this.nonce = null }',
            objectGroup: 'wework-approval-cleanup',
            returnByValue: true,
          })
          .catch(() => undefined)
        void target
          .sendCommand('Runtime.releaseObject', { objectId: envelopeId })
          .catch(() => undefined)
      }
      release()
    }
  }

  async afterActions<T>(operation: () => Promise<T>): Promise<T> {
    // Host-driven navigation must not destroy an action's pending CDP response.
    while (this.actions.size) await Promise.all([...this.actions])
    return operation()
  }
}
