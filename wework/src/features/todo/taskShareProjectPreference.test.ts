import { expect, it, vi } from 'vitest'
import { taskShareProjectPreference } from './taskShareProjectPreference'

it('restores and clears only the source project on the same service and account', () => {
  const preference = () => taskShareProjectPreference('service', 1, 'local-a')
  preference().save('target')
  expect(preference().read()).toBe('target')
  expect(taskShareProjectPreference('service', 1, 'local-b').read()).toBe('')
  expect(taskShareProjectPreference('service', 2, 'local-a').read()).toBe('')
  expect(taskShareProjectPreference('other', 1, 'local-a').read()).toBe('')
  preference().save('')
  expect(preference().read()).toBe('')
})

it('keeps the picker usable when desktop storage is inaccessible', () => {
  vi.stubGlobal('localStorage', undefined)
  try {
    const preference = taskShareProjectPreference('service', 1, 'local-a')
    expect(preference.read()).toBe('')
    expect(() => preference.save('target')).not.toThrow()
  } finally {
    vi.unstubAllGlobals()
  }
})
