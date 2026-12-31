// Each run selects its next delay. Concurrent wakeups request one follow-up run.
export function createPoller(run: () => Promise<number | undefined>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let requested = false
  let stopped = false

  const wake = async () => {
    if (stopped) return
    if (running) {
      requested = true
      return
    }
    clearTimeout(timer)
    running = true
    try {
      const delay = await run()
      if (!stopped && !requested && delay !== undefined) timer = setTimeout(wake, delay)
    } finally {
      running = false
      if (requested && !stopped) {
        requested = false
        void wake()
      }
    }
  }

  return {
    wake,
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}
