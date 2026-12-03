import assert from 'node:assert/strict'
import { withProjectRenderer } from './project-create-test-utils.mjs'

export async function openStandInManualCreate(control) {
  const add = '[data-testid="stand-in-create-role"]'
  const form = '[data-testid="stand-in-welcome-create-form"]'
  const name = '[data-testid="stand-in-role-name"]'
  await control.command('clickWhenEnabled', add)
  await control.command('clickWhenEnabled', form)
  await control.command('waitFor', name, { visible: true })
}

export async function openStandInDetails(control) {
  const details = '[data-testid="stand-in-details-open"]'
  await control.command('waitFor', details, { visible: true })
  if (
    (await control.command('getElementCount', '[data-testid="stand-in-details-popover"]')) === '0'
  )
    await control.command('clickWhenEnabled', details)
  await control.command('waitFor', '[data-testid="stand-in-details-popover"]')
}

export async function openStandInMemory(control) {
  if ((await control.command('getElementCount', '[data-testid="stand-in-memory-open"]')) === '0')
    await openStandInSettings(control)
  await control.command('clickWhenEnabled', '[data-testid="stand-in-memory-open"]')
  await control.command('waitFor', '[data-testid="stand-in-memory-panel"]')
}

export async function openStandInActivity(control) {
  if ((await control.command('getElementCount', '[data-testid="stand-in-work-dialog"]')) !== '0')
    return
  await openStandInDetails(control)
  await control.command('clickWhenEnabled', '[data-testid="stand-in-role-chat"]')
}

export async function openStandInExamples(control) {
  await openStandInDetails(control)
  await control.command('clickWhenEnabled', '[data-testid="stand-in-guide-open"]')
}

export async function verifyReadOnlyWorkActivity(control, taskId, captureScreenshot) {
  await openStandInDetails(control)
  const row = `[data-testid="stand-in-details-task-${taskId}"]`
  await control.command('clickWhenEnabled', row)
  const preview = '[data-testid="stand-in-details-activity"]'
  await control.command('waitFor', preview)
  assert.equal(
    await control.command('getElementCount', `${preview} [data-testid="chat-message-input"]`),
    '0'
  )
  await control.command('waitFor', '[data-testid="stand-in-details-open-task"]', {
    text: '在工作区打开对话',
  })
  await captureScreenshot(control, 'activity-readonly-preview.png')
  await control.command('click', '[data-testid="stand-in-details-back"]')
  await control.command('waitFor', `${row}:focus`)
  await control.command('click', '[data-testid="stand-in-details-open"]')
}

export async function openStandInSettings(control) {
  await openStandInDetails(control)
  await control.command('clickWhenEnabled', '[data-testid="stand-in-settings-open"]')
  await control.command('waitFor', '[data-testid="stand-in-profile-panel"]')
}

export async function closeStandInSettingsAfterBinding(control, timeoutMs) {
  // Binding reconciliation can unmount the settings between UI commands.
  const close = '[data-testid="stand-in-primary-profile-close"]'
  await control.command('waitFor', `${close}:disabled`, { visible: false, timeoutMs })
  await control.command('clickIfPresent', close)
  await control.command('waitFor', '[data-testid="stand-in-profile-panel"]', {
    visible: false,
    timeoutMs,
  })
}

