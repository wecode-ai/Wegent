import { subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import { getComputerUseStatus, type ComputerUseStatus } from '@/desktop/computerUse'

type Activity = Pick<ComputerUseStatus, 'currentTool' | 'paused' | 'pendingApp'>

function validBatchStep(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { index, total, tool, windowId } = value as Record<string, unknown>
  return (
    typeof index === 'number' &&
    Number.isInteger(index) &&
    index > 0 &&
    typeof total === 'number' &&
    Number.isInteger(total) &&
    total >= index &&
    total <= 64 &&
    typeof tool === 'string' &&
    /^[a-z_]{1,32}$/.test(tool) &&
    typeof windowId === 'number' &&
    Number.isSafeInteger(windowId) &&
    windowId > 0
  )
}

function isAppRequest(value: unknown): value is NonNullable<Activity['pendingApp']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const request = value as Record<string, unknown>
  const hasExecutable = typeof request.executable === 'string' && request.executable.length > 0
  const hasIdentity =
    hasExecutable &&
    typeof request.identifier === 'string' &&
    /^[a-f0-9]{8}$/.test(request.identifier)
  const noIdentity = request.executable === undefined && request.identifier === undefined
  const sensitive =
    request.risk === 'send' ||
    request.risk === 'delete' ||
    request.risk === 'payment' ||
    request.risk === 'unverified'
  return (
    (request.canAllowSession === undefined ||
      (typeof request.canAllowSession === 'boolean' && request.canRemember === true)) &&
    typeof request.requestId === 'string' &&
    request.requestId.length > 0 &&
    typeof request.name === 'string' &&
    request.name.length > 0 &&
    typeof request.tool === 'string' &&
    request.tool.length > 0 &&
    (sensitive && request.tool === 'run_steps'
      ? validBatchStep(request.step)
      : request.step === undefined) &&
    (request.risk === undefined
      ? (request.canRemember === true &&
          hasExecutable &&
          (request.identifier === undefined || hasIdentity)) ||
        (request.canRemember === false && noIdentity)
      : sensitive && request.canRemember === false && (hasIdentity || noIdentity))
  )
}

/** Read once on subscription, then follow host state changes. */
export function createComputerUseStatusStore() {
  let status: Activity | null = null
  let pending: object | null = null
  let revision = 0
  let lastSequence = 0
  let pendingUpdates = 0
  const listeners = new Set<() => void>()
  let initial: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined
  const publish = ({
    currentTool,
    paused,
    pendingApp: request,
  }: Omit<Activity, 'pendingApp'> & { pendingApp?: unknown }) => {
    const pendingApp = currentTool && !paused && isAppRequest(request) ? request : undefined
    if (request != null && !pendingApp) console.error('[Wework] Invalid computer use app request')
    if (
      status &&
      status.currentTool === currentTool &&
      status.paused === paused &&
      status.pendingApp?.requestId === pendingApp?.requestId
    )
      return
    status = { currentTool, paused, pendingApp }
    listeners.forEach(listener => listener())
  }
  const load = async () => {
    if (!listeners.size || pending) return
    const request = {}
    pending = request
    const current = ++revision
    try {
      const next = await getComputerUseStatus()
      if (current === revision && listeners.size) publish(next)
    } catch (error) {
      if (current === revision && listeners.size) {
        console.error('[Wework] Failed to load computer use activity:', error)
        initial = setTimeout(() => void load(), 1_000)
      }
    } finally {
      if (pending === request) pending = null
    }
  }
  const observeHost = () => {
    unsubscribe ??= subscribeDesktopHostEvents(event => {
      if (
        event.type !== 'computerUse.changed' ||
        !Number.isSafeInteger(event.sequence) ||
        event.sequence <= lastSequence
      )
        return
      const { currentTool, paused, pendingApp } = event.payload
      if (currentTool !== null && typeof currentTool !== 'string') return
      if (typeof paused !== 'boolean') return
      lastSequence = event.sequence
      clearTimeout(initial)
      revision++
      publish({ currentTool, paused, pendingApp })
    })
  }
  const releaseHost = () => {
    if (listeners.size || pendingUpdates) return
    unsubscribe?.()
    unsubscribe = undefined
    if (status?.pendingApp) status = null
  }
  return {
    getSnapshot: () => status,
    async updateFrom(operation: () => Promise<ComputerUseStatus>) {
      pendingUpdates++
      observeHost()
      const current = revision
      try {
        const next = await operation()
        if (revision === current) {
          revision++
          publish(next)
        }
        return next
      } finally {
        pendingUpdates--
        releaseHost()
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) {
        observeHost()
        initial = setTimeout(() => void load(), 0)
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          revision++
          pending = null
          clearTimeout(initial)
          releaseHost()
        }
      }
    },
  }
}

export const computerUseStatusStore = createComputerUseStatusStore()
