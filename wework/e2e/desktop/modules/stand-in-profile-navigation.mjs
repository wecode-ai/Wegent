import { requestExecutor } from './executor-rpc.mjs'
import { until } from './plugin-regression-fixture.mjs'
import { revealHeaderControl, selectDesktopView } from './workbench-navigation.mjs'
import assert from 'node:assert/strict'
import { clickDrawerWithNativeMouse } from './project-create-test-utils.mjs'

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
  await revealHeaderControl(control, details)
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

export async function verifyStandInToolReviewSetting(control, captureScreenshot) {
  const panel = '[data-testid="stand-in-profile-panel"]'
  const setting =
    '[data-testid="stand-in-task-permissions"] [data-testid="permission-mode-menu-button"]'
  const openExecution = async checked => {
    await openStandInSettings(control)
    await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-execution-toggle"]')
    await control.command('clickWhenEnabled', setting)
    const mode = checked ? 'manual' : 'ai'
    await control.command(
      'waitFor',
      `[data-testid="command-approval-${mode}"][aria-current="true"]`
    )
  }
  const save = async () => {
    await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-save"]')
    await control.command('waitFor', '[data-testid="stand-in-primary-save"]:enabled', {
      visible: false,
    })
    await closeStandInSettingsAfterBinding(control)
  }

  await openExecution(false)
  await captureScreenshot(control, 'assistant-tool-review-default.png', panel)
  await control.command('clickWhenEnabled', '[data-testid="command-approval-manual"]')
  await save()
  await openExecution(true)
  await control.command('clickWhenEnabled', '[data-testid="command-approval-ai"]')
  await save()
  await openExecution(false)
  await control.command('clickWhenEnabled', '[data-testid="command-approval-ai"]')
  await closeStandInSettingsAfterBinding(control)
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

export function clickStandInProfile(options) {
  return clickDrawerWithNativeMouse(profileBackdrop, profilePanel, options)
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

export async function startTaskFromStandIn(control, timeoutMs) {
  await selectDesktopView(control, 'task', timeoutMs)
  await control.command(
    'clickWhenEnabled',
    '[data-workspace-tab-content][aria-hidden="false"] [data-testid="new-chat-button"]',
    { visible: true, timeoutMs }
  )
}

export async function openExplicitModelMenu(control, trigger, { requireSelection = false } = {}) {
  const menu = '[data-testid="model-selector-menu"]'
  await control.command('clickWhenEnabled', trigger)
  await control.command('waitFor', menu)
  await until(
    async () => {
      if ((await control.command('getAttribute', menu, { value: 'data-panel' })) === 'simple') {
        await control.command('clickWhenEnabled', `${menu} [data-testid="model-advanced-toggle"]`)
        return false
      }
      // Catalog initialization can briefly expose advanced view before resolving a selection.
      return (
        Number(
          await control.command(
            'getElementCount',
            `${menu}[data-panel="advanced"]${requireSelection ? ' [role="radio"][aria-checked="true"]' : ''}`,
            { visible: true }
          )
        ) > 0
      )
    },
    ready => ready,
    'The explicit model menu did not become ready'
  )
}

const byId = id => `[data-testid=${JSON.stringify(id)}]`

export async function verifyAssistantComposer(control, chat, timeoutMs) {
  await control.command('waitFor', chat + ' ' + byId('chat-message-input'), {
    visible: true,
    timeoutMs,
  })
  assert.equal(
    await control.command('getElementCount', chat + ' ' + byId('model-selector-button')),
    '0',
    'Assistant chats must use the saved profile model'
  )
}

async function defaultAssistantModelKey(deviceRpc) {
  const catalog = await deviceRpc('runtime.runner.catalog', { includeCodex: true })
  const model = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
  assert.ok(model, 'The assistant fixture requires a default Codex model on the execution device')
  return [model.runtime, model.provider, model.model_id]
}

export async function configureAssistantModel(
  control,
  {
    chat,
    key,
    timeoutMs,
    role = false,
    deviceRpc = (method, params) => requestExecutor(control, method, params, timeoutMs),
  }
) {
  if (chat) {
    await verifyAssistantComposer(control, chat, timeoutMs)
    await control.command(
      'clickWhenEnabled',
      chat + ' ' + byId('stand-in-conversation-configure-model'),
      { timeoutMs }
    )
  } else {
    await openStandInSettings(control)
  }
  await saveAssistantModel(control, {
    key: key ?? (await defaultAssistantModelKey(deviceRpc)),
    timeoutMs,
    role,
  })
}

/** Save the model alongside any other changes in the open assistant profile. */
export async function saveAssistantModel(control, { key, timeoutMs, role = false }) {
  const panel = byId(role ? 'stand-in-settings' : 'stand-in-primary-profile')
  await control.command(
    'clickWhenEnabled',
    byId(role ? 'stand-in-advanced-open' : 'stand-in-primary-execution-toggle'),
    { timeoutMs }
  )
  await openExplicitModelMenu(control, panel + ' ' + byId('model-selector-button'))
  const option = byId('model-option-' + JSON.stringify(key))
  await control.command('waitFor', option, { timeoutMs })
  await control.command('scrollIntoView', option)
  await control.command('clickWhenEnabled', option, { timeoutMs })
  await control.command('press', 'body', { key: 'Escape' })
  await control.command('waitFor', byId('model-selector-menu'), { visible: false, timeoutMs })
  await control.command(
    'clickWhenEnabled',
    byId(role ? 'stand-in-save' : 'stand-in-primary-save'),
    { timeoutMs }
  )
  if (role) {
    await control.command('waitFor', byId('stand-in-saved'), { timeoutMs })
    await control.command('clickWhenEnabled', byId('stand-in-close'), { timeoutMs })
  }
  await control.command('waitFor', panel, { visible: false, timeoutMs })
}
