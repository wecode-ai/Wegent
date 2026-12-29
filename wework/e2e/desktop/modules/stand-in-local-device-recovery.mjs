import { DEFAULT_STEP_TIMEOUT_MS } from './shared.mjs'

const testId = id => `[data-testid=${JSON.stringify(id)}]`

async function verifyLocalOnlyInventory(control) {
  // The combined inventory includes this computer even without cloud or remote devices.
  await control.command('waitFor', '[data-testid^="connection-device-app-record-"]', {
    text: '当前电脑',
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', testId('cloud-work-filter-all'))
  await control.command('clickWhenEnabled', testId('cloud-work-device-type'))
  for (const type of ['cloud', 'remote']) {
    await control.command('waitFor', testId('cloud-work-device-type-option-' + type), {
      text: '(0)',
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
  }
  await control.command('clickWhenEnabled', testId('cloud-work-device-type-option-cloud'))
  await control.command('waitFor', testId('cloud-work-devices-empty'), {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  await control.command('clickWhenEnabled', testId('cloud-work-clear-filters'))
  await control.command('waitFor', testId('cloud-work-local-device-guidance'))
}

/** Reuse the local stand-in checkpoint to verify recovery without cloud devices. */
export async function verifyStandInLocalDeviceRecovery(control, conversationSelector) {
  await control.command('navigate', 'body', { value: '/cloud-work' })
  await verifyLocalOnlyInventory(control)
  await control.command('clickWhenEnabled', testId('cloud-work-local-version-button'))
  await control.command('waitFor', testId('about-settings-page'))
  await control.command('waitFor', testId('about-app-version'), { text: 'v' })
  await control.command('clickWhenEnabled', testId('settings-back-button'))
  await control.command('waitFor', testId('cloud-work-page'))
  await verifyLocalOnlyInventory(control)
  await control.command('clickWhenEnabled', testId('personal-stand-in-button'))
  await control.command('waitFor', conversationSelector)
}
