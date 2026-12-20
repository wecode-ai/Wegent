import type {
  Binding,
  ReviewedDelivery,
  IntegrationDevice,
  ExecutionDevice,
  Installed,
  RunHeader,
  ProgramPage,
  JobTarget,
} from './contract'
import { IntegrationError, IssueConflict } from './contract'
import { failure } from './report'
import type { Phase } from './effects'
import { synchronize } from './runtime'
import type { Observations } from './cursor.js'

import { remoteJob, type Status, type Subscription } from './remote'

const stopped: Status = {}
type Job = ReturnType<typeof createJob>
const running = new WeakMap<AbortSignal, Map<string, Job>>()

export { failure } from './report'

async function startupCheck<T>(
  run: AbortSignal,
  account: AbortSignal,
  check: (signal: AbortSignal) => Promise<T>
) {
  const timeout = AbortSignal.timeout(15_000)
  try {
    return await check(AbortSignal.any([run, account, timeout]))
  } catch (error) {
    // A saturated device transport does not mean the user disabled the watch.
    if (timeout.aborted || (error instanceof Error && error.name === 'TimeoutError'))
      throw new IntegrationError('offline')
    throw error
  }
}

function createJob(dispose: () => void) {
  const subscribers = new Set<Subscription>()
  const observations: Observations = new Map()
  let previous: Map<string, string> | undefined
  let status = stopped
  let timer: ReturnType<typeof setTimeout> | undefined
  let current: AbortController | undefined
  let inFlight: RunHeader | undefined
  let detach: (() => void) | undefined
  function emit(state: Status) {
    status = state
    for (const sub of subscribers) sub.notify()
  }
  function release() {
    if (!subscribers.size && !current && !status.interval) {
      detach?.()
      dispose()
    }
  }
  let sharedWatch: { device: IntegrationDevice; installed: Installed } | undefined
  async function disableWatch() {
    const watch = sharedWatch
    sharedWatch = undefined
    if (watch && !watch.device.account.aborted) {
      try {
        await watch.device.watch?.(watch.installed, undefined, watch.device.account)
      } catch (error) {
        emit({ ...status, error: failure(error) })
      }
    }
  }
  function disconnect() {
    const interrupted = !!current
    current?.abort()
    current = undefined
    clearTimeout(timer)
    detach?.()
    detach = undefined
    previous = undefined
    emit({
      binding: status.binding,
      result: interrupted ? undefined : status.result,
      lastRun:
        interrupted && inFlight
          ? { at: inFlight.at, mode: inFlight.mode, outcome: 'stopped' }
          : status.lastRun,
    })
    release()
  }
  function stop() {
    disconnect()
    return disableWatch()
  }
  function subscribe(sub: Subscription) {
    subscribers.add(sub)
    return () => {
      subscribers.delete(sub)
      queueMicrotask(release)
    }
  }
  function start(
    target: JobTarget,
    installed: Installed,
    options: {
      interval?: number
      restored?: boolean
      confirm?: ReviewedDelivery
      review?: IssueConflict
      modelCache?: Map<string, string>
    } = {}
  ) {
    if (current || target.device.account.aborted) return
    clearTimeout(timer)
    detach?.()
    const account = target.device.account
    account.addEventListener('abort', disconnect, { once: true })
    detach = () => account.removeEventListener('abort', disconnect)
    let resuming = !!options.restored
    const active: JobTarget = {
      project: target.project,
      api: target.api,
      device: target.device,
      changed: issues => {
        for (const sub of subscribers) sub.changed(issues)
      },
    }
    let binding = 'program' in installed.definition ? (installed as Binding) : status.binding
    const interval = options.interval ?? status.interval
    let persist = !!options.interval && !options.restored
    let failures = 0
    if (interval) sharedWatch = { device: target.device, installed }
    async function tick(
      confirm?: ReviewedDelivery,
      modelCache?: Map<string, string>,
      review?: IssueConflict
    ) {
      const run = new AbortController()
      current = run
      inFlight = undefined
      let lastRun = status.lastRun ?? installed.lastRun
      emit({
        binding,
        lastRun,
        result: status.result,
        phase: 'checking',
        interval,
      })
      function progress(phase: Phase) {
        if (current === run && status.phase !== phase) emit({ ...status, phase })
      }
      const cache = modelCache ?? (confirm || review ? previous : undefined) ?? new Map()
      try {
        if (resuming && interval) {
          // The watch may have been stopped or replaced while earlier jobs were loading.
          const watching = active.device.watching
          if (
            !watching ||
            !(await startupCheck(run.signal, account, signal =>
              watching(installed, interval, signal)
            ))
          ) {
            if (current !== run) return
            current = undefined
            sharedWatch = undefined
            emit({ lastRun })
            return
          }
          if (current !== run) return
          resuming = false
        }
        if (!binding) {
          binding = await startupCheck(run.signal, account, signal =>
            active.device.get(installed, signal)
          )
          if (current !== run) return
          emit({ ...status, binding })
        }
        if (persist) {
          await active.device.watch?.(installed, interval, run.signal)
          persist = false
          if (current !== run) return
        }
        const result = await synchronize(active, binding, run.signal, {
          confirm,
          review,
          progress,
          modelCache: cache,
          observations,
          record: report => {
            lastRun = report
            if (current === run) inFlight = report.outcome === 'started' ? report : undefined
          },
        })
        if (current !== run) return
        current = undefined
        failures = 0
        previous =
          result.outgoing.some(action => action.status === 'ready') || confirm ? cache : undefined
        emit({
          binding,
          lastRun,
          result:
            confirm && status.result
              ? {
                  ...status.result,
                  report: result.report,
                  state: result.state,
                  proposed: undefined,
                  outgoing: status.result.outgoing.map(item =>
                    item.event.eventId === confirm.event.eventId ? result.outgoing[0] : item
                  ),
                }
              : result,
          interval,
        })
        if (interval) timer = setTimeout(() => void tick(), interval)
      } catch (error) {
        if (current !== run) return
        current = undefined
        previous = error instanceof IssueConflict ? cache : undefined
        // A failed recheck invalidates every previously displayed send action.
        const problem = failure(error)
        // Retry temporary read/transport failures. Never repeat a human decision
        // or retry an event whose delivery has not been acknowledged.
        if (
          interval &&
          !persist &&
          !confirm &&
          !review &&
          ['busy', 'offline', 'deviceUnavailable', 'read', 'model'].includes(problem.code)
        ) {
          const delay = Math.max(
            interval,
            Math.min(30 * 60_000, 15_000 * 2 ** Math.min(failures++, 7))
          )
          emit({
            binding,
            lastRun,
            error: problem,
            interval,
            retryAt: Date.now() + delay,
          })
          timer = setTimeout(() => void tick(), delay)
        } else {
          emit({ binding, lastRun, error: problem })
          await disableWatch()
        }
      } finally {
        if (!current && !status.interval) {
          detach?.()
          detach = undefined
        }
        release()
      }
    }
    return tick(options.confirm, options.modelCache, options.review)
  }
  return { snapshot: () => status, start, stop, disconnect, subscribe }
}

