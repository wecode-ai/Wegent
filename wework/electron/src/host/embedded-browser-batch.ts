import { setTimeout as delay } from 'node:timers/promises'
import { BROWSER_OPERATION_DEADLINE } from './browser-operation-timeout.js'

export interface EmbeddedBrowserBatchStepRequest {
  action: string
  label?: string
  browserSessionId?: string
  timeoutMs?: number
  cursorTimeoutMs?: number
  waitForTargetMs?: number
  selector?: string
  role?: string
  name?: string
  exact?: boolean
  options?: Record<string, unknown>
  [key: string]: unknown
}

export interface EmbeddedBrowserBatchRequest extends EmbeddedBrowserBatchStepRequest {
  steps?: EmbeddedBrowserBatchStepRequest[]
  inspectAfter?: boolean
  inspectOptions?: Record<string, unknown>
  autoSettle?: boolean
  settleMs?: number
}

export interface EmbeddedBrowserBatchHost {
  has(label: string): boolean
  activeLabel(baseLabel: string): string
  guestIdentity?(label: string): number | null
  isAgentControlPaused(label: string): boolean
  withBrowserSession<T>(label: string, operation: () => Promise<T>): Promise<T>
  dispatchWithApproval(
    baseLabel: string,
    label: string,
    request: EmbeddedBrowserBatchStepRequest,
    signal: AbortSignal,
    deadline: number
  ): Promise<unknown>
  waitForSettle?(
    label: string,
    timeoutMs: number,
    quietMs: number,
    signal: AbortSignal
  ): Promise<void>
  dispatchInspect(
    baseLabel: string,
    label: string,
    options: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal,
    expectedGuestId?: number | null
  ): Promise<unknown>
  isMutatingAction(action: string): boolean
  approvalTargetChangedResult(action: string, message: string): Record<string, unknown>
  agentControlPausedResult(action: string): Record<string, unknown>
}

const MAX_BATCH_STEPS = 10
const DEFAULT_BATCH_TIMEOUT_MS = 30_000
const MAX_BATCH_TIMEOUT_MS = 40_000
const DEFAULT_BATCH_CURSOR_TIMEOUT_MS = 1_500
const DEFAULT_BATCH_TARGET_WAIT_MS = 1_500
const MAX_BATCH_TARGET_WAIT_MS = 5_000
const BATCH_TARGET_POLL_MS = 60
const DEFAULT_BATCH_SETTLE_MS = 800
const MAX_BATCH_SETTLE_MS = 3_000
const DEFAULT_BATCH_SETTLE_QUIET_MS = 150
const RETRYABLE_DYNAMIC_TARGET_CODES = new Set([
  'element_not_found',
  'element_not_visible',
  'element_occluded',
  'element_not_actionable',
])
const RETRYABLE_INSPECTED_TARGET_CODES = new Set([
  'element_not_visible',
  'element_occluded',
  'element_not_actionable',
])
const BATCH_ALLOWED_ACTIONS = new Set([
  'open',
  'navigate',
  'reload',
  'click',
  'nativeClick',
  'pointer',
  'typeText',
  'fill',
  'hover',
  'focus',
  'select',
  'setChecked',
  'scroll',
  'scrollIntoView',
  'press',
  'waitFor',
  'inspect',
])

interface BatchStepRecord {
  index: number
  action: string
  ok: boolean
  result: unknown
}

// Internal context for the terminal agent-state event; it is not tool output.
export const BATCH_FAILED_STEP = Symbol('batchFailedStep')
export interface EmbeddedBrowserBatchResult extends Record<string, unknown> {
  [BATCH_FAILED_STEP]?: { index: number; action: string; label: string }
}

function clampNumber(value: unknown, minimum: number, maximum: number, fallback: number): number {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(maximum, Math.max(minimum, numeric))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function remainingMsOrAbort(deadline: number, controller: AbortController): number {
  if (controller.signal.reason === BROWSER_OPERATION_DEADLINE) return 0
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining > 0) return remaining
  // An evaluation can time out before the timer runs. Cancel before cleanup clears it.
  controller.abort(BROWSER_OPERATION_DEADLINE)
  return 0
}

