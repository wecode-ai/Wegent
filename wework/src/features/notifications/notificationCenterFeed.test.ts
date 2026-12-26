import { expect, test } from 'vitest'
import { createNotificationCenterFeed } from './notificationCenterFeed'
import { defaultNotificationPreferences as initial } from './notificationPreferences'

test('a settings read during a write cannot discard the acknowledgement or block the inbox', async () => {
  const feed = createNotificationCenterFeed('concurrent-settings')
  let acknowledge!: () => void
  const pending = new Promise<void>(resolve => {
    acknowledge = resolve
  })
  const input = {
    api: {
      list: async () => null,
      getPreferences: async () => initial,
      updatePreferences: async () => {
        await pending
        return { ...initial, tasks: { ...initial.tasks, system: true } }
      },
    },
    runtimeApi: { getImNotificationSettings: async () => ({ global: { enabled: true } }) },
    paused: true,
  }
  const stop = feed.subscribe(() => {}, input as unknown as Parameters<typeof feed.subscribe>[1])
  try {
    await feed.refreshPreferences()
    const write = feed.updatePreference('tasks', 'system', true)
    await feed.refreshPreferences()
    expect(feed.getSnapshot()).toMatchObject({ busy: false, savingPreference: true })
    await expect(feed.updatePreference('tasks', 'system', false)).rejects.toThrow('busy')
    acknowledge()
    await write
    expect(feed.getSnapshot()).toMatchObject({
      savingPreference: false,
      preferences: { tasks: { system: true, im: true } },
    })
  } finally {
    stop()
  }
})
