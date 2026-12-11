import { IdleTaskScheduler, type IdleSystemPressure } from './idleTaskScheduler'

test('coalesces an in-flight pressure probe and defers tasks after user input', async () => {
  vi.useFakeTimers()
  const pressure = { cpuLoadRatio: 0.1, freeMemoryRatio: 0.5, userIdleSeconds: 5 }
  const firstProbe = Promise.withResolvers<IdleSystemPressure>()
  const probe = vi.fn().mockResolvedValue(pressure).mockReturnValueOnce(firstProbe.promise)
  const firstTask = vi.fn()
  const secondTask = vi.fn()
  let rendererBudgetMs = 0
  const scheduler = new IdleTaskScheduler({
    now: Date.now,
    requestIdle: callback =>
      window.setTimeout(() => callback({ timeRemaining: () => rendererBudgetMs }), 1),
    cancelIdle: window.clearTimeout,
    setTimer: window.setTimeout,
    clearTimer: window.clearTimeout,
    probeSystemPressure: probe,
  })
  try {
    scheduler.start()
    scheduler.schedule('first', firstTask)
    await vi.advanceTimersByTimeAsync(1_501)
    expect(probe).not.toHaveBeenCalled()
    rendererBudgetMs = 1
    await vi.advanceTimersByTimeAsync(251)
    expect(probe).toHaveBeenCalledOnce()

    scheduler.schedule('second', secondTask)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(probe).toHaveBeenCalledOnce()

    scheduler.recordUserActivity()
    firstProbe.resolve(pressure)
    await vi.advanceTimersByTimeAsync(0)
    expect(firstTask).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(5_100)
    expect(firstTask).toHaveBeenCalledOnce()
    expect(secondTask).toHaveBeenCalledOnce()
    expect(probe).toHaveBeenCalledTimes(3)
  } finally {
    scheduler.stop()
    vi.useRealTimers()
  }
})
