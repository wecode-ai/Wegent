import { IntegrationError, type DeviceTransport, type State } from './contract'
import type { WireStatus } from './remote'
import { failure } from './report'

interface Listener {
  input: State
  resolve(status: WireStatus): void
  reject(error: unknown): void
}
type Change = { index: number; status?: WireStatus; missing?: boolean }
const groups = new WeakMap<DeviceTransport, ReturnType<typeof createGroup>>()

function createGroup(remote: DeviceTransport, free: () => void) {
  const pending = new Set<Listener>()
  const subscription = crypto.randomUUID()
  const lifetime = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let receiving = false
  let dirty = false
  let detach: (() => void) | undefined

  function wake() {
    dirty = true
    if (receiving) return
    clearTimeout(timer)
    // Coalesce mounting programs and fast in-run transitions into one device request.
    timer = setTimeout(() => void refresh(), 40)
  }
  function close() {
    clearTimeout(timer)
    detach?.()
    lifetime.abort()
    free()
  }
  async function refresh() {
    if (!pending.size) return close()
    receiving = true
    dirty = false
    try {
      // Subscribe before registering the remote lease. A wake arriving while the
      // request is in flight is remembered and checked against the same versions.
      detach ??= await remote.subscribe(subscription, wake)
      const entries = Array.from(pending)
      if (!entries.length) return
      const changes = await remote.request<Change[]>(
        'changes',
        {
          subscription,
          entries: entries.map(listener => listener.input),
        },
        lifetime.signal
      )
      for (const change of changes) {
        const listener = entries[change.index]
        if (!listener || !pending.has(listener)) continue
        if (change.missing && !listener.input.preview) {
          listener.resolve({ version: '', absent: true })
        } else if (!change.status) listener.reject(new IntegrationError('changed'))
        else listener.resolve(change.status)
      }
    } catch (error) {
      for (const listener of pending) listener.reject(failure(error))
    } finally {
      receiving = false
      if (dirty || !pending.size) wake()
      else timer = setTimeout(wake, 30_000)
    }
  }
  return {
    size: () => pending.size,
    wait(input: State, signal: AbortSignal) {
      signal.throwIfAborted()
      return new Promise<WireStatus>((resolve, reject) => {
        const remove = () => {
          signal.removeEventListener('abort', cancel)
          pending.delete(listener)
        }
        function cancel() {
          remove()
          reject(signal.reason)
          wake()
        }
        const listener: Listener = {
          input,
          resolve(value) {
            remove()
            resolve(value)
          },
          reject(reason) {
            remove()
            reject(reason)
          },
        }
        pending.add(listener)
        signal.addEventListener('abort', cancel, { once: true })
        wake()
      })
    },
  }
}

export function observe(remote: DeviceTransport, input: State, signal: AbortSignal) {
  let group = groups.get(remote)
  if (!group || group.size() >= 128) {
    group = createGroup(remote, () => {
      if (groups.get(remote) === group && group?.size() === 0) groups.delete(remote)
    })
    groups.set(remote, group)
  }
  return group.wait(input, signal)
}
