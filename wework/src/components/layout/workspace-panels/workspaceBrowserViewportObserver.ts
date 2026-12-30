import { setEmbeddedBrowserViewportObservers } from '@/lib/embedded-browser'

// Sessions in this renderer unsubscribe in the same turn when a tab group closes.
let releases: Array<{ label: string; observerId: string }> = []

function releaseObserver(label: string, observerId: string) {
  releases.push({ label, observerId })
  if (releases.length > 1) return
  queueMicrotask(() => {
    const batch = releases
    releases = []
    void setEmbeddedBrowserViewportObservers(batch, false).catch(error => {
      console.error('Failed to release browser viewport observers:', error)
    })
  })
}

export function createBrowserViewportObserver(label: string) {
  const id = crypto.randomUUID()
  const pending = new Set<Promise<unknown>>()
  let registered = false
  let attempted = false
  let registration: Promise<void> | null = null
  let released = false

  const track = <T>(request: Promise<T>): Promise<T> => {
    attempted = true
    pending.add(request)
    void request.then(
      () => {
        registered = true
        pending.delete(request)
      },
      () => pending.delete(request)
    )
    return request
  }

  const register = (): void => {
    if (released || registered || registration) return
    const request = track(setEmbeddedBrowserViewportObservers([{ label, observerId: id }], true))
    registration = request
    void request
      .catch(error => console.error('Failed to register browser viewport observer:', error))
      .finally(() => {
        if (registration === request) registration = null
      })
  }

  const release = (): void => {
    if (released) return
    released = true
    if (!attempted) return
    const detach = () => releaseObserver(label, id)
    detach()
    // A delayed open or registration may reach the host after the first detach.
    if (pending.size) void Promise.allSettled([...pending]).then(detach)
  }

  return { id, label, register, trackOpen: track, release }
}

export type BrowserViewportObserver = ReturnType<typeof createBrowserViewportObserver>
