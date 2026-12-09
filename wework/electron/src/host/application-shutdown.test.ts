import { describe, expect, test, vi } from 'vitest'
import {
  ApplicationShutdownCoordinator,
  type ApplicationShutdownDependencies,
} from './application-shutdown.js'

function createFixture() {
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
    coordinator: new ApplicationShutdownCoordinator(dependencies),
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
})
