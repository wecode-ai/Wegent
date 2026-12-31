// Each run selects its next delay. Concurrent wakeups request one follow-up run.
export function createPoller(run: () => Promise<number | undefined>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let deadline = 0
  let maxDelay: number | undefined
  let running = false
  let requested = false
  let stopped = false

  const schedule = (delay: number) => {
    clearTimeout(timer)
    timer = setTimeout(wake, Math.min(delay, maxDelay ?? delay))
  }

  const wake = async () => {
    if (stopped) return
    if (running) {
      requested = true
      return
    }
    clearTimeout(timer)
    timer = undefined
    running = true
    try {
      const delay = await run()
      if (!stopped && !requested && delay !== undefined) {
        deadline = performance.now() + delay
        schedule(delay)
      }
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
    // Keep the original deadline so a short operation cannot postpone an idle check.
    setMaxDelay(delay: number | undefined) {
      if (stopped || maxDelay === delay) return
      maxDelay = delay
      if (timer !== undefined) schedule(Math.max(0, deadline - performance.now()))
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}
