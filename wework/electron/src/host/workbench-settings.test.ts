import { expect, test } from 'vitest'
import { InvalidSettings, workbenchSettings } from './workbench-settings.js'

test('desktop settings filter private data and validate the whole patch before persistence', async () => {
  const preferences = {
    cloudConnection: { token: 'private' },
    telemetryConsentAsked: true,
    browserFullControl: true,
    language: 'en',
  }
  const read = async () => ({ readable: true, preferences })
  const update = async (patch: Record<string, unknown>) => Object.assign(preferences, patch)
  for (const field of [
    { cloudConnection: null },
    { browserFullControl: false },
    { telemetryConsentAsked: false },
    { contextCompactionThreshold: 101 },
    { appearanceMode: 'blue' },
    { constructor: true },
    { supervisorModelSelection: { modelName: 'local', apiKey: 'private' } },
    { friendlyTaskTitleModel: { modelName: 'local' } },
    { browserDownloadDirectory: '../relative' },
  ]) {
    await expect(
      workbenchSettings({ patch: { language: 'system', ...field } }, read, update)
    ).rejects.toThrow(InvalidSettings)
  }
  const { settings } = await workbenchSettings({}, read, update)
  const patch = {
    projectAiModelSelection: {
      modelName: 'local',
      modelType: 'runtime',
      options: { effort: 'high' },
    },
  }
  expect((await workbenchSettings({ patch }, read, update)).settings).toMatchObject(patch)
  expect(settings.language).toBe('en')
  expect(settings).not.toHaveProperty('cloudConnection')
  expect(settings).not.toHaveProperty('browserFullControl')
  expect(settings).not.toHaveProperty('telemetryConsentAsked')
  await expect(
    workbenchSettings({}, async () => ({ readable: false, preferences: {} }), update)
  ).rejects.toThrow()
})