/** Exercise the real shared header, memory discard guard and source hierarchy. */
export async function verifyStandInProfileNavigation(control, captureScreenshot) {
  const absent = async selector =>
    assert.equal(await control.command('getElementCount', selector), '0')
  const panel = '[data-testid="stand-in-profile-panel"]'
  await openStandInDetails(control)
  await control.command('waitFor', '[data-testid="stand-in-guide-open"]')
  await absent('[data-testid="stand-in-details-identity"] img')
  await openStandInSettings(control)
  await control.command('waitFor', '[data-testid="stand-in-primary-profile"]')
  for (const id of ['stand-in-primary-enabled', 'stand-in-guide-open', 'stand-in-role-chat'])
    await absent(`${panel} [data-testid="${id}"]`)
  await control.command('waitFor', '[data-testid="stand-in-memory-open"]')
  await captureScreenshot(control, 'stand-in-primary-single-lifecycle-control.png', panel)
  await control.command('click', '[data-testid="stand-in-memory-open"]')
  await control.command('waitFor', '[data-testid="stand-in-memory-back"]')
  await absent(`${panel} h2`)
  await captureScreenshot(control, 'stand-in-memory-single-line-header.png', panel)
  await control.command('click', '[data-testid="stand-in-memory-add"]')
  await control.command('fill', '[data-testid="stand-in-memory-content"]', {
    value: 'Discard this verification draft',
  })
  await control.command('click', '[data-testid="stand-in-memory-back"]')
  await control.command('waitFor', '[data-testid="stand-in-memory-discard"]')
  await control.command('click', '[data-testid="stand-in-memory-keep"]')
  assert.equal(
    await control.command('getValue', '[data-testid="stand-in-memory-content"]'),
    'Discard this verification draft'
  )
  await control.command('click', '[data-testid="stand-in-memory-path-settings"]')
  await control.command('click', '[data-testid="stand-in-memory-discard"]')
  await control.command('waitFor', '[data-testid="stand-in-primary-connections-open"]')
  await control.command('click', '[data-testid="stand-in-primary-connections-open"]')
  await control.command('waitFor', '[data-testid="stand-in-settings-path"]')
  await absent(`${panel} h2`)
  await captureScreenshot(control, 'stand-in-connections-single-line-header.png', panel)
  await control.command('click', '[data-testid="stand-in-primary-back-to-settings"]')
  await control.command('click', '[data-testid="stand-in-primary-profile-close"]')
  await control.command('waitFor', panel, { visible: false })
}

const profilePanel = '[data-testid="stand-in-profile-panel"]'
const profileBackdrop = '[data-testid="stand-in-profile-backdrop"]'

/** The dialog interprets a pointer press and release, so drive both in Electron. */
export async function clickStandInProfile({ inside = false } = {}) {
  await withProjectRenderer(async (client, target) => {
    const command = (method, params) => client({ action: 'command', target, method, params })
    const { result } = await command('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const backdrop = document.querySelector(${JSON.stringify(profileBackdrop)})
        const panel = document.querySelector(${JSON.stringify(profilePanel)})
        const bounds = backdrop.getBoundingClientRect()
        const width = panel.getBoundingClientRect().left - bounds.left
        const inside = ${inside}
        const x = Math.floor(inside ? panel.getBoundingClientRect().left + 4 : bounds.left + width / 2)
        const y = Math.floor(inside ? bounds.top + 4 : bounds.top + bounds.height / 2)
        const target = document.elementFromPoint(x, y)
        return { x, y, hit: inside ? panel.contains(target) : width > 0 && target === backdrop }
      })()`,
    })
    const { x, y, hit } = result?.value ?? {}
    assert.ok(hit, inside ? 'Expected the drawer surface' : 'Expected the drawer backdrop')
    for (const type of ['mousePressed', 'mouseReleased'])
      await command('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  })
}

/** Backdrop dismissal uses native pointer input and adds no data writes. */
export async function verifyStandInProfileBackdrop(control) {
  const preferences = '[data-testid="stand-in-preferences"]'
  await openStandInSettings(control)
  await control.command('waitFor', `${preferences}:not(:disabled)`, { visible: true })
  await clickStandInProfile({ inside: true })
  await control.command('waitFor', profilePanel, { visible: true })
  const initial = await control.command('getValue', preferences)
  const draft = initial + ' backdrop dismissal draft'
  await control.command('fill', preferences, { value: draft })
  await clickStandInProfile()
  await control.command('waitFor', '[data-testid="stand-in-primary-discard"]', { visible: true })
  await control.command('click', '[data-testid="stand-in-primary-keep-editing"]')
  assert.equal(await control.command('getValue', preferences), draft)
  await control.command('fill', preferences, { value: initial })
  await clickStandInProfile()
  await control.command('waitFor', profilePanel, { visible: false })
}
