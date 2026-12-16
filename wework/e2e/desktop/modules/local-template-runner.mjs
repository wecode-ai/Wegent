import assert from 'node:assert/strict'
import { DEFAULT_MODEL_ID, MODEL_PROVIDER_ID } from './shared.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { openCollaborationCatalog } from './collaboration-sidebar-navigation.mjs'
import { selectCollaborationProjectView } from './collaboration-project-navigation.mjs'
import { createLocalCollaborationProject } from './workspace-flows.mjs'

const testId = name => `[data-testid="${name}"]`

async function selectNativeRunner(control, timeoutMs) {
  const click = selector =>
    control.command('clickWhenEnabled', selector, { visible: true, timeoutMs })
  await click(testId('runner-selection-environment'))
  const prefix = 'runner-selection-environment-option-'
  const device = `[data-testid^="${prefix}"]:not([data-testid^="${prefix}policy:"])`
  await control.command('waitFor', device, { visible: true, timeoutMs })
  const id = (await control.command('getAttribute', device, { value: 'data-testid' })).slice(
    prefix.length
  )
  await click(device)
  const model = testId('runner-selection-model')
  const identity = JSON.stringify(['codex', MODEL_PROVIDER_ID, DEFAULT_MODEL_ID])
  await click(model)
  const option = `${testId('runner-selection-model-menu')} [role="option"][data-value='${identity}']`
  await control.command('waitFor', option, { timeoutMs })
  await control.command('scrollIntoView', option)
  await click(option)
  await control.command('waitFor', `${model}[data-value='${identity}']`, { timeoutMs })
  await click(testId('runner-selection-confirm'))
  return id
}

/** A template must accept a local runner before the first Issue prepares its directory. */
export async function verifyLocalTemplateRunner(control, content, timeoutMs) {
  const scoped = name => `${content} ${testId(name)}`
  const click = name =>
    control.command('clickWhenEnabled', scoped(name), { visible: true, timeoutMs })
  const name = `本地模板自动处理-${process.pid}`
  await openCollaborationCatalog(control, 'templates')
  await click('template-details-product-lifecycle')
  await click('template-use')
  const login = '[data-testid="cloud-connection-dialog"]'
  await control.command('waitFor', login, { visible: true, timeoutMs })
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        '[data-testid="collaboration-project-create-dialog"]'
      )
    ),
    0,
    'Offline project creation must request sign-in without offering local storage'
  )
  await control.command('click', '[data-testid="cloud-connection-close-button"]')
  await control.command('waitFor', login, { visible: false, timeoutMs })

  // Apply the template to an existing offline project through its settings.
  const { id: project_id } = await createLocalCollaborationProject(control, content, name)
  await selectCollaborationProjectView(control, content, 'manage', timeoutMs)
  await click('collaboration-project-settings-sharing')
  await click('project-template-import')
  await click('template-details-product-lifecycle')
  await click('template-use')
  await click('template-bindings-toggle')
  const environment = scoped('template-project-environment-select') + ':enabled'
  await control.command('scrollIntoView', environment, { visible: true, timeoutMs })
  await control.command('waitFor', environment, { visible: true, timeoutMs })

  // Defer model selection until the rule is enabled, even with a native default.
  const model = scoped('template-model-codex')
  await control.command('scrollIntoView', model, { visible: true, timeoutMs })
  await click('template-model-codex')
  await control.command('clickWhenEnabled', '[role="listbox"] [role="option"][data-value=""]', {
    visible: true,
    timeoutMs,
  })
  await control.command('waitFor', model + ' [data-value=""]', { visible: true, timeoutMs })
  await click('template-bindings-apply')
  await control.command('waitFor', scoped('template-bindings-apply'), { visible: false, timeoutMs })
  const readProject = () => requestExecutor(control, 'projects.get', { project_id }, timeoutMs)
  const { metadata } = await readProject()
  assert.deepEqual(Object.keys(metadata.execution_environment?.devices ?? {}), [])
  const [rule] = metadata.automatic_processing_rules
  assert.equal(rule.enabled, false)
  await click('collaboration-project-settings-automatic-processing')
  const toggle = `automatic-processing-enabled-${rule.id}`
  await click(toggle)
  const device = await selectNativeRunner(control, timeoutMs)
  await control.command('waitFor', `${scoped(toggle)}[aria-checked="true"]:enabled`, { timeoutMs })
  const [saved] = (await readProject()).metadata.automatic_processing_rules
  assert.equal(saved.enabled, true)
  assert.equal(saved.runnerSelection.execution_policy.mode, 'fixed')
  assert.equal(saved.runnerSelection.execution_policy.environment_id, device)
  assert.equal(saved.runnerSelection.model.source, 'native')
  assert.equal(saved.runnerSelection.model.model_id, DEFAULT_MODEL_ID)
}
