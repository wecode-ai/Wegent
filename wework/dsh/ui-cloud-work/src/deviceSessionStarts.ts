import { formatTerminalStartError } from '@/lib/terminal-start-error'

type Operation = 'terminal' | 'ide'
type StartState = { terminal?: boolean; ide?: boolean; error?: string }
const idle: StartState = {}

// Session creation is a mutation. Keep it scoped to the page so selecting
// another device cannot start a second request or orphan a pending error.
export function createDeviceSessionStarts() {
  const states = new Map<string, StartState>()
  const listeners = new Map<string, Set<() => void>>()
  const read = (id: string) => states.get(id) ?? idle
  const publish = (id: string, next: StartState) => {
    if (next.terminal || next.ide || next.error) states.set(id, next)
    else states.delete(id)
    listeners.get(id)?.forEach(listener => listener())
  }
  return {
    read,
    subscribe(id: string, notify: () => void) {
      const set = listeners.get(id) ?? new Set()
      listeners.set(id, set)
      set.add(notify)
      return () => {
        set.delete(notify)
        if (!set.size) listeners.delete(id)
      }
    },
    async run(id: string, op: Operation, start: () => Promise<void>, failure: string) {
      if (read(id)[op]) return
      publish(id, { ...read(id), [op]: true, error: undefined })
      try {
        await start()
        publish(id, { ...read(id), [op]: false })
      } catch (error) {
        publish(id, {
          ...read(id),
          [op]: false,
          error:
            op === 'terminal'
              ? formatTerminalStartError(error)
              : error instanceof Error
                ? error.message
                : failure,
        })
      }
    },
  }
}
