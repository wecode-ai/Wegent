import { describe, expect, test, vi } from 'vitest'
import {
  ApplicationShutdownCoordinator,
  type ApplicationShutdownDependencies,
  type ApplicationShutdownOptions,
} from './application-shutdown.js'

function createFixture(options?: ApplicationShutdownOptions) {
  const dependencies: ApplicationShutdownDependencies = {
    cancelStartupPresentation: vi.fn(),
    stopServices: vi.fn(async () => {}),
    closeStartupSplash: vi.fn(async () => {}),
    closeLocalStores: vi.fn(async () => {}),
    awaitReleaseConfirmation: vi.fn(async () => {}),
    onError: vi.fn(),
  }
  return {
    dependencies,
    coordinator: new ApplicationShutdownCoordinator(dependencies, options),
  }
}

describe('ApplicationShutdownCoordinator', () => {
  test('clears a rejected service teardown so recovery can retry and quit cleanly', async () => {
    const { dependencies, coordinator } = createFixture()
    vi.mocked(dependencies.stopServices).mockRejectedValueOnce(new Error('runtime busy'))

    await expect(coordinator.prepare(true)).rejects.toThrow('runtime busy')
    expect(coordinator.isShuttingDown).toBe(false)
    expect(coordinator.isExiting).toBe(false)
    expect(dependencies.closeStartupSplash).not.toHaveBeenCalled()

    await expect(coordinator.prepare(true)).resolves.toBeUndefined()
    expect(dependencies.stopServices).toHaveBeenCalledTimes(2)
    expect(coordinator.isShuttingDown).toBe(true)
    expect(coordinator.isExiting).toBe(false)
    expect(dependencies.closeStartupSplash).not.toHaveBeenCalled()

    const exit = vi.fn()
    await coordinator.requestExit(exit)
    expect(coordinator.isExiting).toBe(true)
    expect(dependencies.stopServices).toHaveBeenCalledTimes(2)
    expect(dependencies.closeStartupSplash).toHaveBeenCalledOnce()
    expect(dependencies.closeLocalStores).toHaveBeenCalledOnce()
    expect(exit).toHaveBeenCalledOnce()
  })

  test('still closes the startup splash and exits when a user closes after cleanup failure', async () => {
    const { dependencies, coordinator } = createFixture()

    await coordinator.prepare(true)
    expect(coordinator.isShuttingDown).toBe(true)
    expect(coordinator.isExiting).toBe(false)
    expect(dependencies.closeStartupSplash).not.toHaveBeenCalled()

    // Simulate a subsequent close request after backup/cleanup failed while the splash stayed open.
    const exit = vi.fn()
    await coordinator.requestExit(exit)
    expect(coordinator.isExiting).toBe(true)
    expect(dependencies.closeStartupSplash).toHaveBeenCalledOnce()
    expect(dependencies.closeLocalStores).toHaveBeenCalledOnce()
    expect(exit).toHaveBeenCalledOnce()

    // Duplicate quit triggers after exit started reuse the single exit sequence.
    const duplicateExit = vi.fn()
    await coordinator.requestExit(duplicateExit)
    expect(duplicateExit).not.toHaveBeenCalled()
  })

  test('closes the startup splash and exits even if service teardown fails during final quit', async () => {
    const { dependencies, coordinator } = createFixture()
    vi.mocked(dependencies.stopServices).mockRejectedValueOnce(new Error('service hung'))

    const exit = vi.fn()
    await coordinator.requestExit(exit)
    expect(dependencies.onError).toHaveBeenCalledOnce()
    expect(dependencies.closeStartupSplash).toHaveBeenCalledOnce()
    expect(dependencies.closeLocalStores).toHaveBeenCalledOnce()
    expect(exit).toHaveBeenCalledOnce()
  })

  test('keeps a stalled service teardown single-flight across timed-out retries', async () => {
    const { dependencies, coordinator } = createFixture({ stepTimeoutMs: 20 })
    let finishStop: (() => void) | null = null
    dependencies.stopServices.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishStop = resolve
        })
    )

    await expect(coordinator.prepare(true)).rejects.toThrow(
      'Desktop services did not stop within 20ms'
    )
    // The guard stays set while the underlying stop is still pending so other
    // lifecycle work cannot start during the teardown window.
    expect(coordinator.isShuttingDown).toBe(true)
    expect(coordinator.isExiting).toBe(false)
    expect(dependencies.closeStartupSplash).not.toHaveBeenCalled()

    await expect(coordinator.prepare(true)).rejects.toThrow(
      'Desktop services did not stop within 20ms'
    )
    expect(dependencies.stopServices).toHaveBeenCalledOnce()
    expect(coordinator.isShuttingDown).toBe(true)
    expect(coordinator.isExiting).toBe(false)

    finishStop?.()
    await coordinator.prepare(true)
    expect(dependencies.stopServices).toHaveBeenCalledOnce()
    expect(coordinator.isShuttingDown).toBe(true)
    expect(coordinator.isExiting).toBe(false)
  })

  test('keeps a stalled startup splash close single-flight across timed-out retries', async () => {
    const { dependencies, coordinator } = createFixture({ stepTimeoutMs: 20 })
    let finishClose: (() => void) | null = null
    dependencies.closeStartupSplash.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finishClose = resolve
        })
    )

    await coordinator.prepare(true)
    await expect(coordinator.prepare(false)).rejects.toThrow(
      'Startup splash did not close within 20ms'
    )
    await expect(coordinator.prepare(false)).rejects.toThrow(
      'Startup splash did not close within 20ms'
    )
    expect(dependencies.closeStartupSplash).toHaveBeenCalledOnce()

    finishClose?.()
    await coordinator.prepare(false)
    expect(dependencies.closeStartupSplash).toHaveBeenCalledOnce()
  })

  test('preserves both service and splash timeout errors when preparation fails', async () => {
    const { dependencies, coordinator } = createFixture({ stepTimeoutMs: 20 })
    dependencies.stopServices.mockImplementationOnce(() => new Promise<void>(() => {}))
    dependencies.closeStartupSplash.mockImplementationOnce(() => new Promise<void>(() => {}))

    let caught: unknown
    try {
      await coordinator.prepare(false)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(AggregateError)
    expect(((caught as AggregateError).errors as Error[]).map(error => error.message)).toEqual([
      'Desktop services did not stop within 20ms',
      'Startup splash did not close within 20ms',
    ])
    expect(coordinator.isShuttingDown).toBe(true)
    expect(coordinator.isExiting).toBe(false)
  })

  test('still exits within bounded time when every shutdown step stalls', async () => {
    const { dependencies, coordinator } = createFixture({ stepTimeoutMs: 20 })
    dependencies.stopServices.mockImplementationOnce(() => new Promise<void>(() => {}))
    dependencies.closeStartupSplash.mockImplementationOnce(() => new Promise<void>(() => {}))
    dependencies.closeLocalStores.mockImplementationOnce(() => new Promise<void>(() => {}))
    dependencies.awaitReleaseConfirmation.mockImplementationOnce(() => new Promise<void>(() => {}))
    const exit = vi.fn()

    await coordinator.requestExit(exit)

    expect(coordinator.isExiting).toBe(true)
    expect(dependencies.onError).toHaveBeenCalledTimes(3)
    const [shutdownError, storesError, releaseError] = dependencies.onError.mock.calls.map(
      ([error]) => error
    )
    expect(shutdownError).toBeInstanceOf(AggregateError)
    expect(
      ((shutdownError as AggregateError).errors as Error[]).map(error => error.message)
    ).toEqual([
      'Desktop services did not stop within 20ms',
      'Startup splash did not close within 20ms',
    ])
    expect((storesError as Error).message).toBe('Local stores did not close within 20ms')
    expect((releaseError as Error).message).toBe(
      'Release confirmation did not complete within 20ms'
    )
    expect(exit).toHaveBeenCalledOnce()
    const duplicateExit = vi.fn()
    await coordinator.requestExit(duplicateExit)
    expect(duplicateExit).not.toHaveBeenCalled()
  })
})
