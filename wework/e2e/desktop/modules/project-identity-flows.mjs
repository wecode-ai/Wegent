import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_DEVICE_ID,
  COMPOSER_READY_STABILITY_MS,
  FRESH_CHAT_COMPLETION_TEXT,
  FRESH_CHAT_PROMPT,
  WORKBENCH_READY_TIMEOUT_MS,
  assert,
  selectE2EModel,
} from './shared.mjs'
import { readCloudProjectTask } from './cloud-attachment-flow.mjs'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'

async function waitForProjectsByTitle(
  control,
  expectedTitle,
  expectedCount,
  message,
  timeoutMs,
  stableMs
) {
  const startedAt = Date.now()
  let matchingKey = null
  let matchingSince = null
  let projectIds = []
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const projectMenuTestIds = snapshot.testIds.filter(testId => testId.startsWith('project-menu-'))
    projectIds = []
    for (const projectMenuTestId of projectMenuTestIds) {
      const projectId = projectMenuTestId.slice('project-menu-'.length)
      const title = await control.command('getText', `[data-testid="project-title-${projectId}"]`)
      if (title.trim() === expectedTitle) projectIds.push(projectId)
    }
    projectIds.sort()
    if (projectIds.length === expectedCount) {
      const nextKey = JSON.stringify(projectIds)
      if (nextKey !== matchingKey) {
        matchingKey = nextKey
        matchingSince = Date.now()
      }
      if (Date.now() - matchingSince >= stableMs) return { projectIds, snapshot }
    } else {
      matchingKey = null
      matchingSince = null
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  }
  throw new Error(`${message}; expected ${expectedCount} projects, found ${projectIds.join(', ')}`)
}

export async function waitForSingleProjectByTitle(
  control,
  expectedTitle,
  message,
  timeoutMs,
  stableMs = 0
) {
  const { projectIds, snapshot } = await waitForProjectsByTitle(
    control,
    expectedTitle,
    1,
    message,
    timeoutMs,
    stableMs
  )
  return { projectId: projectIds[0], snapshot }
}

export async function verifyLocalAndCloudProjectIdentity(control, projectTitle, cloudProjectId) {
  const debug = await waitForWorkbenchDebugState(
    control,
    snapshot => {
      const devices = snapshot.workbench?.devices ?? []
      const local = devices.find(device => device.device_type === 'local')
      const cloud = devices.find(device => device.device_id === CLOUD_DEVICE_ID)
      return (
        local?.runtime_instance_id &&
        cloud?.runtime_instance_id &&
        local.runtime_routes?.some(route => route.kind === 'local-ipc') &&
        local.runtime_routes?.some(route => route.kind === 'app-ipc')
      )
    },
    'The local Executor was not visible through both IPC and its real backend registration',
    WORKBENCH_READY_TIMEOUT_MS
  )
  const local = debug.workbench.devices.find(device => device.device_type === 'local')
  const cloud = debug.workbench.devices.find(device => device.device_id === CLOUD_DEVICE_ID)
  assert.notEqual(
    local.runtime_instance_id,
    cloud.runtime_instance_id,
    'The local and cloud fixtures must run independent Executors'
  )
  const { projectIds, snapshot } = await waitForProjectsByTitle(
    control,
    projectTitle,
    2,
    'Same-path projects on independent Executors must each appear once',
    WORKBENCH_READY_TIMEOUT_MS,
    COMPOSER_READY_STABILITY_MS * 4
  )
  assert.ok(projectIds.includes(cloudProjectId), 'The existing cloud project identity was lost')
  const localProjectId = projectIds.find(projectId => projectId !== cloudProjectId)
  assert.ok(snapshot.testIds.includes(`project-remote-folder-icon-${cloudProjectId}`))
  assert.ok(snapshot.testIds.includes(`project-folder-icon-${localProjectId}`))
  const order = JSON.parse(
    await control.command('getTestIdOrder', '[data-testid="runtime-project-sortable-list"]')
  )
  const expected = [
    `project-device-heading-${local.device_id}`,
    `project-row-${localProjectId}`,
    `project-device-heading-${cloud.device_id}`,
    `project-row-${cloudProjectId}`,
  ]
  assert.deepEqual(
    order.filter(id => expected.includes(id)),
    expected,
    'Same-path projects must remain under separate device headings with this device first'
  )
  return localProjectId
}

export async function verifySamePathCloudProjectTask(
  control,
  cloud,
  workspacePath,
  cloudId,
  localId
) {
  const toggleGrouping = async () => {
    await control.command('clickWhenEnabled', '[data-testid="projects-section-menu"]')
    await control.command('clickWhenEnabled', '[data-testid="projects-section-group-by-device"]')
  }
  await toggleGrouping()
  const flatList = '[data-testid="project-list-all"]'
  await control.command('waitFor', `${flatList} [data-testid="project-row-${localId}"]`)
  await control.command('waitFor', `${flatList} [data-testid="project-row-${cloudId}"]`)
  await toggleGrouping()
  await control.command(
    'waitFor',
    `[data-testid="project-list-${CLOUD_DEVICE_ID}"] [data-testid="project-row-${cloudId}"]`
  )
  control.setScenario('fresh_chat')
  const cloudRow = `[data-testid="project-row-${cloudId}"]`
  await control.command('hover', cloudRow)
  await control.command(
    'clickWhenEnabled',
    `${cloudRow} [data-testid="project-new-conversation-button"]`
  )
  await selectE2EModel(control)
  await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: FRESH_CHAT_PROMPT })
  await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
    {
      text: FRESH_CHAT_COMPLETION_TEXT,
      timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
    }
  )
  const { taskId } = await readCloudProjectTask(control, cloud, workspacePath)
  const taskRow = `[data-testid="runtime-local-task-row-${taskId}"]`
  for (const projectId of [cloudId, localId]) {
    const button = `[data-testid="project-row-${projectId}"] [data-testid="project-item-button"]`
    if ((await control.command('getAttribute', button, { value: 'aria-expanded' })) !== 'true')
      await control.command('click', button)
  }
  const cloudPanel = `[data-testid="project-local-tasks-panel-${cloudId}"]`
  const localPanel = `[data-testid="project-local-tasks-panel-${localId}"]`
  await control.command('waitFor', `${cloudPanel} ${taskRow}`, {
    visible: true,
    timeoutMs: WORKBENCH_READY_TIMEOUT_MS,
  })
  assert.equal(Number(await control.command('getElementCount', `${localPanel} ${taskRow}`)), 0)
}
