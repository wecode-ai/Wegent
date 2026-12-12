import { describe, expect, test, vi } from 'vitest'
import type { PreferencesStore } from './preferences-store.js'
import { TrayNativeStatusController } from './tray-native-status.js'

describe('tray native status', () => {
  test('builds quota and running status without renderer state', async () => {
    const apply = vi.fn()
    let runningCount = 1
    const requestExecutor = vi.fn(async (method: string) => {
      if (method === 'runtime.tasks.running_count') {
        return { runningCount }
      }
      if (method === 'runtime.codex.rate_limits.read') {
        return {
          rateLimits: {
            primary: { usedPercent: 20, windowDurationMins: 300 },
            secondary: { usedPercent: 40, windowDurationMins: 10_080 },
          },
        }
      }
      if (method === 'executor.codex_home.status') {
        return { shouldPromptMigration: false }
      }
      return {
        data: { remaining: 845.21 },
        quota_source: 'AIGC额度',
      }
    })
    const controller = new TrayNativeStatusController({
      preferences: {
        read: vi.fn(async () => ({
          language: 'zh-CN',
          trayRunningEnabled: true,
          trayUsageEnabled: true,
          trayWegentUsageEnabled: true,
        })),
      } as unknown as PreferencesStore,
      requestExecutor,
      apply,
      codexSubscriptionActiveAtStartup: true,
    })

    vi.useFakeTimers()
    try {
      await controller.refresh()

      expect(requestExecutor.mock.calls.map(call => call[0])).toEqual([
        'runtime.tasks.running_count',
        'executor.codex_home.status',
        'executor.backend.quota',
        'runtime.codex.rate_limits.read',
      ])
      expect(apply).toHaveBeenCalledWith({
        usageTitle: 'Codex  60%\nAIGC 845.21',
        usageTooltip:
          '1 个任务运行中\nCodex 额度\n5小时额度 80%\n7天额度 60%\nAIGC额度\n剩余 845.21 元',
        runningCount: 1,
        showRunningStatus: true,
      })

      requestExecutor.mockClear()
      runningCount = 2
      await new Promise<void>(resolve => {
        apply.mockImplementationOnce(() => resolve())
        controller.handleExecutorEvent('response.created')
      })

      expect(requestExecutor.mock.calls.map(call => call[0])).toEqual([
        'runtime.tasks.running_count',
      ])
      expect(apply).toHaveBeenLastCalledWith({
        usageTitle: 'Codex  60%\nAIGC 845.21',
        usageTooltip:
          '2 个任务运行中\nCodex 额度\n5小时额度 80%\n7天额度 60%\nAIGC额度\n剩余 845.21 元',
        runningCount: 2,
        showRunningStatus: true,
      })

      requestExecutor.mockClear()
      runningCount = 0
      await new Promise<void>(resolve => {
        requestExecutor.mockImplementationOnce(async () => {
          resolve()
          return { runningCount }
        })
        controller.handleExecutorEvent('response.completed')
      })
      const explicitRefresh = controller.refresh()
      controller.handleExecutorEvent('response.failed')
      await explicitRefresh

      // Running and quota refreshes are independent, so ordering across the
      // two lanes is unspecified while the number of calls stays bounded.
      expect(requestExecutor.mock.calls.map(call => call[0]).sort()).toEqual([
        'executor.backend.quota',
        'executor.codex_home.status',
        'runtime.codex.rate_limits.read',
        'runtime.tasks.running_count',
        'runtime.tasks.running_count',
      ])
      expect(apply).toHaveBeenLastCalledWith({
        usageTitle: 'Codex  60%\nAIGC 845.21',
        usageTooltip: 'Codex 额度\n5小时额度 80%\n7天额度 60%\nAIGC额度\n剩余 845.21 元',
        runningCount: 0,
        showRunningStatus: true,
      })
    } finally {
      controller.stop()
      vi.useRealTimers()
    }
  })

  test.each([
    ['home migration is pending', { shouldPromptMigration: true }],
    ['account usage is unavailable', { shouldPromptMigration: false, accountUsageReady: false }],
  ])('does not request Codex quota when %s', async (_scenario, home) => {
    const apply = vi.fn()
    const requestExecutor = vi.fn(async (method: string) => {
      if (method === 'runtime.tasks.running_count') return { runningCount: 0 }
      if (method === 'executor.codex_home.status') return home
      if (method === 'runtime.codex.rate_limits.read') {
        throw new Error('rate limits must not initialize Codex')
      }
      throw new Error('cloud quota unavailable')
    })
    const controller = new TrayNativeStatusController({
      preferences: {
        read: vi.fn(async () => ({
          language: 'zh-CN',
          trayRunningEnabled: true,
          trayUsageEnabled: true,
          trayWegentUsageEnabled: true,
        })),
      } as unknown as PreferencesStore,
      requestExecutor,
      apply,
      codexSubscriptionActiveAtStartup: true,
    })

    await controller.refresh()

    expect(requestExecutor).not.toHaveBeenCalledWith('runtime.codex.rate_limits.read')
    expect(requestExecutor).not.toHaveBeenCalledWith('device.execute_command', expect.anything())
    expect(requestExecutor).not.toHaveBeenCalledWith('runtime.tasks.list')
    expect(apply).toHaveBeenCalledWith({
      usageTitle: null,
      usageTooltip: null,
      runningCount: 0,
      showRunningStatus: true,
    })
  })

  test('skips Codex quota when the local Codex subscription is off', async () => {
    const apply = vi.fn()
    const requestExecutor = vi.fn(async (method: string) => {
      if (method === 'runtime.tasks.running_count') return { runningCount: 0 }
      if (method === 'runtime.codex.rate_limits.read') {
        throw new Error('rate limits must not be read while the subscription is off')
      }
      if (method === 'executor.codex_home.status') {
        throw new Error('codex home must not be read while the subscription is off')
      }
      throw new Error('cloud quota unavailable')
    })
    const controller = new TrayNativeStatusController({
      preferences: {
        read: vi.fn(async () => ({
          language: 'zh-CN',
          trayRunningEnabled: true,
          trayUsageEnabled: true,
          trayWegentUsageEnabled: false,
          localCodexSubscriptionEnabled: false,
        })),
      } as unknown as PreferencesStore,
      requestExecutor,
      apply,
      codexSubscriptionActiveAtStartup: true,
    })

    await controller.refresh()

    expect(requestExecutor.mock.calls.map(call => call[0])).toEqual(['runtime.tasks.running_count'])
    expect(apply).toHaveBeenCalledWith({
      usageTitle: null,
      usageTooltip: null,
      runningCount: 0,
      showRunningStatus: true,
    })
  })

  test('skips Codex quota when the subscription was off at startup but is now on', async () => {
    const apply = vi.fn()
    const requestExecutor = vi.fn(async (method: string) => {
      if (method === 'runtime.tasks.running_count') return { runningCount: 0 }
      if (method === 'runtime.codex.rate_limits.read') {
        throw new Error('rate limits must wait for the restarted executor')
      }
      if (method === 'executor.codex_home.status') {
        throw new Error('codex home must wait for the restarted executor')
      }
      throw new Error('cloud quota unavailable')
    })
    const controller = new TrayNativeStatusController({
      preferences: {
        read: vi.fn(async () => ({
          language: 'zh-CN',
          trayRunningEnabled: true,
          trayUsageEnabled: true,
          trayWegentUsageEnabled: false,
          localCodexSubscriptionEnabled: true,
        })),
      } as unknown as PreferencesStore,
      requestExecutor,
      apply,
      codexSubscriptionActiveAtStartup: false,
    })

    await controller.refresh()

    expect(requestExecutor.mock.calls.map(call => call[0])).toEqual(['runtime.tasks.running_count'])
    expect(apply).toHaveBeenCalledWith({
      usageTitle: null,
      usageTooltip: null,
      runningCount: 0,
      showRunningStatus: true,
    })
  })

  test('respects native tray preferences and tolerates unavailable quota sources', async () => {
    const apply = vi.fn()
    const requestExecutor = vi.fn(async () => {
      throw new Error('unavailable')
    })
    const controller = new TrayNativeStatusController({
      preferences: {
        read: vi.fn(async () => ({
          language: 'en',
          trayRunningEnabled: false,
          trayUsageEnabled: false,
          trayWegentUsageEnabled: true,
        })),
      } as unknown as PreferencesStore,
      requestExecutor,
      apply,
      codexSubscriptionActiveAtStartup: true,
    })

    await controller.refresh()

    expect(requestExecutor).toHaveBeenCalledOnce()
    expect(requestExecutor).toHaveBeenCalledWith('executor.backend.quota')
    expect(apply).toHaveBeenCalledWith({
      usageTitle: null,
      usageTooltip: null,
      runningCount: 0,
      showRunningStatus: false,
    })
  })

  test('preserves immediate running-task feedback for short tasks while coalescing quota queries', async () => {
    vi.useFakeTimers()
    try {
      let runningCount = 0
      const apply = vi.fn()
      const requestExecutor = vi.fn(async (method: string) => {
        if (method === 'runtime.tasks.running_count') return { runningCount }
        if (method === 'executor.codex_home.status') return { shouldPromptMigration: false }
        if (method === 'runtime.codex.rate_limits.read') {
          return { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } }
        }
        return { data: { remaining: 100 }, quota_source: 'Quota' }
      })
      const controller = new TrayNativeStatusController({
        preferences: {
          read: vi.fn(async () => ({
            language: 'en',
            trayRunningEnabled: true,
            trayUsageEnabled: true,
            trayWegentUsageEnabled: true,
          })),
        } as unknown as PreferencesStore,
        requestExecutor,
        apply,
        codexSubscriptionActiveAtStartup: true,
      })

      // Initial startup refresh populates cached quota.
      await controller.refresh()
      const quotaCalls = () =>
        requestExecutor.mock.calls.filter(
          ([method]) =>
            method === 'executor.backend.quota' || method === 'runtime.codex.rate_limits.read'
        ).length
      expect(quotaCalls()).toBe(2)

      // A short task starts and finishes 50ms later within the quota cooldown window:
      // tray must still observe runningCount=1 and then runningCount=0 immediately,
      // while coalescing repeated quota queries into a single trailing refresh.
      runningCount = 1
      await vi.advanceTimersByTimeAsync(50)
      controller.handleExecutorEvent('response.created')
      await vi.advanceTimersByTimeAsync(0)
      expect(apply).toHaveBeenLastCalledWith(
        expect.objectContaining({ runningCount: 1, usageTitle: 'Codex  90%\nQuota 100' })
      )

      runningCount = 0
      await vi.advanceTimersByTimeAsync(50)
      controller.handleExecutorEvent('response.completed')
      await vi.advanceTimersByTimeAsync(0)
      expect(apply).toHaveBeenLastCalledWith(expect.objectContaining({ runningCount: 0 }))
      expect(quotaCalls()).toBe(2)

      // Trailing quota refresh runs once cooldown elapses.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(quotaCalls()).toBe(4)

      // Stopping cancels any scheduled trailing quota refresh.
      runningCount = 1
      controller.handleExecutorEvent('response.created')
      await vi.advanceTimersByTimeAsync(0)
      controller.stop()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(quotaCalls()).toBe(4)
    } finally {
      vi.useRealTimers()
    }
  })

  test('reports short tasks while a quota request is still pending', async () => {
    let runningCount = 0
    const quotaResult = { data: { remaining: 100 }, quota_source: 'Quota' }
    const quota = Promise.withResolvers<typeof quotaResult>()
    const apply = vi.fn()
    const requestExecutor = vi.fn(async (method: string) => {
      if (method === 'runtime.tasks.running_count') return { runningCount }
      return quota.promise
    })
    const controller = new TrayNativeStatusController({
      preferences: {
        read: vi.fn(async () => ({
          language: 'en',
          trayRunningEnabled: true,
          trayUsageEnabled: false,
          trayWegentUsageEnabled: true,
        })),
      } as unknown as PreferencesStore,
      requestExecutor,
      apply,
      codexSubscriptionActiveAtStartup: true,
    })

    const refresh = controller.refresh()
    try {
      await vi.waitFor(() => expect(requestExecutor).toHaveBeenCalledWith('executor.backend.quota'))

      runningCount = 1
      controller.handleExecutorEvent('response.created')
      await vi.waitFor(() =>
        expect(apply).toHaveBeenLastCalledWith(expect.objectContaining({ runningCount: 1 }))
      )

      runningCount = 0
      controller.handleExecutorEvent('response.completed')
      await vi.waitFor(() =>
        expect(apply).toHaveBeenLastCalledWith(expect.objectContaining({ runningCount: 0 }))
      )

      runningCount = 2
      controller.handleExecutorEvent('response.created')
      await vi.waitFor(() =>
        expect(apply).toHaveBeenLastCalledWith(expect.objectContaining({ runningCount: 2 }))
      )
      expect(
        requestExecutor.mock.calls.filter(([method]) => method === 'executor.backend.quota')
      ).toHaveLength(1)

      quota.resolve(quotaResult)
      await refresh
      expect(apply).toHaveBeenLastCalledWith(
        expect.objectContaining({ runningCount: 2, usageTitle: 'Quota 100' })
      )
    } finally {
      controller.stop()
      quota.resolve(quotaResult)
      await refresh
    }
  })
})
