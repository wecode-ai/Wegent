export interface NavigationHistory extends EventTarget {
  currentEntry?: { key: string }
  traverseTo(key: string): { finished: Promise<unknown> }
}

// Restore the URL before asking. A confirmed traversal must reach the router
// as a genuine browser event with the original history state.
export function createHistoryGuard() {
  let from: string | undefined
  let moving: { key: string; replay: boolean } | undefined

  async function move(
    history: NavigationHistory,
    key: string,
    replay: boolean,
  ) {
    const request = { key, replay }
    moving = request
    try {
      await history.traverseTo(key).finished
      return history.currentEntry?.key === key
    } catch {
      return false
    } finally {
      if (moving === request) moving = undefined
    }
  }

  return {
    changed(previous?: string) {
      from = previous
    },
    async pop(
      history: NavigationHistory,
      event: Pick<PopStateEvent, 'stopImmediatePropagation'>,
      confirm: (proceed: () => void) => Promise<void>,
    ) {
      const previous = from
      from = undefined
      const destination = history.currentEntry?.key
      if (!previous || !destination) return
      if (destination === moving?.key) {
        if (!moving.replay) event.stopImmediatePropagation()
        return
      }
      event.stopImmediatePropagation()
      if (!(await move(history, previous, false))) return
      await confirm(() => {
        if (history.currentEntry?.key === previous)
          void move(history, destination, true)
      })
    },
  }
}
