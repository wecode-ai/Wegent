import { expect, test } from 'vitest'
import { createNotificationCenterFeed } from './notificationCenterFeed'
import { defaultNotificationPreferences as initial } from './notificationPreferences'

test('a settings read during a write cannot discard the acknowledgement or block the inbox', async () => {
  const feed = createNotificationCenterFeed('concurrent-settings')
  let acknowledge!: () => void
  const pending = new Promise<void>(resolve => {
    acknowledge = resolve
  })
  let im = false
  const input = {
    api: {
      list: async () => null,
      getPreferences: async () => initial,
      updatePreferences: async () => {
        await pending
        return { ...initial, tasks: { ...initial.tasks, system: true } }
      },
    },
    runtimeApi: { getImNotificationSettings: async () => ({ global: { enabled: im } }) },
    paused: true,
  }
  let stop = feed.subscribe(() => {}, input as unknown as Parameters<typeof feed.subscribe>[1])
  try {
    await feed.refreshPreferences()
    const write = feed.updatePreference('tasks', 'system', true)
    im = true
    stop()
    stop = feed.subscribe(() => {}, { ...input, api: { ...input.api } } as unknown as Parameters<
      typeof feed.subscribe
    >[1])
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
