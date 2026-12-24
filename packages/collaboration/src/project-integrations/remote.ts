import {
  IntegrationError,
  IssueConflict,
  requireValue,
  type Binding,
  type Failure,
  type Installed,
  type IntegrationDevice,
  type RunHeader,
  type RunReport,
  type State,
  type JobTarget,
} from './contract'
import type { Options } from './runtime'
import type { Phase, Summary } from './effects'
import { digest } from './projection'
import { observe } from './observations'
import { failure } from './report'

export interface Status {
  binding?: Binding
  phase?: Phase
  result?: Summary
  lastRun?: RunHeader
  error?: IntegrationError
  interval?: number
  retryAt?: number
}
export type Subscription = { notify(): void; changed: JobTarget['changed'] }
export interface WireStatus extends Omit<Status, 'error' | 'binding'> {
  version: string
  absent?: boolean
  needsDecision?: boolean
  report?: RunReport
  error?: {
    code: Failure
    source?: string
    current?: IssueConflict['current']
    proposed?: IssueConflict['proposed']
  }
}

function reason(error: NonNullable<WireStatus['error']>) {
  if (error.code === 'conflict' && error.current && error.proposed)
    return new IssueConflict(
      error.current as Parameters<JobTarget['changed']>[0][number],
      error.proposed
    )
  return new IntegrationError(error.code, error.source)
}

const ref = (binding: Installed) => ({ id: binding.definition.id, revision: binding.revision })

const previews = new WeakMap<Map<string, string>, State>()

export async function remotePreview(
  device: IntegrationDevice,
  binding: Binding,
  signal: AbortSignal,
  options: Options
): Promise<Summary> {
  const request = { ...ref(binding), preview: crypto.randomUUID() }
  const remote = device.remote!
  const cancel = () =>
    void remote.request('discard', request, AbortSignal.timeout(5000)).catch(() => {})
  signal.throwIfAborted()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    let status = await remote.request<WireStatus>('preview', { ...request, binding }, signal)
    while (status.phase) {
      options.progress?.(status.phase)
      status = await observe(remote, { ...request, version: status.version }, signal)
    }
    const full = await remote.request<WireStatus>('observe', request, signal)
    if (full.report) options.record?.(full.report)
    if (full.error) throw reason(full.error)
    requireValue(full.result, 'program')
    if (options.modelCache) previews.set(options.modelCache, request)
    return full.result
  } catch (error) {
    if (!signal.aborted) cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

function summary(value: WireStatus): Status {
  const { phase, interval, lastRun, result, error, retryAt } = value
  return { phase, interval, lastRun, result, retryAt, error: error && reason(error) }
}

export function remoteJob(device: IntegrationDevice, installed: Installed, dispose: () => void) {
  const subscribers = new Set<Subscription>()
  const address = ref(installed)
  const remote = device.remote!
  let status: Status = installed.live
    ? summary(installed.live)
    : { interval: installed.interval, lastRun: installed.lastRun }
  let binding: Binding | undefined =
    'program' in installed.definition ? (installed as Binding) : undefined
  let current: AbortController | undefined
  let ticket: string | undefined
  let sending = false
  let version = installed.live?.needsDecision ? undefined : installed.live?.version
  let retry: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  function emit(next: Status) {
    status = next
    for (const sub of subscribers) sub.notify()
  }
  function release() {
    if (subscribers.size || sending) return
    clearTimeout(retry)
    current?.abort()
    current = undefined
    dispose()
  }
  async function command(op: 'start' | 'observe' | 'stop', extra: State = {}) {
    clearTimeout(retry)
    current?.abort()
    const run = new AbortController()
    current = run
    const signal = AbortSignal.any([run.signal, device.account])
    if (op !== 'observe') emit({ ...status, phase: 'checking' })
    sending = op !== 'observe'
    try {
      let value =
        op === 'observe'
          ? await observe(remote, { ...address, version }, signal)
          : await remote.request<WireStatus>(op, { ...address, ...extra }, signal)
      for (;;) {
        if (signal.aborted || run !== current) return
        if (value.absent) {
          // Idle programs have no channel after the device releases their last result.
          version = undefined
          emit({ binding, lastRun: status.lastRun ?? installed.lastRun })
          return
        }
        // Only the requested run and decisions require a full result.
        // Open checkpoints are loaded independently by the visible details panel.
        if (
          op !== 'stop' &&
          !value.phase &&
          !value.error?.current &&
          (sending || value.error?.code === 'conflict' || value.needsDecision)
        ) {
          value = await remote.request<WireStatus>('observe', address, signal)
          if ((value.result || value.error?.current) && !binding)
            binding = await device.get(installed, signal)
        }
        if (signal.aborted || current !== run) return
        failures = 0
        version = value.version
        const next = summary(value)
        if (next.phase) next.result = status.result
        if (!next.phase) sending = false
        emit({ ...next, binding })
        if ((!sending && !subscribers.size) || (!value.phase && !value.interval)) return
        value = await observe(remote, { ...address, version }, signal)
      }
    } catch (error) {
      if (current === run && !signal.aborted) {
        const problem = failure(error)
        const again =
          subscribers.size && ['deviceUnavailable', 'offline', 'busy'].includes(problem.code)
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(failures++, 5))
        emit({
          ...status,
          phase: undefined,
          result: undefined,
          error: problem,
          retryAt: again ? Date.now() + delay : undefined,
        })
        if (again) {
          // Reconcile live state. Never resubmit a start, stop or delivery decision.
          version = undefined
          retry = setTimeout(() => {
            if (subscribers.size && !current && !device.account.aborted) void command('observe')
          }, delay)
        }
      }
    } finally {
      if (current === run) {
        current = undefined
        sending = false
        release()
      }
    }
  }
  return {
    snapshot: () => status,
    subscribe(sub: Subscription) {
      subscribers.add(sub)
      // A saved list may predate an edit session, a restart or a start from another client.
      if (!current && !device.account.aborted) void command('observe')
      return () => {
        subscribers.delete(sub)
        queueMicrotask(release)
      }
    },
    start(
      _target: JobTarget,
      _installed: Installed,
      options: Options & { interval?: number } = {}
    ) {
      if (status.phase) return
      const { confirm, review, interval, modelCache } = options
      const previousPreview = modelCache && previews.get(modelCache)
      const decision = confirm && {
        eventId: confirm.event.eventId,
        digest: digest(confirm.event.body),
        status: confirm.status,
        decline: confirm.decline,
      }
      ticket = crypto.randomUUID()
      return command('start', { ticket, decision, review, interval, previousPreview })
    },
    stop: () => command('stop', { ticket }),
    disconnect() {
      clearTimeout(retry)
      current?.abort()
      dispose()
    },
  }
}
