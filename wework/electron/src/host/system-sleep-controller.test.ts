import { expect, test, vi } from 'vitest'
import { AwayModeController } from './away-mode-controller.js'
import { SystemSleepController } from './system-sleep-controller.js'

const blockers = new Set<number>()
let nextId = 0
vi.mock('electron', () => ({
  powerSaveBlocker: {
    start: () => {
      blockers.add(++nextId)
      return nextId
    },
    stop: (id: number) => blockers.delete(id),
    isStarted: (id: number) => blockers.has(id),
  },
}))

test('away mode and task activity share one blocker and roll back rejected changes', async () => {
  const sleep = new SystemSleepController()
  let offline = true
  const away = new AwayModeController({
    preventSleep: enabled => sleep.setPreventSleep(enabled),
    pauseQuestions: async () => {
      if (offline) throw new Error('Offline')
    },
  })
  sleep.setEnabled(false)
  sleep.setTaskActive('task', true)
  await expect(away.set('pauseQuestions', true)).rejects.toThrow('Offline')
  expect(away.snapshot.pauseQuestions).toBe(false)
  expect(blockers.size).toBe(0)
  offline = false
  await away.set('pauseQuestions', true)
  expect(blockers.size).toBe(0)
  await away.set('preventSleep', true)
  expect(blockers.size).toBe(1)
  sleep.setEnabled(true)
  await away.set('pauseQuestions', false)
  expect(blockers.size).toBe(1)
  expect(away.snapshot).toEqual({ preventSleep: true, pauseQuestions: false })
  await away.set('preventSleep', false)
  expect(blockers.size).toBe(1)
  sleep.setTaskActive('task', false)
  expect(blockers.size).toBe(0)
  await away.set('pauseQuestions', true)
  await away.set('preventSleep', true)
  offline = true
  await expect(away.set('pauseQuestions', false)).rejects.toThrow('Offline')
  expect(away.snapshot.pauseQuestions).toBe(true)
  expect(blockers.size).toBe(1)
  sleep.stop()
  expect(blockers.size).toBe(0)
})

test('a pending question change does not block sleep or lose the next window’s request', async () => {
  const first = Promise.withResolvers<void>()
  const away = new AwayModeController({
    preventSleep: () => {},
    pauseQuestions: enabled => (enabled ? first.promise : undefined),
  })
  const pause = away.set('pauseQuestions', true)
  const resume = away.set('pauseQuestions', false)
  await away.set('preventSleep', true)
  expect(away.snapshot).toEqual({ preventSleep: true, pauseQuestions: false })
  first.resolve()
  await Promise.all([pause, resume])
  expect(away.snapshot).toEqual({ preventSleep: true, pauseQuestions: false })
})
