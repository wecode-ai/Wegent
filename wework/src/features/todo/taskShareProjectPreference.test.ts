import { expect, it, vi } from 'vitest'
import { taskShareProjectPreference } from './taskShareProjectPreference'

it('restores and clears only the source project on the same service, account, and device', () => {
  const preference = () => taskShareProjectPreference('service', 1, 'device-a', 'local-a')
  preference().save('target')
  expect(preference().read()).toBe('target')
  expect(taskShareProjectPreference('service', 1, 'device-a', 'local-b').read()).toBe('')
  expect(taskShareProjectPreference('service', 2, 'device-a', 'local-a').read()).toBe('')
  expect(taskShareProjectPreference('other', 1, 'device-a', 'local-a').read()).toBe('')
  expect(taskShareProjectPreference('service', 1, 'device-b', 'local-a').read()).toBe('')
  expect(taskShareProjectPreference('service', '1', 'device-a', 'local-a').read()).toBe('target')
  preference().save('')
  expect(preference().read()).toBe('')
})

it('keeps the picker usable when desktop storage is inaccessible', () => {
  vi.stubGlobal('localStorage', undefined)
  try {
    const preference = taskShareProjectPreference('service', 1, 'device-a', 'local-a')
    expect(preference.read()).toBe('')
    expect(() => preference.save('target')).not.toThrow()
  } finally {
    vi.unstubAllGlobals()
  }
})
