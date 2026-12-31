import { withSidebarTools } from './sidebar-tools.mjs'
import { assertTaskViewSplit, assertWorkbenchLauncher } from './workbench-navigation.mjs'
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
  await assertSidebarGrid(control, local.device_id, localProjectId)
  return localProjectId
}

async function assertSidebarGrid(control, deviceId, projectId) {
  const root = '[data-testid="desktop-sidebar"]:not([inert], [inert] *, [aria-hidden="true"] *)'
  const project = `[data-testid="project-row-${projectId}"]`
  const rail = '[data-testid="workspace-rail-header"]'
  const controls = [
    rail,
    rail + ' [data-testid="collapse-sidebar-button"]',
    '[data-testid="workspace-tab-strip-container"] [data-testid="workspace-tab-add"]',
    '[data-testid="titlebar-notifications"] [data-testid="wework-notifications-button"]',
  ]
  const navigation = '[data-testid="desktop-view-navigation"]'
  const tools = navigation + ' [data-testid="desktop-sidebar-header-actions"]'
  const brandSelector = navigation + ' [data-testid="workspace-rail-brand"]'
  const taskView = '[data-testid="runtime-task-view-control"]'
  const split = `${navigation} ${taskView}`
  const menu = split + ' [data-testid="runtime-task-view-menu-button"]'
  const children = [
    brandSelector,
    navigation + ' [data-testid="workbench-launcher"]',
    tools + ' [data-testid="runtime-search-button"]',
    tools + ' [data-testid="sidebar-more-tools"]',
    navigation + ' [data-testid="desktop-views"]',
    navigation + ' [data-testid="new-chat-button"]',
    split + ' [data-testid="runtime-priority-filter-button"]',
    menu,
    menu + ' svg',
    '[data-testid="projects-section-toggle"]',
    '[data-testid="projects-create-button"]',
    `[data-testid="project-device-heading-${deviceId}"]`,
    project,
    `${project} [data-testid="project-folder-anchor"]`,
    `${project} [data-testid="project-title-${projectId}"]`,
  ]
  const selectors = [...controls, root, ...children.map(selector => `${root} ${selector}`)]
  const metrics = JSON.parse(await control.command('getElementMetrics', selectors.join(', ')))
  assert.equal(
    metrics.length,
    selectors.length,
    'Expected one active sidebar with a grouped project'
  )
  const [
    header,
    toggle,
    addTab,
    sidebar,
    brand,
    launcher,
    search,
    more,
    views,
    nav,
    primary,
    trigger,
    chevron,
    heading,
    add,
    device,
    row,
    icon,
    title,
    bell,
  ] = metrics
  const center = item => item.left + item.width / 2
  for (const button of [toggle, addTab, search, more]) {
    assert.equal(button.width, 28, 'Toolbar controls must be 28px wide')
    assert.equal(button.height, 28, 'Toolbar controls must be 28px tall')
    assert.ok(button.hitTestVisible, 'Toolbar controls must be unobstructed')
  }
  assert.equal(header.right, sidebar.right, 'Align the rail with the sidebar')
  assert.equal(
    toggle.top + toggle.height / 2,
    header.top + header.height / 2,
    'Center the toggle in the titlebar'
  )
  assert.equal(addTab.top, toggle.top, 'Align New tab with the sidebar toggle')
  assert.ok(
    header.right <= addTab.left &&
      addTab.right <= addTab.viewportWidth &&
      addTab.bottom <= bell.top,
    'Keep New tab in the content header above the status bar'
  )
  assert.ok(
    sidebar.bottom <= bell.top && bell.hitTestVisible,
    'Keep notifications clear of the sidebar'
  )
  assertWorkbenchLauncher(launcher, brand, search)
  assert.equal(
    Number(
      await control.command(
        'getElementCount',
        '[data-testid="titlebar-notifications"] :is([data-testid="workbench-launcher"], [data-testid="workspace-tab-add"])'
      )
    ),
    0,
    'The notification area must not contain a second launcher'
  )
  assert.equal(
    await control.command('getText', `${root} ${brandSelector}`, { visible: true }),
    'WeWork',
    'Display the product name above the view tabs'
  )
  assert.ok(
    sidebar.left <= brand.left && brand.right <= search.left && brand.width > 0,
    'Keep the title inside the sidebar and clear of search'
  )
  assert.equal(
    brand.top + brand.height / 2,
    search.top + search.height / 2,
    'Align title and search'
  )
  assert.equal(more.top, search.top, 'Align More tools with search')
  assert.equal(more.left - search.right, 4, 'Keep More tools immediately after search')
  assert.equal(sidebar.right - more.right, 10, 'Keep the sidebar toolbar inset')
  assert.ok(
    header.bottom <= Math.min(brand.top, search.top) &&
      Math.max(brand.bottom, search.bottom) <= views.top &&
      views.bottom <= nav.top,
    'Place the title and tools below the titlebar, then the view tabs and new task'
  )
  assert.ok(nav.hitTestVisible, 'New task must be unobstructed')
  assert.ok(
    nav.left <= brand.left && trigger.right === more.right && trigger.right <= sidebar.right,
    'New task and the task view controls must occupy the full action row'
  )
  assertTaskViewSplit(nav, primary, trigger)
  assert.equal(chevron.width, 12)
  assert.equal(center(trigger) - center(chevron), 2, 'Inset the chevron toward the shared edge')
  assert.equal(sidebar.right - center(add), 20, 'Keep the section action on its trailing axis')
  assert.equal(nav.height, 32, 'Primary navigation must occupy one sidebar row')
  assert.equal(heading.height, 24, 'Section headings must be 24px high')
  assert.equal(device.height, 32, 'Device headings must occupy one sidebar row')
  assert.equal(row.height, 32, 'Projects must occupy one sidebar row')
  assert.equal(device.top - heading.bottom, 8, 'Leave 8px below the project section heading')
  assert.equal(row.top, device.bottom, 'Do not add a gap between a device and its first project')
  assert.equal(icon.left - sidebar.left, 12, 'Project icons must start at the sidebar inset')
  assert.equal(title.left - icon.right, 8, 'Leave 8px between the project icon and its title')
  await withSidebarTools(
    control,
    async () => {
      const schedules = '[data-testid="sidebar-more-automation-button"]'
      await control.command('waitFor', '[data-testid="sidebar-cloud-connection-button"]', {
        visible: true,
      })
      assert.equal(
        await control.command(
          'getElementCount',
          '[data-testid="workspace-tab-open-page"], [data-testid="sidebar-task-mark-all-read"]'
        ),
        '0',
        'More tools must not offer page or read actions'
      )
      assert.equal(
        Number(await control.command('getElementCount', schedules)),
        0,
        'Scheduled must not appear in the task menu'
      )
      const outsideNavigation = `${taskView}:not(${navigation} *)`
      assert.equal(
        Number(await control.command('getElementCount', outsideNavigation, { visible: true })),
        0,
        'More tools must not duplicate the task view controls'
      )
    },
    true
  )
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
