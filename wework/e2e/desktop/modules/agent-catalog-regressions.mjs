import { projectAgentAction } from './collaboration-project-navigation.mjs'
import { returnToProjectMembers } from './collaboration-settings-ux.mjs'
import assert from 'node:assert/strict'
import {
  createLocalCollaborationProject,
  openProjectAgentCreator,
  selectAgentEnvironment,
  setAgentRuntimeExpanded,
  selectCollaborationProjectView,
  waitForTestIdByText,
} from './workspace-flows.mjs'
import { checkCloudDefinition, openSavedCloudDefinition } from './workspace-agent-setup.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const scoped = selector => `${CONTENT} ${selector}`
const NATIVE_CATALOG_PATH = '/api/v1/resources/execution-environments'

export function assertNativeCatalogRequests(entries, beforeDeviceSelection = false) {
  const catalogs = entries.filter(entry => entry.path === NATIVE_CATALOG_PATH)
  assert.equal(
    catalogs.filter(entry => entry.unscoped).length,
    0,
    'Creation scanned an unscoped native catalog'
  )
  if (beforeDeviceSelection) {
    assert.equal(catalogs.length, 0, 'Native discovery started before selecting a device')
  }
}

export const nativeCatalogFault = (entry, fault) =>
  entry.method === 'GET' && entry.path === NATIVE_CATALOG_PATH && !entry.unscoped ? fault : null

export const hasScopedNativeFault = (entries, fault) =>
  entries.some(
    entry =>
      entry.method === 'GET' &&
      entry.path === NATIVE_CATALOG_PATH &&
      !entry.unscoped &&
      entry.fault === fault &&
      entry.status === 200 &&
      (fault !== 'hold-response' || entry.committedResponseHeld)
  )

/** Inspect the default without ever activating runtime settings. */
export async function readCloudDefaultWithoutOpeningRuntime(control, prefix, dialogId, timeoutMs) {
  await control.command(
    'waitFor',
    `[data-testid="${dialogId}-tab-runtime"][aria-expanded="false"]`,
    {
      timeoutMs,
    }
  )
  const trigger = `[data-testid="${prefix}-model"]`
  const options = `[data-testid="${prefix}-model-menu"] [role="option"]:not([data-value=""]):not([data-value="user_select"]):not([aria-disabled="true"])`
  await control.command(
    'waitFor',
    `${trigger}[data-value]:not([data-value=""]):not([data-value="user_select"])`,
    { timeoutMs }
  )
  const value = await control.command('getAttribute', trigger, { value: 'data-value' })
  await control.command('clickWhenEnabled', trigger, { timeoutMs })
  await control.command('waitFor', `${options}[aria-selected="true"]`, { timeoutMs })
  assert.equal(value, await control.command('getAttribute', options, { value: 'data-value' }))
  await control.command('press', trigger, { key: 'Escape' })
  await control.command('waitFor', `${trigger}[aria-expanded="false"]`, { timeoutMs })
  return cloudReference(value)
}

export async function selectFirstSavedCloudModel(control, timeoutMs) {
  const trigger = '[data-testid="wework-agent-model"]'
  await control.command('waitFor', trigger + '[data-value="user_select"]', { timeoutMs })
  await setAgentRuntimeExpanded(control, 'wework-agent-resource-creator', true, timeoutMs)
  await control.command('clickWhenEnabled', trigger, { timeoutMs })
  const options =
    '[data-testid="wework-agent-model-menu"] [role="option"]:not([data-value=""]):not([data-value="user_select"]):not([aria-disabled="true"])'
  await control.command('waitFor', options, { timeoutMs })
  const value = await control.command('getAttribute', options, { value: 'data-value' })
  await control.command('select', trigger, { value, timeoutMs })
  await control.command('waitFor', trigger + '[aria-expanded="false"]', { timeoutMs })
  assert.equal(await control.command('getValue', trigger), value)
  return cloudReference(value)
}

function cloudReference(value) {
  const identity = JSON.parse(value)
  assert.equal(identity[1], 'cloud', 'The first available model must be a cloud model')
  return {
    value,
    runtime: identity[0],
    reference: {
      type: identity[2],
      namespace: identity[3],
      resource_user_id: identity[4],
      name: identity[5],
    },
  }
}

export async function assertSavedCloudRouting(request, agent, model, executionPolicy) {
  assert.ok(agent.wegentTeamId, 'The saved Agent has no Team binding')
  const team = await request(`/api/teams/${agent.wegentTeamId}`)
  const bot = team.bots.find(entry => entry.role === 'leader')?.bot ?? team.bots[0]?.bot
  assert.ok(bot, 'The saved Team has no Bot')
  assert.deepEqual(bot.execution_policy, {
    mode: executionPolicy.mode,
    environment_id: executionPolicy.mode === 'fixed' ? executionPolicy.environment_id : null,
  })
  assert.equal(bot.model_policy.mode, 'fixed')
  assert.equal(bot.model_policy.model.source, 'cloud')
  assert.equal(bot.model_policy.model.runtime, model.runtime)
  assert.deepEqual(bot.model_policy.model.cloud_model, model.reference)
}