function batchTimeoutError(detail: string) {
  return {
    code: 'batch_timeout',
    message: detail,
    recoverable: true,
    suggestedNextAction: 'inspect',
  }
}

function buildBatchResponse(
  ok: boolean,
  completedSteps: number,
  totalSteps: number,
  steps: BatchStepRecord[],
  startedAt: number,
  extra: Record<string, unknown> = {}
): EmbeddedBrowserBatchResult {
  return {
    ok,
    kind: 'browser.batch',
    completedSteps,
    totalSteps,
    steps,
    elapsedMs: Math.round(performance.now() - startedAt),
    ...extra,
  }
}

function validateBatchStep(
  rawStep: unknown,
  index: number
): {
  step: EmbeddedBrowserBatchStepRequest
  action: string
} {
  if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
    throw new Error(`Embedded browser batch step ${index} must be an object`)
  }
  const step = rawStep as EmbeddedBrowserBatchStepRequest
  const action = typeof step.action === 'string' ? step.action.trim() : ''
  if (!BATCH_ALLOWED_ACTIONS.has(action)) {
    throw new Error(`Unsupported embedded browser batch step action: ${action || '(empty)'}`)
  }
  return { step, action }
}

function buildStepRequest(
  rawStep: EmbeddedBrowserBatchStepRequest,
  action: string,
  request: EmbeddedBrowserBatchRequest,
  stepTimeoutMs: number,
  hasExplicitTimeout: boolean
): EmbeddedBrowserBatchStepRequest {
  return {
    ...rawStep,
    action,
    label: rawStep.label ?? request.label,
    browserSessionId: rawStep.browserSessionId ?? request.browserSessionId,
    timeoutMs: stepTimeoutMs,
    ...(action === 'click' && !hasExplicitTimeout && !Number.isFinite(request.timeoutMs)
      ? { cursorTimeoutMs: Math.min(stepTimeoutMs, DEFAULT_BATCH_CURSOR_TIMEOUT_MS) }
      : {}),
  }
}

function retryableErrorCodesForStep(
  step: EmbeddedBrowserBatchStepRequest,
  action: string
): ReadonlySet<string> | null {
  if (
    action === 'open' ||
    action === 'navigate' ||
    action === 'reload' ||
    action === 'waitFor' ||
    action === 'inspect'
  ) {
    return null
  }
  const hasSemantic =
    (typeof step.role === 'string' && step.role.trim().length > 0) ||
    (typeof step.name === 'string' && step.name.trim().length > 0)
  const hasSelector = typeof step.selector === 'string' && step.selector.trim().length > 0
  if (hasSemantic || hasSelector) return RETRYABLE_DYNAMIC_TARGET_CODES
  const hasInspectedTarget =
    (typeof step.ref === 'string' && step.ref.trim().length > 0) ||
    (typeof step.index === 'number' && Number.isInteger(step.index) && step.index >= 0)
  return hasInspectedTarget ? RETRYABLE_INSPECTED_TARGET_CODES : null
}

function stepErrorCode(stepObject: Record<string, unknown> | null): string | null {
  const error = stepObject?.error
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null
  const code = (error as Record<string, unknown>).code
  return typeof code === 'string' ? code : null
}

function canReuseTrailingInspect(
  stepOptions: unknown,
  batchInspectOptions: Record<string, unknown> | undefined
): boolean {
  const stepRecord =
    stepOptions && typeof stepOptions === 'object' && !Array.isArray(stepOptions)
      ? (stepOptions as Record<string, unknown>)
      : {}
  const batchRecord = batchInspectOptions ?? {}
  const stepKeys = Object.keys(stepRecord).filter(key => stepRecord[key] !== undefined)
  const batchKeys = Object.keys(batchRecord).filter(key => batchRecord[key] !== undefined)
  if (stepKeys.length !== batchKeys.length) return false
  return batchKeys.every(key => stepRecord[key] === batchRecord[key])
}

