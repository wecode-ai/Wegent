type Pins = ReadonlySet<string>
type Listener = (pins: Pins, error?: unknown) => void
type Storage = { pins: Pins; save: (next: Pins) => Promise<void> }

export function createDevicePinSessions(open: (scope: string) => Promise<Storage>) {
  const sessions = new Map<string, ReturnType<typeof createSession>>()

  function createSession(scope: string) {
    const listeners = new Set<Listener>()
    let writing = false
    let latest: Pins
    let storage: Storage
    const release = () => {
      if (!listeners.size && !writing && sessions.get(scope) === session) sessions.delete(scope)
    }
    const ready = open(scope).then(store => {
      latest = store.pins
      storage = store
    })
    const flush = async (store: Storage) => {
      if (writing) return
      writing = true
      try {
        while (latest !== store.pins) {
          const snapshot = latest
          try {
            await store.save(snapshot)
            store.pins = snapshot
          } catch (cause) {
            if (latest !== snapshot) continue
            latest = store.pins
            listeners.forEach(listener => listener(latest, cause))
          }
        }
      } finally {
        writing = false
        release()
      }
    }
    const session = {
      subscribe(listener: Listener, failed: (cause: unknown) => void) {
        listeners.add(listener)
        ready.then(
          () => {
            if (!listeners.has(listener)) return
            listener(latest)
          },
          cause => {
            if (listeners.has(listener)) failed(cause)
          }
        )
        return () => {
          listeners.delete(listener)
          release()
        }
      },
      toggle(id: string) {
        const next = new Set(latest)
        if (!next.delete(id)) next.add(id)
        latest = next
        listeners.forEach(listener => listener(latest))
        return flush(storage)
      },
    }
    return session
  }
  return (scope: string) => {
    let session = sessions.get(scope)
    if (!session) {
      session = createSession(scope)
      sessions.set(scope, session)
    }
    return session
  }
}
