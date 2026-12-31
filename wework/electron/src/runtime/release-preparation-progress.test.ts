import { expect, test, vi } from 'vitest'
import {
  spawnReleaseProcess,
  waitForPreparationPhases,
  waitForReleasePreparation,
} from './release-preparation-progress.mjs'
import { terminateProcessTree } from './runtime-supervisor.js'

test('rejects a preparation phase that exceeds its independent deadline', async () => {
  let now = 0
  const readProgress = vi.fn(async () => ({ phase: 'preparing' }))

  await expect(
    waitForPreparationPhases(readProgress, {
      phases: ['preparing', 'ready'],
      phaseTimeoutMs: 100,
      now: () => now,
      sleep: async () => {
        now += 100
      },
      description: 'Release preparation',
    })
  ).rejects.toThrow('Release preparation stalled: phase=preparing')
})

test('terminates a stalled preparation process when its phase deadline expires', async () => {
  const preparation = spawnReleaseProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    env: process.env,
  })
  const stop = vi.fn(child => terminateProcessTree(child, 1_000))
  try {
    await expect(
      waitForReleasePreparation(preparation, async () => ({ phase: 'preparing' }), {
        phaseTimeoutMs: 30,
        sleep: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 5))),
        stop,
        description: 'Release preparation',
      })
    ).rejects.toThrow('Release preparation stalled: phase=preparing')

    expect(stop).toHaveBeenCalledOnce()
    expect(preparation.child.exitCode !== null || preparation.child.signalCode !== null).toBe(true)
  } finally {
    if (preparation.child.exitCode === null && preparation.child.signalCode === null)
      await terminateProcessTree(preparation.child, 1_000).catch(() => undefined)
  }
})