export async function runEmbeddedBrowserBatch(
  host: EmbeddedBrowserBatchHost,
  baseLabel: string,
  label: string,
  request: EmbeddedBrowserBatchRequest,
  signal: AbortSignal
): Promise<Record<string, unknown>> {
  const rawSteps = request.steps
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new Error('Embedded browser batch requires a non-empty steps array')
  }
  if (rawSteps.length > MAX_BATCH_STEPS) {
    throw new Error(`Embedded browser batch supports at most ${MAX_BATCH_STEPS} steps`)
  }
  const preparedSteps = rawSteps.map((step, index) => validateBatchStep(step, index))
  const startedAt = performance.now()
  const batchBudgetMs = clampNumber(
    request.timeoutMs,
    50,
    MAX_BATCH_TIMEOUT_MS,
    DEFAULT_BATCH_TIMEOUT_MS
  )
  const deadline = startedAt + batchBudgetMs
  const batchController = new AbortController()
  const remainingBudgetMs = () => remainingMsOrAbort(deadline, batchController)
  const isBatchTimedOut = () => remainingBudgetMs() === 0
  const onExternalAbort = () => batchController.abort()
  if (signal.aborted) {
    batchController.abort()
  } else {
    signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const batchTimer = setTimeout(
    () => batchController.abort(BROWSER_OPERATION_DEADLINE),
    batchBudgetMs
  )
  const results: BatchStepRecord[] = []
  const recordStepTimeout = (index: number, action: string, detail: string) => {
    const error = batchTimeoutError(detail)
    results.push({
      index,
      action,
      ok: false,
      result: { ok: false, kind: 'browser.action', action, error },
    })
    return buildBatchResponse(false, index, rawSteps.length, results, startedAt, { error })
  }

  try {
    return await host.withBrowserSession(label, async () => {
      let pinnedLabel: string | null = host.has(label) ? label : null
      let pinnedGuestId: number | null =
        pinnedLabel !== null ? (host.guestIdentity?.(pinnedLabel) ?? null) : null
      const pinnedTargetChanged = (activeLabel: string): boolean => {
        if (pinnedLabel !== null && activeLabel !== pinnedLabel) return true
        if (pinnedGuestId !== null && typeof host.guestIdentity === 'function') {
          return host.guestIdentity(activeLabel) !== pinnedGuestId
        }
        return false
      }
      let hadMutation = false
      let lastAction = ''
      for (let index = 0; index < preparedSteps.length; index += 1) {
        if (signal.aborted) throw new Error('Browser operation cancelled')
        const { step: rawStep, action } = preparedSteps[index]
        const remaining = remainingBudgetMs()
        if (remaining <= 0) {
          return buildBatchResponse(false, index, rawSteps.length, results, startedAt, {
            error: batchTimeoutError(
              `Embedded browser batch exceeded its ${batchBudgetMs}ms execution budget before step ${index} (${action}).`
            ),
          })
        }
        const activeLabel = host.activeLabel(baseLabel)
        if (pinnedTargetChanged(activeLabel)) {
          const tabChanged = host.approvalTargetChangedResult(
            action,
            'Active browser tab changed during batch execution.'
          )
          results.push({ index, action, ok: false, result: tabChanged })
          return buildBatchResponse(false, index, rawSteps.length, results, startedAt, {
            error: tabChanged.error,
          })
        }
        const targetLabel = pinnedLabel ?? activeLabel
        if (host.isMutatingAction(action) && host.isAgentControlPaused(targetLabel)) {
          const paused = host.agentControlPausedResult(action)
          results.push({ index, action, ok: false, result: paused })
          return buildBatchResponse(false, index, rawSteps.length, results, startedAt, {
            error: paused.error,
          })
        }
        const stepStartedAt = performance.now()
        const hasExplicitStepTimeout =
          typeof rawStep.timeoutMs === 'number' && Number.isFinite(rawStep.timeoutMs)
        const stepBudgetMs = hasExplicitStepTimeout
          ? Math.min(Math.max(1, Math.ceil(rawStep.timeoutMs!)), remaining)
          : remaining
        const stepDeadline = Math.min(deadline, stepStartedAt + stepBudgetMs)
        const hasExplicitTargetWait =
          typeof rawStep.waitForTargetMs === 'number' &&
          Number.isFinite(rawStep.waitForTargetMs) &&
          rawStep.waitForTargetMs > 0
        const retryableCodes =
          hadMutation || hasExplicitTargetWait ? retryableErrorCodesForStep(rawStep, action) : null
        const targetWaitMs = retryableCodes
          ? clampNumber(
              rawStep.waitForTargetMs,
              0,
              MAX_BATCH_TARGET_WAIT_MS,
              DEFAULT_BATCH_TARGET_WAIT_MS
            )
          : 0
        const retryDeadline =
          targetWaitMs > 0 ? Math.min(stepDeadline, stepStartedAt + targetWaitMs) : 0
        const stepController = hasExplicitStepTimeout ? new AbortController() : null
        const remainingStepMs = () =>
          remainingMsOrAbort(stepDeadline, stepController ?? batchController)
        const onBatchAbortStep = () => stepController?.abort(batchController.signal.reason)
        if (stepController) {
          if (batchController.signal.aborted) {
            onBatchAbortStep()
          } else {
            batchController.signal.addEventListener('abort', onBatchAbortStep, { once: true })
          }
        }
        const stepTimer = stepController
          ? setTimeout(() => stepController.abort(BROWSER_OPERATION_DEADLINE), stepBudgetMs)
          : null
        const stepSignal = stepController ? stepController.signal : batchController.signal
        const buildStepTimeoutFailure = () => {
          const stepTimeoutError = {
            code: 'operation_timed_out',
            message: `Batch step ${index} (${action}) exceeded its ${stepBudgetMs}ms timeout.`,
            recoverable: true,
            suggestedNextAction: 'inspect',
          }
          results.push({
            index,
            action,
            ok: false,
            result: { ok: false, kind: 'browser.action', action, error: stepTimeoutError },
          })
          return buildBatchResponse(false, index, rawSteps.length, results, startedAt, {
            error: stepTimeoutError,
          })
        }
        let stepResult: unknown
        let stepObject: Record<string, unknown> | null = null
        let stepOk = false
        let resolvedOpenTarget: { label: string; guestId: number | null } | null = null
        try {
          for (;;) {
            if (isBatchTimedOut()) {
              return recordStepTimeout(
                index,
                action,
                `Embedded browser batch exceeded its ${batchBudgetMs}ms execution budget during step ${index} (${action}).`
              )
            }
            const attemptRemaining = remainingStepMs()
            if (attemptRemaining <= 0) {
              return buildStepTimeoutFailure()
            }
            if (stepObject && performance.now() >= retryDeadline) {
              break
            }
            if (pinnedTargetChanged(host.activeLabel(baseLabel))) {
              const tabChanged = host.approvalTargetChangedResult(
                action,
                'Active browser tab changed during batch execution.'
              )
              results.push({ index, action, ok: false, result: tabChanged })
              return buildBatchResponse(false, index, rawSteps.length, results, startedAt, {
                error: tabChanged.error,
              })
            }
            const stepRequest = {
              ...buildStepRequest(
                rawStep,
                action,
                request,
                attemptRemaining,
                hasExplicitStepTimeout
              ),
              ...(pinnedGuestId !== null ? { expectedGuestId: pinnedGuestId } : {}),
              ...(pinnedLabel === null && (action === 'open' || action === 'navigate')
                ? {
                    onResolvedTarget: (target: { label: string; guestId: number | null }) => {
                      resolvedOpenTarget = target
                    },
                  }
                : {}),
            }
            try {
              stepResult = await host.dispatchWithApproval(
                baseLabel,
                targetLabel,
                stepRequest,
                stepSignal,
                stepDeadline
              )
            } catch (error) {
              if (signal.aborted) throw error
              if (isBatchTimedOut()) {
                return recordStepTimeout(
                  index,
                  action,
                  `Embedded browser batch exceeded its ${batchBudgetMs}ms execution budget during step ${index} (${action}).`
                )
              }
              if (remainingStepMs() <= 0) {
                return buildStepTimeoutFailure()
              }
              const failureError = {
                code: 'operation_failed',
                message: errorMessage(error),
                recoverable: true,
              }
              results.push({
                index,
                action,
                ok: false,
                result: { ok: false, kind: 'browser.action', action, error: failureError },
              })
              return buildBatchResponse(false, index, rawSteps.length, results, startedAt, {
                error: failureError,
              })
            }
            if (signal.aborted) throw new Error('Browser operation cancelled')
            stepObject =
              stepResult && typeof stepResult === 'object' && !Array.isArray(stepResult)
                ? (stepResult as Record<string, unknown>)
                : null
            const code = stepErrorCode(stepObject)
            if (isBatchTimedOut() && code !== 'approval_expired') {
              return recordStepTimeout(
                index,
                action,
                `Embedded browser batch exceeded its ${batchBudgetMs}ms execution budget during step ${index} (${action}); the step may already have taken effect.`
              )
            }
            if (remainingStepMs() <= 0 && code !== 'approval_expired') {
              return buildStepTimeoutFailure()
            }
            stepOk = stepObject?.ok !== false
            if (stepOk) break
            const retryWindowLeft = Math.floor(
              Math.min(retryDeadline, stepDeadline) - performance.now()
            )
            if (!code || !retryableCodes?.has(code) || retryWindowLeft <= 0 || stepSignal.aborted) {
              break
            }
            try {
              await delay(Math.min(BATCH_TARGET_POLL_MS, retryWindowLeft), undefined, {
                signal: stepSignal,
              })
            } catch {
              if (signal.aborted) throw new Error('Browser operation cancelled')
              if (isBatchTimedOut()) {
                return recordStepTimeout(
                  index,
                  action,
                  `Embedded browser batch exceeded its ${batchBudgetMs}ms execution budget during step ${index} (${action}).`
                )
              }
              if (remainingStepMs() <= 0) {
                return buildStepTimeoutFailure()
              }
              break
            }
            if (pinnedTargetChanged(host.activeLabel(baseLabel))) {
              const tabChanged = host.approvalTargetChangedResult(
                action,
                'Active browser tab changed during batch execution.'
              )
              results.push({ index, action, ok: false, result: tabChanged })
              return buildBatchResponse(false, index, rawSteps.length, results, startedAt, {
                error: tabChanged.error,
              })
            }
            if (host.isMutatingAction(action) && host.isAgentControlPaused(targetLabel)) {
              const paused = host.agentControlPausedResult(action)
              results.push({ index, action, ok: false, result: paused })
              return buildBatchResponse(false, index, rawSteps.length, results, startedAt, {
                error: paused.error,
              })
            }
          }
        } finally {
          if (stepTimer) clearTimeout(stepTimer)
          if (stepController) {
            batchController.signal.removeEventListener('abort', onBatchAbortStep)
          }
        }
        results.push({ index, action, ok: stepOk, result: stepResult })
        if (!stepOk) {
          const response = buildBatchResponse(false, index, rawSteps.length, results, startedAt, {
            error: stepObject?.error ?? {
              code: 'batch_step_failed',
              message: `Batch step ${index} (${action}) failed.`,
              recoverable: true,
            },
          })
          response[BATCH_FAILED_STEP] = { index, action, label: targetLabel }
          return response
        }
        if (host.isMutatingAction(action)) hadMutation = true
        lastAction = action
        if (pinnedLabel === null) {
          const openTarget = resolvedOpenTarget as {
            label: string
            guestId: number | null
          } | null
          if (openTarget) {
            pinnedLabel = openTarget.label
            pinnedGuestId =
              openTarget.guestId ??
              (host.has(openTarget.label) ? (host.guestIdentity?.(openTarget.label) ?? null) : null)
          } else {
            const postStepLabel = host.activeLabel(baseLabel)
            if (host.has(postStepLabel)) {
              pinnedLabel = postStepLabel
              pinnedGuestId = host.guestIdentity?.(postStepLabel) ?? null
            }
          }
        } else if (pinnedGuestId === null && typeof host.guestIdentity === 'function') {
          pinnedGuestId = host.guestIdentity(pinnedLabel)
        }
      }

      if (!request.inspectAfter) {
        return buildBatchResponse(true, rawSteps.length, rawSteps.length, results, startedAt)
      }
      if (
        lastAction === 'inspect' &&
        results.length > 0 &&
        canReuseTrailingInspect(rawSteps[rawSteps.length - 1]?.options, request.inspectOptions)
      ) {
        return buildBatchResponse(true, rawSteps.length, rawSteps.length, results, startedAt, {
          inspect: results[results.length - 1].result,
        })
      }
      if (
        request.autoSettle !== false &&
        hadMutation &&
        lastAction !== 'waitFor' &&
        lastAction !== 'inspect' &&
        typeof host.waitForSettle === 'function'
      ) {
        const settleBudget = Math.min(
          remainingBudgetMs(),
          clampNumber(request.settleMs, 0, MAX_BATCH_SETTLE_MS, DEFAULT_BATCH_SETTLE_MS)
        )
        if (settleBudget > 0 && !pinnedTargetChanged(host.activeLabel(baseLabel))) {
          const settleLabel = pinnedLabel ?? host.activeLabel(baseLabel)
          try {
            await host.waitForSettle(
              settleLabel,
              settleBudget,
              DEFAULT_BATCH_SETTLE_QUIET_MS,
              batchController.signal
            )
          } catch (error) {
            if (signal.aborted) throw error
            // Best-effort settle: continue to inspect even if a noisy page did not go quiet.
          }
        }
      }
      const remaining = remainingBudgetMs()
      if (remaining <= 0) {
        return buildBatchResponse(false, rawSteps.length, rawSteps.length, results, startedAt, {
          error: batchTimeoutError(
            `Embedded browser batch exceeded its ${batchBudgetMs}ms execution budget before final inspect.`
          ),
        })
      }
      const activeLabel = host.activeLabel(baseLabel)
      if (pinnedTargetChanged(activeLabel)) {
        const tabChanged = host.approvalTargetChangedResult(
          'inspect',
          'Active browser tab changed before batch inspect.'
        )
        return buildBatchResponse(false, rawSteps.length, rawSteps.length, results, startedAt, {
          error: tabChanged.error,
        })
      }
      try {
        const inspect = await host.dispatchInspect(
          baseLabel,
          pinnedLabel ?? activeLabel,
          request.inspectOptions ?? {},
          remaining,
          batchController.signal,
          pinnedGuestId
        )
        if (isBatchTimedOut() && !signal.aborted) {
          return buildBatchResponse(false, rawSteps.length, rawSteps.length, results, startedAt, {
            error: batchTimeoutError(
              `Embedded browser batch exceeded its ${batchBudgetMs}ms execution budget during final inspect.`
            ),
          })
        }
        const inspectRecord =
          inspect && typeof inspect === 'object' && !Array.isArray(inspect)
            ? (inspect as Record<string, unknown>)
            : null
        if (inspectRecord?.ok === false) {
          return buildBatchResponse(false, rawSteps.length, rawSteps.length, results, startedAt, {
            error: inspectRecord.error ?? {
              code: 'inspect_failed',
              message: 'Final batch inspect failed.',
              recoverable: true,
            },
          })
        }
        if (pinnedTargetChanged(host.activeLabel(baseLabel))) {
          const tabChanged = host.approvalTargetChangedResult(
            'inspect',
            'Active browser tab changed during batch inspect.'
          )
          return buildBatchResponse(false, rawSteps.length, rawSteps.length, results, startedAt, {
            error: tabChanged.error,
          })
        }
        return buildBatchResponse(true, rawSteps.length, rawSteps.length, results, startedAt, {
          inspect,
        })
      } catch (error) {
        if (signal.aborted) throw error
        if (isBatchTimedOut()) {
          return buildBatchResponse(false, rawSteps.length, rawSteps.length, results, startedAt, {
            error: batchTimeoutError(
              `Embedded browser batch exceeded its ${batchBudgetMs}ms execution budget during final inspect.`
            ),
          })
        }
        return buildBatchResponse(false, rawSteps.length, rawSteps.length, results, startedAt, {
          error: {
            code: 'inspect_failed',
            message: errorMessage(error),
            recoverable: true,
          },
        })
      }
    })
  } finally {
    clearTimeout(batchTimer)
    signal.removeEventListener('abort', onExternalAbort)
  }
}