/** These transport faults still forward to the real Backend; no catalog is fabricated. */
export async function verifyCloudSaveDuringNativeFaults(
  control,
  { projectId, device, request, proxy, waitForApiValue, timeoutMs }
) {
  await returnToProjectMembers(control, scoped, timeoutMs)
  for (const fault of ['drop-response', 'hold-response']) {
    const name = `Cloud model with ${fault}-${process.pid}`
    proxy.rule = entry => nativeCatalogFault(entry, fault)
    const start = proxy.requests.length
    try {
      await openProjectAgentCreator(
        control,
        scoped('[data-testid="project-agent-add"]'),
        timeoutMs,
        'wework-agent-resource-creator'
      )
      await control.command('fill', '[data-testid="wework-agent-display-name"]', { value: name })
      await checkCloudDefinition(control, timeoutMs)
      await control.command('clickWhenEnabled', '[data-testid="wework-agent-resource-create"]', {
        timeoutMs,
      })
      const created = await waitForApiValue(
        () => request(`/api/v1/cloud-projects/${projectId}/chat-agents`),
        agents => agents.find(candidate => candidate.name === name),
        'Creation must save the definition without native discovery',
        timeoutMs
      )
      assertNativeCatalogRequests(proxy.requests.slice(start), true)
      await openSavedCloudDefinition(control, request, CONTENT, created, timeoutMs)
      const model = await selectFirstSavedCloudModel(control, timeoutMs)
      assertNativeCatalogRequests(proxy.requests.slice(start), true)
      await selectAgentEnvironment(
        control,
        'wework-agent-environment',
        String(device.id),
        timeoutMs,
        false,
        () => assertNativeCatalogRequests(proxy.requests.slice(start), true)
      )
      await waitForApiValue(
        async () => proxy.requests.slice(start),
        entries => hasScopedNativeFault(entries, fault),
        'The real native model catalog did not reach the fault proxy',
        timeoutMs
      )
      if (fault === 'drop-response') {
        await control.command(
          'waitFor',
          '[data-testid="wework-agent-resource-creator"] [role="alert"]',
          { timeoutMs }
        )
      }
      assert.equal(
        await control.command('getValue', '[data-testid="wework-agent-model"]'),
        model.value
      )
      await control.command('clickWhenEnabled', '[data-testid="wework-agent-resource-create"]', {
        timeoutMs,
      })
      await control.command('waitFor', '[data-testid="wework-agent-resource-creator"]', {
        visible: false,
        timeoutMs,
      })
      const agent = await waitForApiValue(
        () => request(`/api/v1/cloud-projects/${projectId}/chat-agents`),
        agents => agents.find(candidate => candidate.name === name),
        'Saving a cloud model during native discovery failure did not persist',
        timeoutMs
      )
      await assertSavedCloudRouting(request, agent, model, {
        mode: 'fixed',
        environment_id: String(device.id),
      })
      assertNativeCatalogRequests(proxy.requests.slice(start))
    } finally {
      proxy.rule = () => null
      for (const request of proxy.requests.filter(request => request.committedResponseHeld)) {
        await request.release()
      }
    }
  }
}

