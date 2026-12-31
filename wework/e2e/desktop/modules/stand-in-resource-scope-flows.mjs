import {
  configureAssistantModel,
  closeStandInSettingsAfterBinding,
  openStandInSettings,
} from './stand-in-profile-navigation.mjs'
import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureExperimentalFeaturesEnabled } from './preferences-automation-flows.mjs'
import { openConnectionTypePicker } from './stand-in-flows.mjs'
import { updateIssueAssistantDefinitions } from './stand-in-role-device-change.mjs'
import { reloadMainWindow } from './workspace-flows.mjs'

/** Exercise scope selection through the real renderer, RPC, provider and local settings store. */
export async function verifyStandInResourceScopes(
  control,
  rpc,
  providerId,
  accountRequest,
  { restore = true, uiTimeoutMs } = {}
) {
  const user = 9001
  const original = await rpc(control, 'runtime.stand_in.personal.get', { userId: user })
  const prefix = `stand-in-connection-${providerId}`
  const allSources = `[data-testid="${prefix}-scope-all-record"]`
  const open = async () => {
    await openStandInSettings(control)
    await control.command('click', '[data-testid="stand-in-primary-connections-open"]')
    await openConnectionTypePicker(control)
    await control.command(
      'clickWhenEnabled',
      `[data-testid="stand-in-add-${providerId}-connection"]`
    )
    await control.command('waitFor', `[data-testid="${prefix}-connections"]`)
    await control.command('waitFor', allSources)
  }
  try {
    await ensureExperimentalFeaturesEnabled(control)
    await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
    await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
    await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
    await configureAssistantModel(control, { timeoutMs: uiTimeoutMs })
    await open()
    await control.command('waitFor', '[data-testid="stand-in-connection-scope-status"]', {
      text: '尚未配置接收范围',
    })
    assert.equal(await control.command('getElementCount', `[data-testid="${prefix}-add-all"]`), '0')
    await control.command('clickWhenEnabled', allSources)
    await control.command('waitFor', `${allSources}[aria-checked="true"]`)
    await control.command('waitFor', `[data-testid="${prefix}-query"]`, { visible: false })
    await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-save"]')
    await control.command('waitFor', '[data-testid="stand-in-primary-profile"]', { visible: false })
    const all = await rpc(control, 'runtime.stand_in.personal.get', { userId: user })
    assert.deepEqual(
      all.primary.connections
        .filter(row => row.providerId === providerId)
        .map(row => [row.id, row.scope, row.profile, row.kind]),
      [['*', 'all', 'fixture', 'record']]
    )
    await open()
    await control.command('clickWhenEnabled', allSources)
    await control.command('fill', `[data-testid="${prefix}-query"]`, { value: 'batch' })
    await control.command('click', `[data-testid="${prefix}-search"]`)
    for (const resource of ['record-1', 'record-2'])
      await control.command('clickWhenEnabled', `[data-testid="${prefix}-result-${resource}"]`)
    await control.command('clickWhenEnabled', '[data-testid="stand-in-processing-settings-toggle"]')
    const policyId = `${prefix}-policy-record-1`
    const confirm = `[data-testid="${policyId}-confirm-replies"]`
    await control.command('waitFor', `${confirm}[aria-checked="true"]`)
    await control.command('clickWhenEnabled', confirm)
    await control.command('clickWhenEnabled', `[data-testid="${policyId}-keep-confirmation"]`)
    await control.command('waitFor', `${confirm}[aria-checked="true"]`)
    await control.command('clickWhenEnabled', confirm)
    await control.command('clickWhenEnabled', `[data-testid="${policyId}-allow-replies"]`)
    await control.command('waitFor', `${confirm}[aria-checked="false"]`)
    const draft = await rpc(control, 'runtime.stand_in.personal.get', { userId: user })
    assert.deepEqual(draft, all, 'Scope changes are a draft until saved')
    await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-save"]')
    await control.command('waitFor', '[data-testid="stand-in-primary-profile"]', { visible: false })
    const selected = await rpc(control, 'runtime.stand_in.personal.get', { userId: user })
    const rows = selected.primary.connections.filter(row => row.providerId === providerId)
    assert.deepEqual(
      rows.map(row => row.id),
      ['record-1', 'record-2']
    )
    assert.deepEqual(
      rows.map(row => row.policy.askBeforeAct),
      [false, true],
      'Only the explicitly confirmed scope allows continuous replies'
    )
    assert.ok(
      rows.every(
        row => row.scope === undefined && row.profile === 'fixture' && row.kind === 'record'
      )
    )
    const readAccount = async () => (await accountRequest('/v1/personal-assistant')).assistant
    const primaryDefinition = account => account.definitions.find(row => row.roleId === '@primary')
    const primary = primaryDefinition(await readAccount())
    assert.ok(primary?.settings, 'The primary profile save must sync portable settings')
    const updateSettings = settings =>
      updateIssueAssistantDefinitions(accountRequest, [
        {
          id: '@primary',
          name: primary.team.metadata.displayName,
          prompt: primary.ghost.spec.systemPrompt,
          settings,
        },
      ])
    // Signed-in profiles hydrate portable settings from the account after a reload.
    await updateSettings({
      ...primary.settings,
      model: { runtime: 'claude_code', provider: 'fixture', model_id: 'fixture' },
    })
    try {
      assert.equal(primaryDefinition(await readAccount()).settings.model.runtime, 'claude_code')
      await reloadMainWindow(control, 'The primary assistant runtime change did not reload')
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('waitFor', '[data-testid="stand-in-overview"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
      await open()
      await control.command(
        'clickWhenEnabled',
        '[data-testid="stand-in-processing-settings-toggle"]'
      )
      await control.command('waitFor', `[data-testid="${policyId}"]`)
      assert.equal(
        await control.command('getElementCount', confirm),
        '0',
        'A custom scope on Claude must not offer to disable confirmation'
      )
      await closeStandInSettingsAfterBinding(control)
    } finally {
      await updateSettings(primary.settings)
    }
  } finally {
    if (restore) {
      const current = await rpc(control, 'runtime.stand_in.personal.get', { userId: user })
      await rpc(control, 'runtime.stand_in.personal.save', {
        userId: user,
        settings: { ...original, version: current.version },
      })
    }
  }
}

/** Exercise list-mode auto-load, deterministic failure Retry, and multi-kind discovery. */
export async function verifyStandInListProviderRetry(
  control,
  rpc,
  providerId,
  installedPackageDir,
  uiTimeoutMs,
  { restore = true } = {}
) {
  const user = 9001
  const original = await rpc(control, 'runtime.stand_in.personal.get', { userId: user })
  const prefix = `stand-in-connection-${providerId}`
  const failFlagPath = join(installedPackageDir, 'list-fail-once.flag')
  const callsLogPath = join(installedPackageDir, 'list-calls.jsonl')
  const failureMessage = 'Temporary list source outage'
  const readCalls = async () => {
    try {
      const content = (await readFile(callsLogPath, 'utf8')).trim()
      return content ? content.split('\n').map(line => JSON.parse(line)) : []
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
  }
  try {
    await rm(callsLogPath, { force: true })
    await writeFile(failFlagPath, `${failureMessage}\n`)
    await openStandInSettings(control)
    await control.command('click', '[data-testid="stand-in-primary-connections-open"]')
    await openConnectionTypePicker(control)
    await control.command(
      'clickWhenEnabled',
      `[data-testid="stand-in-add-${providerId}-connection"]`
    )
    await control.command('waitFor', `[data-testid="${prefix}-connections"]`, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    assert.equal(
      await control.command('getElementCount', `[data-testid="${prefix}-query"]`),
      '0',
      'A list-mode provider must not render a search input'
    )
    assert.equal(
      await control.command('getElementCount', `[data-testid="${prefix}-search"]`),
      '0',
      'A list-mode provider must not render a search submit button'
    )
    await control.command('waitFor', `[data-testid="${prefix}-kind"]`, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    const alertSelector = `[data-testid="${prefix}-connections"] [role="alert"]`
    await control.command('waitFor', alertSelector, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    const alertText = (await control.command('getText', alertSelector)).trim()
    assert.ok(
      [
        '暂时无法完成此操作。请保留当前修改，重新加载后再试。',
        'This operation could not be completed. Keep your changes and reload before trying again.',
      ].includes(alertText),
      `Expected localized failure alert after list auto-load error, got: ${JSON.stringify(alertText)}`
    )
    const retryButton = `[data-testid="${prefix}-retry"]`
    await control.command('waitFor', retryButton, {
      visible: true,
      enabled: true,
      timeoutMs: uiTimeoutMs,
    })
    const callsAfterFailure = await readCalls()
    assert.deepEqual(
      callsAfterFailure,
      [{ kind: 'feed', query: '', cursor: null }],
      'Failed list auto-load must issue one initial call and wait for explicit Retry'
    )

    await control.command('clickWhenEnabled', retryButton, { timeoutMs: uiTimeoutMs })
    await control.command('waitFor', `[data-testid="${prefix}-result-feed-1"]`, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', `[data-testid="${prefix}-result-feed-2"]`, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', retryButton, { visible: false, timeoutMs: uiTimeoutMs })
    const callsAfterRetry = await readCalls()
    assert.deepEqual(callsAfterRetry, [
      { kind: 'feed', query: '', cursor: null },
      { kind: 'feed', query: '', cursor: null },
    ])

    // Multi-kind list provider must auto-load when switching resource kind.
    await control.command('clickWhenEnabled', `[data-testid="${prefix}-kind"]`, {
      timeoutMs: uiTimeoutMs,
    })
    await control.command(
      'clickWhenEnabled',
      '[role="listbox"] [role="option"][data-value="archive"]',
      {
        timeoutMs: uiTimeoutMs,
      }
    )
    await control.command('waitFor', `[data-testid="${prefix}-result-archive-1"]`, {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', `[data-testid="${prefix}-result-archive-1"]`, {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-save"]', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('waitFor', '[data-testid="stand-in-primary-profile"]', {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
    const saved = await rpc(control, 'runtime.stand_in.personal.get', { userId: user })
    assert.deepEqual(
      saved.primary.connections
        .filter(row => row.providerId === providerId)
        .map(row => [row.id, row.kind, row.profile]),
      [['archive-1', 'archive', 'fixture']]
    )
  } finally {
    await rm(failFlagPath, { force: true })
    await rm(callsLogPath, { force: true })
    if (restore) {
      const current = await rpc(control, 'runtime.stand_in.personal.get', { userId: user })
      await rpc(control, 'runtime.stand_in.personal.save', {
        userId: user,
        settings: { ...original, version: current.version },
      })
    }
  }
}

/** Calendar persistence uses the real scheduler store without dispatching an execution. */
export async function verifyStandInCalendarPolicy(control, rpc) {
  const name = 'Connection calendar policy'
  const original = await rpc(control, 'runtime.stand_in.personal.get', { userId: 9001 })
  let id
  let ordinaryId
  try {
    await reloadMainWindow(control, 'The restored personal settings did not reload')
    await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
    await control.command('waitFor', '[data-testid="stand-in-overview"]')
    await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
    await openStandInSettings(control)
    await control.command('click', '[data-testid="stand-in-primary-connections-open"]')
    await openConnectionTypePicker(control)
    await control.command('click', '[data-testid="stand-in-time-connections"]')
    const approval = '[data-testid="stand-in-calendar-policy-ask-before-act"]'
    await control.command('waitFor', `${approval}[aria-checked="false"]`)
    await control.command('clickWhenEnabled', approval)
    await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-save"]')
    await control.command('waitFor', '[data-testid="stand-in-primary-profile"]', { visible: false })
    const policy = await rpc(control, 'runtime.stand_in.personal.get', { userId: 9001 })
    assert.equal(policy.primary.calendar.policy.automatic, true)
    assert.equal(policy.primary.calendar.policy.askBeforeAct, true)
    await openStandInSettings(control)
    await control.command('click', '[data-testid="stand-in-primary-connections-open"]')
    await openConnectionTypePicker(control)
    await control.command('click', '[data-testid="stand-in-time-connections"]')
    await control.command('click', '[data-testid="create-automation-button"]')
    assert.equal(
      await control.command('getElementCount', '[data-testid="automation-goal-switch"]'),
      '0'
    )
    assert.equal(
      await control.command('getElementCount', '[data-testid="automation-conversation-mode"]'),
      '0'
    )
    await control.command('fill', '[data-testid="automation-name-input"]', { value: name })
    await control.command('fill', '[data-testid="automation-prompt-input"]', {
      value: 'Review the project’s outstanding items.',
    })
    await control.command('clickWhenEnabled', '[data-testid="automation-save-button"]')
    await control.command('waitFor', '[data-testid="automation-list-pane"]')
    const saved = (await rpc(control, 'runtime.automations.list', {})).items.find(
      item => item.name === name
    )
    assert.ok(saved, 'Calendar event must persist through the real automation RPC')
    id = saved.id
    assert.deepEqual(saved.taskRequest.standInOwner, { userId: 9001, roleId: '@primary' })
    assert.deepEqual(saved.taskRequest.standInCalendar, {})
    assert.equal(saved.prompt, 'Review the project’s outstanding items.')
    assert.equal(saved.conversationMode, 'independent')
    assert.equal(saved.taskRequest.initialGoal, undefined)
    assert.equal(saved.taskPayload.executionRequest, undefined)
    const taskRequest = { ...saved.taskRequest }
    delete taskRequest.standInCalendar
    delete taskRequest.standInOwner
    const created = await rpc(control, 'runtime.automations.create', {
      automation: { ...saved, id: '', version: 0, name: 'Independent scheduled work', taskRequest },
    })
    ordinaryId = created.automation.id
    await control.command('clickWhenEnabled', '[data-testid="workspace-tab-add"]')
    await control.command(
      'clickWhenEnabled',
      '[data-testid="workspace-tab-add-tool-automations.navigation"]'
    )
    await control.command('waitFor', '[data-testid="personal-stand-in-button"]')
    await control.command('waitFor', `[data-testid="automation-open-${ordinaryId}"]`)
    // The retained, hidden calendar is not part of the visible ordinary schedule list.
    assert.equal(
      await control.command('getElementCount', `[data-testid="automation-open-${id}"]`, {
        visible: true,
      }),
      '0'
    )
    await control.command('click', `[data-testid="automation-open-${ordinaryId}"]`)
    await control.command('waitFor', '[data-testid="automation-goal-switch"]')
    await control.command('waitFor', '[data-testid="automation-conversation-mode"]')
    await control.command('navigate', 'body', { value: '/stand-in?view=scheduled' })
    await control.command('waitFor', `[data-testid="automation-open-${id}"]`)
    assert.equal(
      await control.command('getElementCount', `[data-testid="automation-open-${ordinaryId}"]`),
      '0'
    )
    const retained = (await rpc(control, 'runtime.automations.list', {})).items.find(
      item => item.id === id
    )
    assert.deepEqual(retained, saved, 'Using ordinary schedules must not mutate calendar entries')
    await control.command('click', `[data-testid="automation-open-${id}"]`)
    await control.command('waitFor', '[data-testid="automation-prompt-input"]')
    assert.equal(
      await control.command('getElementCount', '[data-testid="automation-immediate-switch"]'),
      '0'
    )
    await control.command('click', '[data-testid="automation-detail-close"]')
    await control.command('click', '[data-testid="stand-in-primary-cancel"]')
  } finally {
    if (id) await rpc(control, 'runtime.automations.delete', { automationId: id })
    if (ordinaryId) await rpc(control, 'runtime.automations.delete', { automationId: ordinaryId })
    const current = await rpc(control, 'runtime.stand_in.personal.get', { userId: 9001 })
    await rpc(control, 'runtime.stand_in.personal.save', {
      userId: 9001,
      settings: { ...original, version: current.version },
    })
  }
}
