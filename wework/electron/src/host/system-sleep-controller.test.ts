import { expect, test, vi } from 'vitest'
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
  const accept = async () => {}
  const reject = async () => {
    throw new Error('Offline')
  }
  sleep.setEnabled(false)
  sleep.setTaskActive('task', true)
  await expect(sleep.setAwayMode(true, reject)).rejects.toThrow('Offline')
  expect(sleep.awayMode).toBe(false)
  expect(blockers.size).toBe(0)
  await sleep.setAwayMode(true, accept)
  expect(blockers.size).toBe(1)
  sleep.setEnabled(true)
  await sleep.setAwayMode(false, accept)
  expect(blockers.size).toBe(1)
  sleep.setTaskActive('task', false)
  expect(blockers.size).toBe(0)
  await sleep.setAwayMode(true, accept)
  await expect(sleep.setAwayMode(false, reject)).rejects.toThrow('Offline')
  expect(sleep.awayMode).toBe(true)
  expect(blockers.size).toBe(1)
  sleep.stop()
  expect(blockers.size).toBe(0)
})