/** Reopening reads the saved local Agent through the real executor API. */
export async function verifyLocalBasicDefaultSave(control, timeoutMs, proxy) {
  const start = proxy.requests.length
  await createLocalCollaborationProject(control, CONTENT, `Default cloud model-${process.pid}`)
  await selectCollaborationProjectView(control, CONTENT, 'manage')
  await control.command('click', scoped('[data-testid="collaboration-project-settings-members"]'))
  await openProjectAgentCreator(control, scoped('[data-testid="project-agent-add"]'), timeoutMs)
  const name = `Local default model-${process.pid}`
  await control.command('fill', '[data-testid="cloud-project-chat-agent-display-name"]', {
    value: name,
  })
  const model = await readCloudDefaultWithoutOpeningRuntime(
    control,
    'cloud-project-chat-agent',
    'cloud-project-chat-agent-editor',
    timeoutMs
  )
  assertNativeCatalogRequests(proxy.requests.slice(start), true)
  await control.command('clickWhenEnabled', '[data-testid="cloud-project-chat-agent-save"]', {
    timeoutMs,
  })
  await control.command('waitFor', '[data-testid="cloud-project-chat-agent-editor"]', {
    visible: false,
    timeoutMs,
  })
  const row = await waitForTestIdByText(
    control,
    scoped('[data-testid="project-agent-list"]'),
    'project-agent-row-',
    name,
    timeoutMs
  )
  const agentId = row.slice('project-agent-row-'.length)
  // Unmount the project settings before reading the persisted Agent again.
  await selectCollaborationProjectView(control, CONTENT, 'board')
  await selectCollaborationProjectView(control, CONTENT, 'manage')
  await control.command('click', scoped('[data-testid="collaboration-project-settings-members"]'))
  await projectAgentAction(control, CONTENT, agentId, 'edit')
  await setAgentRuntimeExpanded(control, 'cloud-project-chat-agent-editor', true, timeoutMs)
  await control.command(
    'waitFor',
    '[data-testid="cloud-project-chat-agent-environment"][data-value="policy:project_pool"]',
    { timeoutMs }
  )
  await control.command(
    'waitFor',
    `[data-testid="cloud-project-chat-agent-model"][data-value='${model.value}']`,
    { timeoutMs }
  )
  await control.command('click', '[data-testid="cloud-project-chat-agent-cancel"]')
  assertNativeCatalogRequests(proxy.requests.slice(start), true)
  await verifyProjectAssistants(control, agentId, timeoutMs)
}

// A project owner can create a lead and assign the existing local agent in one visit.
async function verifyProjectAssistants(control, helperId, timeoutMs) {
  const lead = `Local lead-${process.pid}`
  const role = 'Reviewer'
  const duty = 'Check the submitted report'
  const selector = id => `[data-testid="${id}"]`
  const click = id => control.command('clickWhenEnabled', selector(id))
  const close = async () => {
    await click('cloud-project-chat-agent-cancel')
    await control.command('waitFor', selector('cloud-project-chat-agent-editor'), {
      visible: false,
    })
  }
  await openProjectAgentCreator(control, scoped(selector('project-agent-add')), timeoutMs)
  await control.command('fill', selector('cloud-project-chat-agent-display-name'), { value: lead })
  await control.command('waitFor', selector('cloud-project-chat-agent-save') + ':enabled')
  await click('agent-studio-tab-team')
  await click('agent-team-add-role')
  await control.command('waitFor', selector('agent-team-role-name'), { visible: true })
  await control.command('fill', selector('agent-team-role-name'), { value: role })
  await control.command('fill', selector('agent-team-role-duty'), { value: duty })
  await click('agent-team-assignee')
  await click(`agent-team-assign-agent-${helperId}`)
  // Changing the assignee must clear an unsaved model. Reopen the group to verify persistence.
  const model = selector('agent-team-model')
  const chooseModel = async () => {
    await click('agent-team-model')
    const option =
      selector('agent-team-model-menu') +
      ' [role="option"]:not([data-testid="agent-team-model-option-inherit"])'
    await control.command('clickWhenEnabled', option, { timeoutMs: 5000 })
    await control.command('waitFor', model + ':not([data-value="inherit"])', { timeoutMs: 5000 })
    return control.command('getAttribute', model, { value: 'data-value' })
  }
  await chooseModel()
  await click('agent-team-assignee')
  await click('agent-team-assign-later')
  await control.command('waitFor', model, { visible: false, timeoutMs: 3000 })
  await click('agent-team-assignee')
  await click('agent-team-assign-agent-' + helperId)
  await control.command('waitFor', model + '[data-value="inherit"]', { timeoutMs: 3000 })
  const selection = await chooseModel()
  await click('agent-team-save-role')
  const roleId = await waitForTestIdByText(
    control,
    selector('agent-team-panel'),
    'agent-team-role-agent-role-',
    role
  )
  await close()

  // The helper's summary also includes the lead name. Follow the saved assignment.
  const helperRow = scoped(selector(`project-agent-row-${helperId}`))
  await control.command('waitFor', helperRow + '[data-leader-id]', { visible: true })
  const leadId = await control.command('getAttribute', helperRow, { value: 'data-leader-id' })
  await projectAgentAction(control, CONTENT, leadId, 'edit')
  await control.command('waitFor', selector('agent-studio-tab-team'), { visible: true })
  await click('agent-studio-tab-team')
  await control.command('waitFor', selector('agent-team-lead'), { text: lead })
  await click(roleId)
  await control.command(
    'waitFor',
    `${selector('agent-team-assignee')}[data-value="agent:${helperId}"]`,
    {
      visible: true,
    }
  )
  assert.equal(await control.command('getValue', selector('agent-team-role-duty')), duty)
  assert.equal(await control.command('getAttribute', model, { value: 'data-value' }), selection)
  await close()
}
