import assert from 'node:assert/strict'
import { DEFAULT_MODEL_ID, MODEL_PROVIDER_ID } from './shared.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { openCollaborationCatalog } from './collaboration-sidebar-navigation.mjs'
import {
  selectCollaborationProjectView,
  waitForProjectIdentity,
} from './collaboration-project-navigation.mjs'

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
  await control.command('waitFor', scoped('project-create-template-section'), {
    visible: true,
    timeoutMs,
  })
  await control.command('fill', scoped('collaboration-project-name-input'), { value: name })
  await click('template-environment-selection-toggle')
  const local = `${content} [data-testid^="template-authorize-environment-"]`
  await control.command('waitFor', local, { visible: true, timeoutMs })
  if ((await control.command('getAttribute', local, { value: 'aria-checked' })) === 'false')
    await control.command('clickWhenEnabled', local, { visible: true, timeoutMs })
  await control.command('waitFor', local + '[aria-checked="true"]', { timeoutMs })
  await click('collaboration-project-create-confirm')
  await waitForProjectIdentity(control, content, name, timeoutMs)
  const prefix = 'collaboration-workspace-project-'
  const selected = `${content} [data-testid^="${prefix}"][aria-current="page"]`
  await control.command('waitFor', selected, { text: name, timeoutMs })
  const project_id = (
    await control.command('getAttribute', selected, { value: 'data-testid' })
  ).slice(prefix.length)
  const readProject = () => requestExecutor(control, 'projects.get', { project_id }, timeoutMs)
  const { metadata } = await readProject()
  assert.deepEqual(Object.keys(metadata.execution_environment?.devices ?? {}), [])
  const [rule] = metadata.automatic_processing_rules
  assert.equal(rule.enabled, false)
  await selectCollaborationProjectView(control, content, 'manage', timeoutMs)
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