export function job(device: IntegrationDevice, binding: Installed) {
  const account = device.account
  let jobs = running.get(account)
  if (!jobs) {
    jobs = new Map()
    running.set(account, jobs)
  }
  const id = [device.scope, binding.definition.id, binding.revision].join('.')
  const entry = jobs.get(id)
  if (entry) return entry
  const dispose = () => {
    if (jobs.get(id) === created) jobs.delete(id)
  }
  const created: Job = device.remote ? remoteJob(device, binding, dispose) : createJob(dispose)
  jobs.set(id, created)
  return created
}

/** No device I/O on project startup. React subscribes when the settings page is first opened. */
export function deviceList(load: () => Promise<IntegrationDevice>) {
  type Snapshot = {
    device?: IntegrationDevice
    bindings?: Installed[]
    partial?: boolean
    page?: number
    more?: boolean
    paging?: boolean
    error?: IntegrationError
    destinations?: ExecutionDevice[]
    discovering?: boolean
    switching?: boolean
    issue?: IntegrationError
  }
  let local: IntegrationDevice | undefined
  // Keep only IDs for navigation. Revisiting a page reads current headers and live job state.
  let pages: string[][] = []
  let cursor: string | undefined
  const removedDuringRead = new Map<string, number>()
  let latest = 0
  let state: Snapshot = {}
  const listeners = new Set<() => void>()
  let controller: AbortController | undefined
  const emit = (next: Snapshot) => {
    state = next
    for (const notify of listeners) notify()
  }
  function release(device?: IntegrationDevice, token?: string) {
    if (!token || !device || device.account.aborted) return
    // Release an abandoned directory without reading headers. Offline devices expire it locally.
    void device.list(device.account, { programIds: [], replaceCursor: token }).catch(() => {})
  }
  function accept(
    run: AbortController,
    version: number,
    device: IntegrationDevice,
    result: ProgramPage
  ) {
    if (!run.signal.aborted && version === latest) return true
    release(device, result.cursor)
    return false
  }
  function view(bindings: Installed[], page: number, partial = false) {
    if (partial) return { bindings, page: 0, more: false, partial }
    pages[page] = bindings.map(row => row.definition.id)
    return { bindings, page, more: !!cursor || page + 1 < pages.length, partial }
  }
  function showPage(result: ProgramPage, page?: number, partial = false) {
    if (page === undefined) pages = []
    const index = page ?? 0
    if (index === pages.length) cursor = result.cursor
    return { ...view(result.items, index, partial), paging: false, issue: undefined }
  }
  async function select(id: string, focusedId?: string) {
    const run = controller
    if (!run || !local) return
    const version = ++latest
    emit({ ...state, issue: undefined, switching: true, paging: false })
    try {
      const device = id === 'here' ? local : await local.connect?.(id, run.signal)
      if (!device) throw new Error()
      const result = await device.list(
        run.signal,
        focusedId ? { programIds: [focusedId] } : undefined
      )
      if (!accept(run, version, device, result)) return
      release(state.device, cursor)
      emit({ ...state, device, ...showPage(result, undefined, !!focusedId), switching: false })
      return device
    } catch (error) {
      if (!run.signal.aborted && version === latest)
        emit({ ...state, switching: false, issue: failure(error) })
    }
  }
  async function readPage(page?: number) {
    const run = controller
    const device = state.device
    if (!run || !device || state.switching) return
    const version = ++latest
    removedDuringRead.clear()
    const query =
      page === undefined
        ? { replaceCursor: cursor }
        : pages[page]
          ? { programIds: pages[page] }
          : { cursor }
    emit({ ...state, paging: true, issue: undefined })
    try {
      const result = await device.list(run.signal, query)
      if (!accept(run, version, device, result)) return
      const items = removedDuringRead.size
        ? result.items.filter(row => removedDuringRead.get(row.definition.id) !== row.revision)
        : result.items
      emit({ ...state, ...showPage({ items, cursor: result.cursor }, page) })
    } catch (error) {
      if (!run.signal.aborted && version === latest)
        emit({ ...state, paging: false, issue: failure(error) })
    }
  }
  function reconcile() {
    return readPage(state.partial || !state.bindings?.length ? undefined : state.page)
  }
  async function discover() {
    const signal = controller?.signal
    if (!signal || !local?.destinations || state.discovering) return
    emit({ ...state, discovering: true, issue: undefined })
    try {
      const destinations = await local.destinations(signal)
      if (!signal.aborted) emit({ ...state, destinations, discovering: false })
    } catch (error) {
      if (!signal.aborted) emit({ ...state, discovering: false, issue: failure(error) })
    }
  }
  async function refresh() {
    controller?.abort()
    const run = new AbortController()
    controller = run
    try {
      const device = await load()
      if (run.signal.aborted) return
      const result = await device.list(run.signal)
      if (run.signal.aborted) return release(device, result.cursor)
      local = device
      emit({ device, ...showPage(result) })
      void discover()
    } catch (error) {
      if (!run.signal.aborted) emit({ error: failure(error) })
    }
  }
  function subscribe(notify: () => void) {
    listeners.add(notify)
    if (!controller) void refresh()
    return () => {
      listeners.delete(notify)
      if (!listeners.size) {
        controller?.abort()
        controller = undefined
        release(state.device, cursor)
        cursor = undefined
      }
    }
  }
  function saved(owner: IntegrationDevice, binding: Installed) {
    if (owner !== state.device || state.switching) return
    const { bindings = [], page = 0, more } = state
    const id = binding.definition.id
    const others = bindings.filter(item => item.definition.id !== id)
    // Device cursors own page order. An off-page save may already belong to a later page.
    const outsidePage =
      others.length === bindings.length && (page > 0 || more || bindings.length >= 24)
    const partial = state.partial || outsidePage
    latest++
    emit({
      ...state,
      ...view(partial ? [binding] : [binding, ...others], page, partial),
      paging: false,
      issue: undefined,
    })
  }
  function removed(owner: IntegrationDevice, binding: Installed) {
    if (owner !== state.device || !state.bindings) return
    if (state.paging) removedDuringRead.set(binding.definition.id, binding.revision)
    const items = state.bindings.filter(
      row => row.definition.id !== binding.definition.id || row.revision !== binding.revision
    )
    if (items.length === state.bindings.length) return
    // A removal can finish while the user is navigating. Keep the pending selection active.
    emit({ ...state, ...view(items, state.page ?? 0, !items.length) })
    if (!items.length && !state.paging) return readPage()
  }
  return {
    snapshot: () => state,
    subscribe,
    refresh,
    select,
    discover,
    reconcile,
    readPage,
    saved,
    removed,
  }
}
