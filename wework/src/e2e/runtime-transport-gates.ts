interface Match {
  path: string
  equals: unknown
}

export interface RuntimeTransportGateRule {
  id: string
  kind: 'request' | 'response' | 'event'
  name: string
  where?: Match[]
  // Match the initial snapshot without narrowing later deliveries for the same target.
  firstWhere?: Match[]
  hold?: boolean
  holdFollowing?: boolean
  drop?: boolean
  rejectRequest?: string
  afterReload?: boolean
}

interface Capture {
  value: unknown
  capturedAt: number
  deliveredAt?: number
  deliveries: number
  dropped?: boolean
  deliver: () => void
}

const gates = new Map<
  string,
  { rule: RuntimeTransportGateRule; capture?: Capture; following: Array<() => void> }
>()
const reloadGateKey = 'wework.e2e.runtimeTransportGatesAfterReload'
let restoredReloadGates = false

function restoreReloadGates() {
  if (restoredReloadGates) return
  restoredReloadGates = true
  const queued = globalThis.sessionStorage?.getItem(reloadGateKey)
  if (!queued) return
  sessionStorage.removeItem(reloadGateKey)
  for (const rule of JSON.parse(queued) as RuntimeTransportGateRule[])
    gates.set(rule.id, { rule, following: [] })
}

function isE2E(): boolean {
  return import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true'
}

function requireE2E(): void {
  if (!isE2E()) {
    throw new Error('Runtime transport gates are only available in E2E mode')
  }
}

function valuesAt(value: unknown, path: string[]): unknown[] {
  if (!path.length) return [value]
  if (!value || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  if (path[0] === '**') {
    return [
      ...valuesAt(value, path.slice(1)),
      ...Object.values(record).flatMap(child => valuesAt(child, path)),
    ]
  }
  if (path[0] === '*') {
    return Object.values(record).flatMap(child => valuesAt(child, path.slice(1)))
  }
  return valuesAt(record[path[0]], path.slice(1))
}

function matches(value: unknown, conditions: Match[] = []): boolean {
  return conditions.every(match =>
    valuesAt(value, match.path.split('.')).some(found => found === match.equals)
  )
}

export function armRuntimeTransportGate(rule: RuntimeTransportGateRule): void {
  requireE2E()
  restoreReloadGates()
  if (rule.drop && rule.kind === 'request') {
    throw new Error('Dropped runtime transport gates must target responses or events')
  }
  if (rule.rejectRequest && (rule.kind !== 'request' || rule.holdFollowing)) {
    throw new Error('Request rejection gates must target a single request')
  }
  if (gates.has(rule.id)) throw new Error(`Duplicate runtime gate: ${rule.id}`)
  if (rule.afterReload) {
    const queued = JSON.parse(
      sessionStorage.getItem(reloadGateKey) ?? '[]'
    ) as RuntimeTransportGateRule[]
    if (queued.some(candidate => candidate.id === rule.id))
      throw new Error(`Duplicate runtime gate: ${rule.id}`)
    sessionStorage.setItem(reloadGateKey, JSON.stringify([...queued, rule]))
    return
  }
  gates.set(rule.id, { rule, following: [] })
}

// Only postpone, drop, or repeat an original transport delivery. Never fabricate runtime state.
export function deliverRuntimeTransport(
  kind: RuntimeTransportGateRule['kind'],
  name: string,
  value: unknown,
  deliver: () => void,
  onDrop?: (message?: string) => void
): void {
  if (!isE2E()) return deliver()
  restoreReloadGates()
  const gate = [...gates.values()].find(
    candidate =>
      candidate.rule.kind === kind &&
      candidate.rule.name === name &&
      matches(value, candidate.rule.where) &&
      (candidate.capture
        ? candidate.rule.holdFollowing === true &&
          valuesAt(value, ['deviceId'])[0] === valuesAt(candidate.capture.value, ['deviceId'])[0]
        : matches(value, candidate.rule.firstWhere))
  )
  if (!gate) return deliver()
  if (gate.capture) {
    gate.following.push(deliver)
    return
  }
  const capture: Capture = {
    value: structuredClone(value),
    capturedAt: performance.now(),
    deliveries: 0,
    deliver() {
      if (gate.rule.drop || gate.rule.rejectRequest) {
        if (capture.dropped) return
        if (!onDrop && kind !== 'event')
          throw new Error(`Runtime gate ${gate.rule.id} requires a drop handler`)
        capture.dropped = true
        onDrop?.(gate.rule.rejectRequest)
        return
      }
      capture.deliveredAt = performance.now()
      capture.deliveries += 1
      deliver()
    },
  }
  gate.capture = capture
  if (
    gate.rule.hold === false ||
    gate.rule.drop ||
    (gate.rule.rejectRequest && gate.rule.hold !== true)
  )
    capture.deliver()
}

export function gateRuntimeRequest(
  method: string,
  params: Record<string, unknown>,
  deviceId?: string
): Promise<void> {
  return new Promise((resolve, reject) =>
    deliverRuntimeTransport('request', method, { params, deviceId }, resolve, message =>
      reject(new Error(message))
    )
  )
}

export function gateRuntimeResponse<T>(
  method: string,
  params: Record<string, unknown>,
  result: T,
  dropError?: () => Error,
  context?: { deviceId?: string }
): Promise<T> {
  return new Promise((resolve, reject) =>
    deliverRuntimeTransport(
      'response',
      method,
      { params, result, ...context },
      () => resolve(result),
      dropError ? () => reject(dropError()) : undefined
    )
  )
}

export function readRuntimeTransportGate(id: string): Omit<Capture, 'deliver'> | null {
  requireE2E()
  const capture = gates.get(id)?.capture
  if (!capture) return null
  return {
    value: capture.value,
    capturedAt: capture.capturedAt,
    deliveredAt: capture.deliveredAt,
    deliveries: capture.deliveries,
    dropped: capture.dropped,
  }
}

export function releaseRuntimeTransportGate(id: string): void {
  requireE2E()
  const gate = gates.get(id)
  if (!gate?.capture) throw new Error(`Runtime gate has not captured a delivery: ${id}`)
  gate.capture.deliver()
}

export function resetRuntimeTransportGates(keep: string[] = []): void {
  requireE2E()
  const stored = globalThis.sessionStorage?.getItem(reloadGateKey)
  if (stored) {
    const queued = (JSON.parse(stored) as RuntimeTransportGateRule[]).filter(rule =>
      keep.includes(rule.id)
    )
    if (queued.length) sessionStorage.setItem(reloadGateKey, JSON.stringify(queued))
    else sessionStorage.removeItem(reloadGateKey)
  }
  for (const [id, { capture, following }] of gates) {
    if (keep.includes(id)) continue
    if (capture && !capture.dropped && !capture.deliveries) capture.deliver()
    following.forEach(deliver => deliver())
    gates.delete(id)
  }
}
