import { assertSidebarNavigation } from '../modules/workbench-navigation.mjs'
import { verifySplitFrame } from '../modules/layout-metrics.mjs'
import { showAllCollaborationIssues } from '../modules/collaboration-board-flows.mjs'
import {
  clickControlWithMouse,
  verifyCollaborationBoardIssueModal,
} from '../modules/collaboration-board-issue.mjs'
import {
  inCollaborationSidebar,
  openCollaborationCatalog,
  revealCollaborationCatalogLink,
} from '../modules/collaboration-sidebar-navigation.mjs'
import { verifyCommentAssignmentTargets } from '../modules/comment-assignment-targets.mjs'
import { verifyIssueDescriptionMultiLinkEditing } from '../modules/issue-description-links.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  handlePersonalHomeModel,
  openCollaborationIssueCreation,
} from '../modules/collaboration-personal-home.mjs'
import { verifyCollaborationDeviceCleanup } from '../modules/collaboration-device-cleanup.mjs'
import { withLegacyBoardGrouping } from '../modules/base-board-status-grouping.mjs'

import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { createBoardReplyModelRegression } from '../modules/board-reply-model.mjs'
import { createProjectOnlyNavigationRegression } from '../modules/project-only-navigation.mjs'
import { createProjectSpacePickerRegression } from '../modules/project-space-picker.mjs'
import { getSingleElementMetrics } from '../modules/conversation-layout.mjs'
import { verifyIssueConversationDrawers } from '../modules/issue-conversation-drawers.mjs'
import { openIssueLinkedTasks } from '../modules/issue-linked-tasks.mjs'
import { verifyCollaborationIssueHome } from '../modules/collaboration-issue-home.mjs'
import {
  loadProjectWorkbenches,
  verifyDeviceFeedWorkbench,
  verifyProjectWorkbench,
} from '../modules/project-workbench.mjs'
import { verifyCollaborationMemberSettings } from '../modules/collaboration-member-settings.mjs'
import { verifyCollaborationSettingsUx } from '../modules/collaboration-settings-ux.mjs'
import {
  handleProjectCreateGroupModel,
  verifyPrivateProjectCreation,
  verifyProjectCreateDialogUi,
} from '../modules/project-create-dialog-regression.mjs'
import { withProjectRenderer } from '../modules/project-create-test-utils.mjs'
import {
  selectProjectBoardGrouping,
  verifyPersonalBoardGrouping,
} from '../modules/collaboration-board-personal-view.mjs'
import {
  assertFullscreenIssueComposerColumn,
  assertFullscreenIssueComposerColumnAtWindowSize,
} from '../modules/issue-composer-layout.mjs'
import {
  verifyIssueDetailPropertyUi,
  verifyIssueCreator,
  verifyNewDiscussionComposerUi,
  verifyReplyComposerUi,
} from '../modules/collaboration-issue-detail-ui.mjs'
import {
  verifyIssueActivityTimeline,
  verifyCommentExecutionStatus,
} from '../modules/issue-activity-timeline.mjs'
import { verifyCollaborationLocalProjectImport } from '../modules/collaboration-local-project-import.mjs'
import { verifyMultiTagBoardDrag } from '../modules/collaboration-board-tag-drag.mjs'
import { until } from '../modules/plugin-regression-fixture.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  DEFAULT_STEP_TIMEOUT_MS,
  REMOTE_DOCKER_DEVICE_ID,
  selectE2EModel,
} from '../modules/shared.mjs'
import {
  workspaceTabIds,
  openDirectProjectCreation,
  reloadMainWindow,
  configureFirstProjectExecutionEnvironment,
  selectCollaborationDomain,
  selectCollaborationProjectView,
} from '../modules/workspace-flows.mjs'
const ACTIVE_WORKBENCH_SELECTOR = '[data-workspace-tab-content][aria-hidden="false"]'
const WORKSPACE_NAME = '协作共享核心空间'
const PROJECT_NAME = '协作共享核心验收'
const ISSUE_TITLE = '验证共享协作主流程'
const ISSUE_DESCRIPTION = '验证共享界面、评论、分配与 Wework 本地 Task 创建桥。'
const COMMENT_BODY = 'Wework 真实桌面 E2E 评论'
const HUMAN_ASSIGNMENT_COMMENT = '请处理需求确认'
const HUMAN_WORKFLOW_STEP = '需求确认'
const AGENT_ASSIGNMENT_COMMENT = '请处理实现步骤'
const AGENT_WORKFLOW_STEP = '实现'
const AGENT_NAME = '协作核心 Codex'
const TERMINAL_STATUS_ISSUE_TITLE = '验证终态任务不再显示执行中'
const FIXED_TASK_TAB_CONTENT = '[data-testid="workspace-tab-content-fixed-task"]'
const FIXED_TASK_TAB_SELECT = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-tab-select-fixed-task"]`
const BOARD_SIDEBAR_ICON = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="collaboration-platform-sidebar"] svg`

async function readIssueCreateOwnership(send) {
  const inspect = async command => {
    const { result, exceptionDetails } = await command('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
          const flag = 'data-collaboration-issue-create-open'
          const ownerSelector = '[data-collaboration-workbench]'
          const board = document.querySelector('[data-workspace-tab-content="fixed-board"]')
          const owner = board?.querySelector(ownerSelector)
          const dialog = board?.querySelector('[data-collaboration-issue-create-dialog]')
          const activeOwners = [...document.querySelectorAll('[data-workspace-tab-content][aria-hidden="false"] ' + ownerSelector)]
          return {
            boardFound: Boolean(board), ownerFound: Boolean(owner),
            dialogMounted: Boolean(dialog), ownerOpen: owner?.hasAttribute(flag) ?? false,
            dialogOwnsWorkbench: dialog ? dialog.closest(ownerSelector) === owner : null,
            boardAriaHidden: board?.getAttribute('aria-hidden'), boardInert: board?.hasAttribute('inert'),
            activeOwners: activeOwners.length,
            activeOpenOwners: activeOwners.filter(element => element.hasAttribute(flag)).length,
            bodyOpen: document.body.hasAttribute(flag)
          }
        })()`,
    })
    assert.equal(exceptionDetails, undefined, 'Issue creation ownership snapshot failed')
    assert.ok(result?.value?.boardFound, 'Issue creation ownership snapshot lost the Board tab')
    assert.ok(result.value.ownerFound, 'Issue creation ownership snapshot lost its workbench')
    assert.equal(result.value.bodyOpen, false, 'Issue creation flag escaped to the document body')
    return result.value
  }
  if (send) return inspect(send)
  return withProjectRenderer((client, target) => {
    return inspect((method, params) => client({ action: 'command', target, method, params }))
  })
}

async function assertIssueCreateClosed(label) {
  const ownership = await readIssueCreateOwnership()
  assert.equal(ownership.dialogMounted, false, `${label}: Issue dialog remains mounted`)
  assert.equal(
    ownership.ownerOpen,
    false,
    `${label}: owner flag remains; ${JSON.stringify(ownership)}`
  )
  assert.equal(ownership.activeOpenOwners, 0, `${label}: active workbench retained an Issue flag`)
}

async function verifySharedDesktopLayout(control) {
  const boardTab = scoped('[data-testid="workspace-tab-select-fixed-board"]')
  const boardSidebar = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="collaboration-sidebar-frame"]`
  const taskSidebar = `${FIXED_TASK_TAB_CONTENT} [data-testid="desktop-sidebar"]`
  const frame = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="desktop-workbench-frame"]`
  const style = (selector, value) => control.command('getComputedStyleValue', selector, { value })
  const metrics = async selector =>
    JSON.parse(await control.command('getElementMetrics', selector))[0]
  const waitForWidth = (selector, width) =>
    until(
      () => metrics(selector),
      value => Math.abs(value?.width - width) <= 1,
      `Expected ${selector} to have width ${width}px`,
      3000
    )
  const resize = async (sidebar, handle, width) => {
    const bounds = await metrics(handle)
    const x = Math.floor(bounds.left + bounds.width / 2)
    const y = Math.floor(bounds.top + bounds.height / 2)
    // A synthetic pointerdown does not hold the real mouse button. Chromium can
    // deliver an idle mouse move between synthetic events and end the drag.
    await withProjectRenderer(async (client, target) => {
      const send = params =>
        client({ action: 'command', target, method: 'Input.dispatchMouseEvent', params })
      await send({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
      try {
        await send({ type: 'mouseMoved', x: width, y, button: 'none', buttons: 1 })
      } finally {
        await send({ type: 'mouseReleased', x: width, y, button: 'left', clickCount: 1 })
      }
    })
    await waitForWidth(sidebar, width)
  }
  const boardHandle = `${boardSidebar} [data-testid="collaboration-sidebar-resize-handle"]`
  const taskHandle = `${taskSidebar} [data-testid="sidebar-resize-handle"]`
  const header = '[data-testid="chrome-titlebar"]'
  const boardCollapse = `${header} [data-testid="collapse-sidebar-button"]`
  const navigation = `${boardSidebar} [data-testid="desktop-view-navigation"]`
  const rowIds = [
    'workspace-rail-brand',
    'workbench-launcher',
    'collaboration-issue-search-open',
    'sidebar-more-tools',
    'desktop-views',
    'collaboration-primary-create-issue',
  ]
  const rowSelectors = rowIds.map(id => `${navigation} [data-testid="${id}"]`)
  rowSelectors.push(`${rowSelectors.at(-1)} > span`)
  const [, , boardSearch] = rowSelectors
  const verifyBoardAlignment = async () => {
    await control.command('waitFor', boardCollapse, { visible: true, timeoutMs: 3000 })
    await control.command('waitFor', boardSearch, { visible: true, timeoutMs: 3000 })
    const sidebarBounds = await metrics(boardSidebar)
    const mainBounds = await metrics(frame)
    const collapseBounds = await metrics(boardCollapse)
    const controls = JSON.parse(
      await control.command('getElementMetrics', rowSelectors.join(', '), {
        value: 'includeText',
      })
    )
    assert.deepEqual(
      controls.slice(0, -1).map(item => item.testId),
      rowIds,
      'Expected one ordered Collaboration sidebar header, view strip and create action'
    )
    const [brand, launcher, search, more, views, create, label] = controls
    assertSidebarNavigation(brand, launcher, search, more, views, create, label)
    const homeBounds = await metrics(`${boardSidebar} [data-testid="collaboration-primary-home"]`)
    assert.equal(create.left, homeBounds.left, 'Align New issue with My work')
    assert.equal(homeBounds.top, create.bottom, 'Place My work directly below New issue')
    assert.equal(homeBounds.height, 32, 'Keep My work on a single sidebar row')
    assert.equal(
      await style(`${ACTIVE_WORKBENCH_SELECTOR} .collaboration-platform-app`, 'display'),
      'flex'
    )
    assert.ok(
      Math.abs(mainBounds.left - sidebarBounds.right) <= 1,
      'The main frame must start at the sidebar edge'
    )
    assert.ok(
      collapseBounds.left >= sidebarBounds.left && collapseBounds.right < sidebarBounds.right,
      'The collapse button must be inside the sidebar header'
    )
    assert.ok(
      collapseBounds.right <= search.left &&
        collapseBounds.bottom <= Math.min(brand.top, search.top),
      'Keep the sidebar title and search below the window controls'
    )
    assert.equal(sidebarBounds.right - more.right, 10, 'Keep the sidebar toolbar inset')
    assert.ok(
      create.left >= sidebarBounds.left && more.right < sidebarBounds.right,
      'The action row must fit inside the Collaboration sidebar'
    )
    assert.ok(
      homeBounds.right < sidebarBounds.right,
      'The navigation row must retain its right inset'
    )
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          `${boardCollapse}, :is(${header}, ${ACTIVE_WORKBENCH_SELECTOR}) [data-testid="collaboration-issue-search-open"]`
        )
      ),
      2,
      'Collaboration must expose exactly one collapse button and one issue search button'
    )
  }
  const initial = await metrics(boardSidebar)
  const initialWidth = Math.round(initial.width)
  await verifyBoardAlignment()
  const boardWidth = initialWidth === 340 ? 360 : 340
  await resize(boardSidebar, boardHandle, boardWidth)
  assert.equal(await control.command('getAttribute', boardHandle, { value: 'role' }), 'separator')
  await control.command('nativePress', boardHandle, { key: 'ArrowRight' })
  await waitForWidth(boardSidebar, boardWidth + 16)
  await control.command('nativePress', boardHandle, { key: 'ArrowLeft' })
  await waitForWidth(boardSidebar, boardWidth)
  await verifyBoardAlignment()
  await verifySplitFrame(control, frame)
  assert.equal(
    await style(
      `${boardSidebar} [data-testid="collaboration-platform-sidebar"]`,
      'border-right-width'
    ),
    '0px'
  )
  const boardShadow = await style(frame, 'box-shadow')

  await control.command('click', FIXED_TASK_TAB_SELECT)
  await control.command('waitFor', taskSidebar, { visible: true, timeoutMs: 3000 })
  await waitForWidth(taskSidebar, boardWidth)
  await control.command('waitFor', frame, { visible: true, timeoutMs: 3000 })
  await verifySplitFrame(control, frame)
  assert.equal(await style(frame, 'box-shadow'), boardShadow)
  const maximum = Number(
    await control.command('getAttribute', taskHandle, { value: 'aria-valuemax' })
  )
  await control.command('nativePress', taskHandle, { key: 'Home' })
  await waitForWidth(taskSidebar, 240)
  await control.command('nativePress', taskHandle, { key: 'End' })
  await waitForWidth(taskSidebar, maximum)
  await resize(taskSidebar, taskHandle, 420)
  await control.command('nativePress', taskHandle, { key: 'ArrowLeft' })
  await waitForWidth(taskSidebar, 404)
  await control.command('nativePress', taskHandle, { key: 'ArrowRight' })
  await waitForWidth(taskSidebar, 420)

  await control.command('click', boardTab)
  await control.command('waitFor', boardSidebar, { visible: true, timeoutMs: 3000 })
  await waitForWidth(boardSidebar, 420)
  await verifyBoardAlignment()
  const expand = `${header} [data-testid="expand-sidebar-button"]`
  await control.command('clickWhenEnabled', boardCollapse, { timeoutMs: 3000 })
  await waitForWidth(boardSidebar, 0)
  assert.equal(
    Number(await control.command('getElementCount', expand)),
    1,
    'The expand sidebar control must sit inside the unified header row'
  )
  await control.command('clickWhenEnabled', expand, { timeoutMs: 3000 })
  await waitForWidth(boardSidebar, 420)
  await resize(boardSidebar, boardHandle, 0)
  await control.command('clickWhenEnabled', expand, { timeoutMs: 3000 })
  await waitForWidth(boardSidebar, 420)
  const toggleKey = process.platform === 'win32' ? 'Control+B' : 'Meta+B'
  await control.command('nativePress', boardHandle, { key: toggleKey })
  await waitForWidth(boardSidebar, 0)
  await control.command('nativePress', expand, { key: toggleKey })
  await waitForWidth(boardSidebar, 420)

  const main = `${ACTIVE_WORKBENCH_SELECTOR} .collaboration-platform-main`
  const mobileToggle = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="collaboration-navigation-toggle"]`
  const previousSize = JSON.parse(
    await control.command('setMainWindowSize', 'body', {
      value: JSON.stringify({ width: 800, height: Math.round(initial.viewportHeight) }),
    })
  )
  try {
    await waitForWidth(boardSidebar, 272)
    await control.command('nativePress', boardHandle, { key: 'ArrowRight' })
    assert.equal(
      await control.command('getLocalStorageItem', 'body', {
        value: 'wework.desktop.sidebar.width',
      }),
      '420'
    )
    await verifyBoardAlignment()
    assert.ok((await metrics(frame)).width >= 527, 'The narrow workbench must retain content space')
    await control.command('setMainWindowSize', 'body', {
      value: JSON.stringify({ width: 700, height: previousSize.height }),
    })
    await control.command('waitFor', mobileToggle, { visible: true, timeoutMs: 3000 })
    await control.command('waitFor', boardHandle, { visible: false, timeoutMs: 3000 })
    await control.command('click', mobileToggle)
    await control.command('waitFor', main, { visible: false, timeoutMs: 3000 })
    await control.command('click', mobileToggle)
    await control.command('waitFor', main, { visible: true, timeoutMs: 3000 })
  } finally {
    await control.command('setMainWindowSize', 'body', {
      value: JSON.stringify(previousSize),
    })
  }
  await control.command('waitFor', boardHandle, { visible: true, timeoutMs: 3000 })
  await waitForWidth(boardSidebar, 420)
  await reloadMainWindow(control, 'The sidebar width must survive reopening the workbench')
  await control.command('clickWhenEnabled', boardTab)
  await control.command('waitFor', boardHandle, { visible: true })
  await selectCollaborationDomain(control, ACTIVE_WORKBENCH_SELECTOR, 'cloud')
  await waitForWidth(boardSidebar, 420)
  await resize(boardSidebar, boardHandle, initialWidth)
}

// The project modal covers the entire sidebar, including the view switcher.
// Use a second workspace so both tab controls stay outside the modal.
const mainWorkspace = '[data-testid="workspace-tab-select-main-workspace"]'

async function prepareDraftSwitch(control, timeoutMs) {
  const options = { visible: true, timeoutMs }
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-add"]', options)
  await control.command('clickWhenEnabled', '[data-testid="workspace-tab-add-task"]', options)
  const selected = '[data-testid^="workspace-tab-select-task-"][aria-selected="true"]'
  await control.command('waitFor', selected, options)
  const id = await control.command('getAttribute', selected, { value: 'data-tab-id' })
  assert.match(id, /^task-/)
  await control.command('clickWhenEnabled', mainWorkspace, options)
  await control.command('waitFor', mainWorkspace + '[aria-selected="true"]', options)
  return id
}

async function verifyIssueDraftTabSwitch(control, panel, timeoutMs, taskId) {
  const taskTab = `[data-testid="workspace-tab-select-${taskId}"]`
  const taskSidebar = `[data-workspace-tab-content="${taskId}"] [data-testid="desktop-sidebar"]`
  const filter = selector => control.command('getComputedStyleValue', selector, { value: 'filter' })
  assert.equal(await filter(BOARD_SIDEBAR_ICON), 'blur(2px)')
  const opened = await readIssueCreateOwnership()
  assert.equal(
    opened.dialogOwnsWorkbench,
    true,
    `Issue dialog lost its owner: ${JSON.stringify(opened)}`
  )
  assert.equal(
    opened.ownerOpen,
    true,
    `Issue dialog owner flag is absent: ${JSON.stringify(opened)}`
  )
  assert.equal(
    opened.activeOpenOwners,
    1,
    'Open Issue creation must mark only its active workbench'
  )

  await withProjectRenderer(async (client, target) => {
    const send = (method, params) => client({ action: 'command', target, method, params })
    await send('Page.bringToFront')
    await clickControlWithMouse(control, send, taskTab)
    await control.command('waitFor', `${taskTab}[aria-selected="true"]`, {
      timeoutMs,
    })
    await control.command('waitFor', taskSidebar, { visible: true, timeoutMs })
    const hidden = await readIssueCreateOwnership(send)
    assert.equal(
      hidden.boardAriaHidden,
      'true',
      `Inactive Board must be hidden: ${JSON.stringify(hidden)}`
    )
    assert.equal(hidden.boardInert, true, `Inactive Board must be inert: ${JSON.stringify(hidden)}`)
    assert.equal(
      hidden.activeOpenOwners,
      0,
      `Issue flag leaked into Tasks: ${JSON.stringify(hidden)}`
    )
    assert.equal(
      hidden.ownerOpen,
      hidden.dialogMounted,
      `Inactive Issue owner flag must follow its actual mounted dialog: ${JSON.stringify(hidden)}`
    )
    assert.equal(
      await filter(`${taskSidebar} svg`),
      'none',
      'Issue dialog blurred the Tasks sidebar'
    )
    const newTask = await getSingleElementMetrics(
      control,
      `${taskSidebar} [data-testid="new-chat-button"]`,
      'Tasks sidebar new task button'
    )
    assert.equal(newTask.hitTestVisible, true, 'Inactive Issue dialog blocked the Tasks sidebar')

    await clickControlWithMouse(control, send, mainWorkspace)
  })
  await control.command('waitFor', panel, { visible: true, timeoutMs })
  assert.equal(await filter(BOARD_SIDEBAR_ICON), 'blur(2px)')
  const restored = await readIssueCreateOwnership()
  assert.equal(restored.dialogOwnsWorkbench, true, 'Restored Issue dialog lost its original owner')
  assert.equal(
    restored.ownerOpen,
    true,
    `Restored Issue owner flag is absent: ${JSON.stringify(restored)}`
  )
  assert.equal(
    restored.activeOpenOwners,
    1,
    'Restoring the draft must mark only its active workbench'
  )
  assert.equal(
    await control.command('getValue', `${panel} [data-testid="cloud-todo-title"]`),
    ISSUE_TITLE,
    'Issue title was lost after switching tabs'
  )
  assert.equal(
    await control.command('getValue', `${panel} [data-testid="cloud-todo-detail-description"]`),
    ISSUE_DESCRIPTION,
    'Issue description was lost after switching tabs'
  )
  const createGroup = await getSingleElementMetrics(
    control,
    inCollaborationSidebar(
      '[data-testid="collaboration-workspace-create"]',
      ACTIVE_WORKBENCH_SELECTOR
    ),
    'Board sidebar create group button'
  )
  assert.ok(
    createGroup.visibleIntersection,
    'Board sidebar create group button is outside the viewport'
  )
  assert.equal(createGroup.hitTestVisible, false, 'Issue dialog stopped blocking the Board sidebar')
  const close = `[data-testid="workspace-tab-close-${taskId}"]`
  await control.command('click', close)
  await control.command('waitFor', taskTab, { visible: false, timeoutMs })
}

async function verifyCurrentTableAssignment(control, scoped, issueId, assigneeName, timeoutMs) {
  await control.command('click', scoped('[data-testid="cloud-todo-detail-close"]'))
  await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'), {
    visible: false,
    timeoutMs,
  })
  await selectCollaborationProjectView(control, scoped('').trim(), 'table', timeoutMs)
  await control.command(
    'waitFor',
    scoped(`[data-testid="collaboration-issue-table-row-${issueId}"]`),
    { text: assigneeName, timeoutMs }
  )
  await selectCollaborationProjectView(control, scoped('').trim(), 'board', timeoutMs)
  await control.command('clickWhenEnabled', scoped(`[data-testid="cloud-todo-card-${issueId}"]`), {
    timeoutMs,
  })
  await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'), {
    timeoutMs,
  })
}

async function requestJson(baseUrl, token, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  })
  const text = await response.text()
  const body = text ? JSON.parse(text) : null
  assert.equal(
    response.ok,
    true,
    `${options.method ?? 'GET'} ${pathname} failed with HTTP ${response.status}: ${text}`
  )
  return body
}

function scoped(selector) {
  return `${ACTIVE_WORKBENCH_SELECTOR} ${selector}`
}

async function snapshot(control) {
  return JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
}

async function waitForApiValue(load, predicate, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let latest = null
  while (Date.now() < deadline) {
    latest = await load()
    if (predicate(latest)) return latest
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(`${message}: ${JSON.stringify(latest)}`)
}

function terminalExecution(execution) {
  return ['completed', 'failed', 'cancelled'].includes(execution.status)
}

async function waitForFixedTaskTabSnapshot(control, predicate, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let latest = null
  while (Date.now() < deadline) {
    latest = JSON.parse(await control.command('snapshot', FIXED_TASK_TAB_CONTENT))
    if (predicate(latest)) return latest
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(`${message}: ${JSON.stringify(latest?.testIds ?? null)}`)
}

/**
 * A runtime task created from the Collaboration tab must be loaded by the
 * already-open Tasks tab. Retained tabs cache runtime work, so activating one
 * again has to revalidate that cache instead of showing the list from mount.
 */
async function verifyTaskTabLoadedCollaborationTask(control, taskId, taskTabIdsBefore, timeoutMs) {
  const rowTestId = `runtime-local-task-row-${taskId}`
  await control.command('click', FIXED_TASK_TAB_SELECT)
  await control.command('waitFor', `${FIXED_TASK_TAB_SELECT}[aria-selected="true"]`, {
    timeoutMs,
  })
  await waitForFixedTaskTabSnapshot(
    control,
    snapshot => snapshot.testIds.includes(rowTestId),
    `The already-open Tasks tab did not load the runtime task created in Collaboration (${taskId})`,
    timeoutMs
  )
  const tabSnapshot = JSON.parse(await control.command('snapshot', 'body'))
  assert.deepEqual(
    workspaceTabIds(tabSnapshot, 'task'),
    taskTabIdsBefore,
    'The Tasks tab list only refreshed because the test opened another Tasks tab'
  )

  if (
    Number(
      await control.command('getElementCount', `[data-testid="${rowTestId}"]`, {
        visible: true,
      })
    ) === 0
  ) {
    const taskProjectIds = JSON.parse(await control.command('snapshot', FIXED_TASK_TAB_CONTENT))
      .testIds.filter(testId => testId.startsWith('project-runtime-task-sortable-'))
      .map(testId => testId.slice('project-runtime-task-sortable-'.length))
    for (const projectId of taskProjectIds) {
      await control.command(
        'click',
        `[data-testid="project-row-${projectId}"] [data-testid="project-item-button"]`
      )
      const visibleRows = Number(
        await control.command('getElementCount', `[data-testid="${rowTestId}"]`, {
          visible: true,
        })
      )
      if (visibleRows > 0) break
    }
  }
  await control.command('waitFor', `[data-testid="${rowTestId}"]`, {
    visible: true,
    timeoutMs,
  })
}

async function verifyTaskTabRetention(control, resultDir) {
  const composer = `${FIXED_TASK_TAB_CONTENT} ${ACTIVE_COMPOSER_SELECTOR}`
  const board = scoped('[data-testid="workspace-tab-select-fixed-board"]')
  const draft = 'Keep this unsent draft when switching tabs'
  const taskListReads = async () =>
    (await readFile(join(resultDir, 'electron-user-data', 'logs', 'runtime-launch.log'), 'utf8'))
      .split('\n')
      .filter(line => line.includes('"stage":"local-work-snapshot-received"')).length
  await control.command('waitFor', composer, { visible: true, timeoutMs: DEFAULT_STEP_TIMEOUT_MS })
  await control.command('fill', composer, { value: draft })
  try {
    await control.command('click', board)
    await control.command('waitFor', `${board}[aria-selected="true"]`, {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await control.command('waitFor', composer, {
      visible: false,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    const before = await taskListReads()
    assert.ok(before > 0, 'The task list diagnostics did not record initial reads')
    await control.command('click', FIXED_TASK_TAB_SELECT)
    await control.command('waitFor', composer, {
      visible: true,
      text: draft,
      stableMs: 1000,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    assert.equal(await control.command('getValue', composer), draft, 'Task draft was lost')
    assert.equal(await taskListReads(), before, 'Returning to Tasks loaded the task list again')
  } finally {
    await control.command('click', FIXED_TASK_TAB_SELECT)
    await control.command('fill', composer, { value: '' })
  }
}

export function createDesktopScenario({
  captureScreenshot,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
  executorHome,
  resultDir,
}) {
  const boardReplyModel = createBoardReplyModelRegression({
    executorHome,
    uiTimeoutMs,
    workbenchReadyTimeoutMs,
  })
  const projectOnlyNavigation = createProjectOnlyNavigationRegression({ uiTimeoutMs, executorHome })
  let backendUrl = ''
  let authToken = ''
  let owner = null
  let workspace = null
  let project = null
  let issue = null
  let agent = null
  let cloudEnvironment = null
  let fixtureArchived = false
  let linkedIssueTaskModel = null

  const request = (pathname, options) => requestJson(backendUrl, authToken, pathname, options)
  const projectSpacePicker = createProjectSpacePickerRegression({
    request,
    uiTimeoutMs,
    workbenchReadyTimeoutMs,
  })
  const capture = (control, name) => captureScreenshot(control, name, ACTIVE_WORKBENCH_SELECTOR)

  async function archiveFixture() {
    if (fixtureArchived) return
    try {
      if (project) {
        const executions = await request(
          `/api/v1/cloud-projects/${project.id}/executions?include_terminal=true`
        )
        for (const execution of executions.items.filter(
          candidate => !terminalExecution(candidate)
        )) {
          await request(`/api/v1/cloud-projects/${project.id}/executions/${execution.id}/stop`, {
            method: 'POST',
          })
        }
        await waitForApiValue(
          () => request(`/api/v1/cloud-projects/${project.id}/executions?include_terminal=true`),
          response => response.items.every(terminalExecution),
          'Project executions remained active during fixture cleanup',
          Math.max(uiTimeoutMs, 30_000)
        )
        const latestProject = await request(`/api/v1/cloud-projects/${project.id}`)
        if (latestProject.status !== 'archived') {
          await request(`/api/v1/cloud-projects/${project.id}?version=${latestProject.version}`, {
            method: 'DELETE',
          })
        }
      }
      if (workspace) {
        const latestWorkspace = await request(`/api/v1/workspaces/${workspace.id}`)
        if (latestWorkspace.status !== 'archived') {
          await request(`/api/v1/workspaces/${workspace.id}?version=${latestWorkspace.version}`, {
            method: 'DELETE',
          })
        }
      }
    } finally {
      fixtureArchived = true
    }
  }

  return {
    requiresCloudEnvironment: true,
    async handleHttp(request, response, url) {
      return (
        (await handleProjectCreateGroupModel(request, response, url)) ||
        (await handlePersonalHomeModel(request, response, url)) ||
        boardReplyModel.handleHttp(request, response, url)
      )
    },

    async prepareCloud(cloud) {
      backendUrl = cloud.backendUrl
      authToken = cloud.authToken
      owner = await request('/api/users/me')
      await request('/api/admin/setup-complete', { method: 'POST' })
      await projectOnlyNavigation.prepare(cloud, owner)
      await projectSpacePicker.prepare()
    },

    setCloudEnvironment(environment) {
      cloudEnvironment = environment
    },

    setRestartDesktopApp(restart) {
      projectOnlyNavigation.setRestartDesktopApp(restart)
    },

    verify: withLegacyBoardGrouping(async control => {
      assert.ok(owner?.id, 'The collaboration owner fixture is missing')
      assert.ok(cloudEnvironment, 'The real cloud environment was not attached to the scenario')
      const remoteDevice = await cloudEnvironment.waitForDeviceType(
        REMOTE_DOCKER_DEVICE_ID,
        'remote'
      )
      assert.ok(remoteDevice?.id, 'The real remote Docker Executor device is unavailable')

      try {
        await ensureExperimentalFeaturesEnabled(control)
        await control.command(
          'waitFor',
          scoped('[data-testid="workspace-tab-select-fixed-board"]'),
          {
            timeoutMs: workbenchReadyTimeoutMs,
          }
        )
        await control.command('click', scoped('[data-testid="workspace-tab-select-fixed-board"]'))
        await control.command('waitFor', scoped('[data-testid="wework-collaboration-platform"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await selectCollaborationDomain(control, ACTIVE_WORKBENCH_SELECTOR, 'cloud')
        assert.equal(
          await control.command(
            'getAttribute',
            scoped('[data-testid="workspace-tab-select-fixed-board"]'),
            { value: 'aria-selected' }
          ),
          'true',
          'Opening Collaboration did not activate the fixed Collaboration tab'
        )

        const platformSnapshot = await snapshot(control)
        const taskTabIdsBefore = workspaceTabIds(
          JSON.parse(await control.command('snapshot', 'body')),
          'task'
        )
        assert.ok(
          taskTabIdsBefore.includes('workspace-tab-fixed-task'),
          'The fixed Tasks tab was not open before the Collaboration task was created'
        )
        assert.ok(
          platformSnapshot.testIds.includes('wework-collaboration-platform') &&
            platformSnapshot.testIds.includes('collaboration-platform-root'),
          'The fixed Collaboration tab did not render the shared native Collaboration module'
        )
        await verifySharedDesktopLayout(control)
        await control.command('waitFor', scoped('[data-testid="collaboration-workspace-create"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await capture(control, 'collaboration-shared-core-01-all-workspaces.png')
        await projectOnlyNavigation.verify(control, scoped)
        await capture(control, 'collaboration-shared-core-project-only-navigation.png')

        await openCollaborationCatalog(control, 'devices')
        const deviceRow = scoped(`[data-testid="collaboration-devices-row-${remoteDevice.id}"]`)
        await control.command('waitFor', deviceRow, { visible: true, timeoutMs: uiTimeoutMs })
        const currentDeviceRows = scoped(
          '[data-testid^="collaboration-devices-row-"][data-source="local"]'
        )
        await control.command('waitFor', currentDeviceRows, {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(
          Number(await control.command('getElementCount', currentDeviceRows)),
          1,
          'Only the active local runtime may be labelled as the current device'
        )
        await control.command('click', scoped('[data-testid="collaboration-primary-home"]'))
        const devicesLink = await revealCollaborationCatalogLink(control, 'devices')
        await control.command('clickThenMacrotask', devicesLink, {
          target: scoped('[data-testid="collaboration-devices-scope-all"]'),
        })
        assert.equal(
          Number(await control.command('getElementCount', deviceRow)),
          1,
          'Reopening the device catalog discarded the loaded cloud runner'
        )
        assert.doesNotMatch(
          await control.command('getText', scoped('[data-testid="collaboration-devices-page"]')),
          /尚未添加设备|当前没有云端设备/,
          'A cached device catalog rendered a false empty state'
        )
        await verifyCollaborationDeviceCleanup({
          cloud: cloudEnvironment,
          control,
          scoped,
          timeoutMs: uiTimeoutMs,
          capture: name => capture(control, name),
        })
        await control.command('click', scoped('[data-testid="collaboration-primary-home"]'))

        const workspaceName = `${WORKSPACE_NAME}-${process.pid}`
        const invalidWorkspaceName = 'x'.repeat(101)
        await control.command('click', scoped('[data-testid="collaboration-workspace-create"]'))
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-workspace-name-input"]'),
          { timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'fill',
          scoped('[data-testid="collaboration-workspace-name-input"]'),
          {
            value: invalidWorkspaceName,
          }
        )
        await control.command(
          'fill',
          scoped('[data-testid="collaboration-workspace-description-input"]'),
          { value: 'Created through the real native Wework Collaboration UI.' }
        )
        await control.command(
          'nativePress',
          scoped('[data-testid="collaboration-workspace-create-confirm"]'),
          { key: 'Tab' }
        )
        assert.equal(
          await control.command('getActiveElementTestId', 'body'),
          'collaboration-workspace-name-input',
          'Tab escaped the workspace creation modal'
        )
        await control.command(
          'nativePress',
          scoped('[data-testid="collaboration-workspace-name-input"]'),
          { key: 'Shift+Tab' }
        )
        assert.equal(
          await control.command('getActiveElementTestId', 'body'),
          'collaboration-workspace-create-confirm',
          'Shift+Tab escaped the workspace creation modal'
        )
        await control.command(
          'click',
          scoped('[data-testid="collaboration-workspace-create-confirm"]')
        )
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-workspace-create-error"]'),
          { text: '分组信息未通过校验，请检查名称、描述和归属后再试。', timeoutMs: uiTimeoutMs }
        )
        assert.equal(
          await control.command(
            'getValue',
            scoped('[data-testid="collaboration-workspace-name-input"]')
          ),
          invalidWorkspaceName,
          'A failed creation discarded the workspace draft'
        )
        await control.command(
          'fill',
          scoped('[data-testid="collaboration-workspace-name-input"]'),
          { value: workspaceName }
        )
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-workspace-create-error"]'),
          { visible: false, timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'clickWhenEnabled',
          scoped('[data-testid="collaboration-workspace-create-confirm"]')
        )
        await control.command('waitFor', scoped('.collaboration-workspace-create-dialog'), {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
        workspace = await waitForApiValue(
          async () => {
            const response = await request('/api/v1/workspaces')
            return response.items?.find(candidate => candidate.name === workspaceName) ?? null
          },
          value => Boolean(value),
          'Creating a Workspace through the native Collaboration UI did not persist',
          uiTimeoutMs
        )
        assert.equal(workspace.name, workspaceName)
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-workspace-project-create"]'),
          { timeoutMs: uiTimeoutMs }
        )
        await capture(control, 'collaboration-shared-core-02-workspace-created.png')

        const projectName = `${PROJECT_NAME}-${process.pid}`
        await openDirectProjectCreation(control, ACTIVE_WORKBENCH_SELECTOR)
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-project-name-input"]'),
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('fill', scoped('[data-testid="collaboration-project-name-input"]'), {
          value: projectName,
        })
        await verifyProjectCreateDialogUi(control, scoped)
        await control.command(
          'click',
          scoped('[data-testid="collaboration-project-create-advanced"]')
        )
        await control.command(
          'fill',
          scoped('[data-testid="collaboration-project-description-input"]'),
          { value: 'Created through Workspace → Project in the native Wework module.' }
        )
        await control.command('click', scoped('[data-testid="cloud-project-visibility-public"]'))
        await control.command('click', scoped('[data-testid="cloud-project-public-access-viewer"]'))
        await control.command(
          'click',
          scoped('[data-testid="cloud-project-default-issue-security-related"]')
        )
        await control.command(
          'click',
          scoped('[data-testid="collaboration-project-create-confirm"]')
        )
        project = await waitForApiValue(
          async () => {
            const response = await request(`/api/v1/workspaces/${workspace.id}/projects`)
            return response.items?.find(candidate => candidate.name === projectName) ?? null
          },
          value => Boolean(value),
          'Creating a Project through the native Collaboration UI did not persist',
          uiTimeoutMs
        )
        assert.equal(project.name, projectName)
        assert.equal(project.visibility, 'public')
        assert.equal(project.public_access?.role, 'Viewer')
        assert.equal(project.default_issue_security, 'related')
        const persistedWorkspace = await request(`/api/v1/workspaces/${workspace.id}`)
        assert.equal(persistedWorkspace.project_count, 1)
        const persistedProjects = await request(`/api/v1/workspaces/${workspace.id}/projects`)
        assert.ok(persistedProjects.items.some(candidate => candidate.id === project.id))
        await control.command('waitFor', scoped('[data-testid="collaboration-root"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', scoped('[data-testid="collaboration-empty-project"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await capture(control, 'collaboration-shared-core-03-project-created.png')
        const fixtures = await loadProjectWorkbenches()
        await verifyProjectWorkbench(control, { scoped, request, project, fixtures, capture })
        await verifyDeviceFeedWorkbench(control, { scoped, request, project, fixtures })
        await verifyPrivateProjectCreation({ control, scoped, request, workspace, project })
        await verifyCollaborationMemberSettings(control, { scoped, owner, request, project })
        await verifyCollaborationSettingsUx(control, { scoped, request, project })

        // Creation authorizes the current runner; this recovery case needs an unassigned project.
        const initialEnvironments = await request(
          `/api/v1/cloud-projects/${project.id}/execution-environments`
        )
        for (const environment of initialEnvironments.items) {
          await request(
            `/api/v1/cloud-projects/${project.id}/execution-environments/${environment.device_id}`,
            { method: 'DELETE' }
          )
        }
        const unassignedEnvironments = await request(
          `/api/v1/cloud-projects/${project.id}/execution-environments`
        )
        assert.equal(unassignedEnvironments.items.length, 0)

        agent = await request(`/api/v1/cloud-projects/${project.id}/chat-agents`, {
          method: 'POST',
          body: JSON.stringify({
            name: AGENT_NAME,
            runtime: 'codex',
            systemPrompt: 'Complete the assigned project work.',
            capabilityDescription: 'Desktop E2E project implementation agent',
            visibility: 'creator_admin',
            executionEnvironment: 'local',
            executionMode: 'manual_approval',
            workspaceBinding: { type: 'standalone' },
            maxConcurrentExecutions: 1,
            workspacePolicy: 'project',
            plugins: [],
          }),
        })
        await openCollaborationIssueCreation(control, scoped)
        await control.command('waitFor', scoped('[data-testid="collaboration-issue-workspace"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'waitFor',
          scoped(
            '[data-testid="collaboration-issue-home"][data-execution-environment-readiness="unassigned"]'
          )
        )
        assert.equal(
          Number(
            await control.command(
              'getElementCount',
              scoped('[data-testid="issue-execution-environment-notice"]')
            )
          ),
          0,
          'A project without execution environments must not show an environment notice'
        )
        await control.command(
          'click',
          scoped(`[data-testid="collaboration-workspace-project-${project.id}"]`)
        )
        await configureFirstProjectExecutionEnvironment(
          control,
          ACTIVE_WORKBENCH_SELECTOR,
          uiTimeoutMs,
          remoteDevice.id
        )
        await openCollaborationIssueCreation(control, scoped)
        await control.command('waitFor', scoped('[data-testid="collaboration-issue-workspace"]'), {
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(
          Number(
            await control.command(
              'getElementCount',
              scoped('[data-testid="issue-execution-environment-notice"]')
            )
          ),
          0,
          'The execution environment warning remained after authorizing an online runner'
        )
        const terminalStatusIssue = await request(
          `/api/v1/cloud-projects/${project.id}/loop-items`,
          {
            method: 'POST',
            body: JSON.stringify({
              title: TERMINAL_STATUS_ISSUE_TITLE,
              status: 'in_progress',
              assignee_agent_id: agent.id,
            }),
          }
        )
        assert.equal(terminalStatusIssue.execution_state, 'waiting_approval')
        const rejectedTerminalStatusIssue = await request(
          `/api/v1/cloud-projects/${project.id}/loop-items/${terminalStatusIssue.id}/reject`,
          {
            method: 'POST',
            body: JSON.stringify({
              version: terminalStatusIssue.version,
              reason: 'Desktop E2E terminal status mapping fixture',
            }),
          }
        )
        assert.equal(rejectedTerminalStatusIssue.status, 'in_progress')
        assert.equal(rejectedTerminalStatusIssue.execution_state, 'cancelled')
        await control.command(
          'click',
          scoped(
            `[data-testid="collaboration-workspace-tree-${workspace.id}"] .collaboration-workspace-identity`
          )
        )
        await control.command('waitFor', scoped('[data-testid="collaboration-workspace-home"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-workspace-metric-running"]'),
          { text: '0', timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'waitFor',
          scoped('[data-testid="collaboration-workspace-metric-pending"]'),
          { text: '1', timeoutMs: uiTimeoutMs }
        )
        await control.command(
          'clickWhenEnabled',
          scoped(`[data-testid="collaboration-workspace-project-${project.id}"]`),
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('waitFor', scoped('[data-testid="cloud-project-header-title"]'), {
          text: project.name,
          timeoutMs: uiTimeoutMs,
        })
        await selectCollaborationProjectView(control, scoped('').trim(), 'board', uiTimeoutMs)
        const maintainerProject = await request(`/api/v1/cloud-projects/${project.id}`)
        assert.equal(maintainerProject.access_role, 'Maintainer')
        await showAllCollaborationIssues(control, scoped('').trim())
        await verifyPersonalBoardGrouping(control, {
          scoped,
          request,
          project,
          groupBy: 'priority',
        })
        await selectProjectBoardGrouping(control, scoped, 'status')
        await showAllCollaborationIssues(control, scoped('').trim())
        await capture(control, 'collaboration-shared-core-personal-board-views.png')
        await verifyMultiTagBoardDrag(control, { scoped, request, project, uiTimeoutMs })
        await verifyCollaborationBoardIssueModal(control, workspace.id)
        await assertIssueCreateClosed('Cancelling Issue creation')
        const draftSwitchTab = await prepareDraftSwitch(control, DEFAULT_STEP_TIMEOUT_MS)
        await control.command('waitFor', scoped('[data-testid="collaboration-issue-create"]'), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('click', scoped('[data-testid="collaboration-issue-create"]'))
        await control.command('waitFor', scoped('[data-testid="cloud-todo-title"]'), {
          timeoutMs: uiTimeoutMs,
        })
        const createIssuePanel = scoped('[data-testid="cloud-todo-create-panel"]')
        const createIssueFullscreen = scoped('[data-testid="cloud-todo-create-fullscreen"]')
        const createIssueColumns = {
          contentSelector: scoped('[data-testid="cloud-todo-create-content"]'),
          footerSelector: scoped('[data-testid="cloud-todo-create-footer"]'),
          optionsSelector: scoped('[data-testid="cloud-todo-create-options"]'),
          panelSelector: createIssuePanel,
        }
        await control.command('click', createIssueFullscreen)
        await control.command('waitFor', `${createIssuePanel}.h-full`, {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await assertFullscreenIssueComposerColumn(control, {
          ...createIssueColumns,
          label: 'Cloud fullscreen Issue composer',
        })
        await assertFullscreenIssueComposerColumnAtWindowSize(control, {
          ...createIssueColumns,
          windowSize: { width: 640, height: 800 },
          maxContentWidth: 700,
          label: 'Narrow cloud fullscreen Issue composer',
        })
        await control.command('click', createIssueFullscreen)
        await control.command('fill', scoped('[data-testid="cloud-todo-title"]'), {
          value: ISSUE_TITLE,
        })
        await control.command('fill', scoped('[data-testid="cloud-todo-detail-description"]'), {
          value: ISSUE_DESCRIPTION,
        })
        await verifyIssueDraftTabSwitch(
          control,
          createIssuePanel,
          DEFAULT_STEP_TIMEOUT_MS,
          draftSwitchTab
        )
        await control.command('click', scoped('[data-testid="cloud-todo-create-confirm"]'))
        issue = await waitForApiValue(
          async () => {
            const response = await request(`/api/v1/cloud-projects/${project.id}/loop-items`)
            return response.items?.find(candidate => candidate.title === ISSUE_TITLE) ?? null
          },
          value => Boolean(value),
          'Creating an Issue through the native Collaboration UI did not persist',
          uiTimeoutMs
        )
        assert.equal(issue.title, ISSUE_TITLE)
        await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'), {
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(
          await control.command('getComputedStyleValue', BOARD_SIDEBAR_ICON, { value: 'filter' }),
          'none',
          'Issue creation blur remained after submitting the draft'
        )
        await assertIssueCreateClosed('Submitting Issue creation')
        await capture(control, 'collaboration-shared-core-04-issue-created.png')

        await control.command('waitFor', scoped('[data-testid="cloud-todo-detail"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await verifyCollaborationIssueHome(control, {
          request,
          project,
          issue,
          owner,
          agent,
          scoped,
        })
        await verifyCommentAssignmentTargets(control, {
          request,
          project,
          issue,
          owner,
          agent,
          scoped,
          capture,
        })
        await verifyIssueDescriptionMultiLinkEditing(control, {
          request,
          project,
          originalIssue: issue,
          scoped,
          timeoutMs: uiTimeoutMs,
        })
        await capture(control, 'collaboration-shared-core-05-shared-issue-detail.png')
        const activitySelector = scoped(`[data-testid="cloud-task-activity-${issue.id}"]`)
        const activityListSelector = scoped('[data-testid="cloud-task-activity-list"]')
        const activityComposerSelector = scoped('[data-testid="cloud-task-activity-composer"]')
        await control.command('waitFor', activitySelector, { timeoutMs: uiTimeoutMs })
        await verifyIssueDetailPropertyUi(control, scoped, uiTimeoutMs)
        await verifyIssueCreator(control, scoped, owner.user_name, uiTimeoutMs)
        await verifyNewDiscussionComposerUi(control, scoped, uiTimeoutMs)
        assert.equal(
          await control.command('getValue', scoped('[data-testid="cloud-todo-detail-title"]')),
          ISSUE_TITLE,
          'The shared Wework Issue detail did not load the selected real backend Issue'
        )

        await control.command('fill', activityComposerSelector, {
          value: COMMENT_BODY,
        })
        await control.command('press', activityComposerSelector, { key: 'Enter' })
        await control.command('waitFor', activityListSelector, {
          text: COMMENT_BODY,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('click', scoped('[data-testid^="cloud-task-activity-reply-toggle-"]'))
        const replyComposerSelector = scoped(
          '[data-testid="issue-reply-composer"] [data-testid="cloud-task-activity-composer"]'
        )
        await control.command('waitFor', replyComposerSelector, { timeoutMs: uiTimeoutMs })
        await verifyReplyComposerUi(control, scoped, uiTimeoutMs)
        await control.command('fill', replyComposerSelector, {
          value: '在动态卡片内回复',
        })
        await control.command(
          'waitFor',
          scoped(
            '[data-testid="issue-reply-composer"] [data-testid="send-message-button"]:enabled'
          ),
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('press', replyComposerSelector, { key: 'Enter' })
        await control.command('waitFor', scoped('[data-testid^="cloud-task-activity-replies-"]'), {
          text: '在动态卡片内回复',
          timeoutMs: uiTimeoutMs,
        })
        await verifyIssueActivityTimeline(control, scoped, uiTimeoutMs)

        await request(`/api/v1/loop-items/${issue.id}/assignments`, {
          method: 'POST',
          body: JSON.stringify({
            target_type: 'human',
            target_id: String(owner.id),
            workflow_step: HUMAN_WORKFLOW_STEP,
            comment_body: HUMAN_ASSIGNMENT_COMMENT,
            notify_target: false,
          }),
        })
        await verifyCurrentTableAssignment(control, scoped, issue.id, owner.user_name, uiTimeoutMs)
        await request(`/api/v1/loop-items/${issue.id}/assignments`, {
          method: 'POST',
          body: JSON.stringify({
            target_type: 'agent',
            target_id: agent.id,
            workflow_step: AGENT_WORKFLOW_STEP,
            comment_body: AGENT_ASSIGNMENT_COMMENT,
            notify_target: false,
          }),
        })
        const assignments = await request(`/api/v1/loop-items/${issue.id}/assignments`)
        assert.ok(
          assignments.items.some(
            assignment =>
              assignment.target_type === 'human' &&
              assignment.target_id === String(owner.id) &&
              assignment.workflow_step === HUMAN_WORKFLOW_STEP
          ),
          'The real backend did not persist the human workflow-step assignment'
        )
        assert.ok(
          assignments.items.some(
            assignment =>
              assignment.target_type === 'agent' &&
              assignment.target_id === agent.id &&
              assignment.workflow_step === AGENT_WORKFLOW_STEP
          ),
          'The real backend did not persist the Agent workflow-step assignment'
        )
        await capture(control, 'collaboration-shared-core-06-issue-activity.png')
        await verifyCurrentTableAssignment(control, scoped, issue.id, AGENT_NAME, uiTimeoutMs)
        await control.command('waitFor', activitySelector, { timeoutMs: uiTimeoutMs })
        await boardReplyModel.verify(control, issue, scoped, {
          backendUrl,
          authToken,
          projectId: project.id,
          agentId: agent.id,
          queryDatabase: (sql, params) => cloudEnvironment.queryDatabase(sql, params),
        })
        await verifyCommentExecutionStatus(control, scoped, uiTimeoutMs)
        await verifyIssueConversationDrawers(control, scoped, uiTimeoutMs)
        await capture(control, 'collaboration-shared-core-06-cloud-model-reply.png')
        const personalAssignment = await request(`/api/v1/loop-items/${issue.id}/assignments`, {
          method: 'POST',
          body: JSON.stringify({
            target_type: 'human',
            target_id: String(owner.id),
            workflow_step: '本机处理',
            comment_body: '请在自己的电脑上创建任务并处理',
            notify_target: false,
          }),
        })
        assert.equal(
          personalAssignment.issue.assignee_user_id,
          owner.id,
          'The real backend did not make the current user the Issue assignee'
        )
        assert.equal(
          personalAssignment.issue.assignee_agent_id,
          null,
          'The real backend retained the previous Agent as the Issue assignee'
        )
        await control.command('click', scoped('[data-testid="cloud-todo-detail-close"]'))
        await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'), {
          visible: false,
          timeoutMs: uiTimeoutMs,
        })
        await control.command(
          'clickWhenEnabled',
          scoped(`[data-testid="cloud-todo-card-${issue.id}"]`),
          { timeoutMs: uiTimeoutMs }
        )
        await control.command('waitFor', scoped('[data-testid="cloud-todo-tasks"]'), {
          text: '我的任务',
          timeoutMs: uiTimeoutMs,
        })
        await openIssueLinkedTasks(control, scoped)
        await control.command('waitFor', scoped('[data-testid="cloud-todo-create-task"]'), {
          text: '创建任务',
          timeoutMs: uiTimeoutMs,
        })
        assert.equal(
          Number(
            await control.command(
              'getElementCount',
              scoped('[data-testid="cloud-todo-create-task"]')
            )
          ),
          1,
          'Personal task creation must have one entry in the linked Tasks section'
        )
        const personalTaskSnapshot = await snapshot(control)
        assert.ok(
          personalTaskSnapshot.testIds.includes('cloud-task-activity-composer'),
          'The public Issue comment composer disappeared when linked Tasks were shown'
        )
        const previousBindings = await request(`/api/v1/loop-items/${issue.id}/tasks`)
        const durationSelector = scoped('[data-testid="cloud-todo-execution-duration"]')
        await control.command('waitFor', durationSelector, {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        // Compare actual execution start/end instants, not the binding creation time.
        const executionState = (await request(`/api/v1/loop-items/${issue.id}`)).ai_state
        assert.ok(executionState?.started_at, 'The real execution must have a start time')
        const utcInstant = timestamp =>
          Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp) ? timestamp : `${timestamp}Z`)
        const startedAt = utcInstant(executionState.started_at)
        const endedAt = executionState.completed_at
          ? utcInstant(executionState.completed_at)
          : Date.now()
        assert.ok(Number.isFinite(startedAt) && Number.isFinite(endedAt))
        const elapsedMinutes = Math.max(1, Math.floor((endedAt - startedAt) / 60_000))
        assert.ok(elapsedMinutes < 60, 'The fresh Issue fixture must be less than an hour old')
        const durationText = await control.command('getText', durationSelector)
        assert.match(
          durationText,
          /^\d+\s*分钟$/,
          'A fresh execution must not include a timezone-sized offset'
        )
        assert.ok(
          Math.abs(Number.parseInt(durationText, 10) - elapsedMinutes) <= 1,
          `Execution duration ${durationText} must match the actual execution ${elapsedMinutes} minutes`
        )
        const previousTaskIds = new Set(
          previousBindings.map(binding => binding.taskId ?? binding.task_id)
        )

        await control.command('click', scoped('[data-testid="cloud-todo-create-task"]'))
        await control.command('waitFor', scoped('[data-testid="ai-chat-modal"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('waitFor', scoped('[data-testid="work-item-new-task-chat-panel"]'), {
          timeoutMs: uiTimeoutMs,
        })
        const issueChip = scoped(
          '[data-testid="work-item-new-task-chat-panel"] [data-composer-reference-kind="issue"]'
        )
        // The chip renders its label in segments. A page's innerText can insert
        // a line break inside the issue key, so check the visible chip itself.
        await control.command('waitFor', issueChip, {
          visible: true,
          text: `${issue.id} · ${ISSUE_TITLE}`,
          timeoutMs: uiTimeoutMs,
        })
        const reference = await control.command('getAttribute', issueChip, {
          visible: true,
          value: 'data-composer-skill-reference',
        })
        assert.ok(
          reference.endsWith(
            `](wework-issue://${encodeURIComponent(project.id)}/${encodeURIComponent(issue.id)})`
          ),
          'The local Task composer reference must target the current Project and Issue'
        )
        await control.command(
          'waitFor',
          scoped(
            '[data-testid="work-item-new-task-chat-panel"] [data-testid="chat-message-input"]'
          ),
          {
            timeoutMs: uiTimeoutMs,
          }
        )
        const bridgeSnapshot = await snapshot(control)
        assert.ok(
          bridgeSnapshot.text.includes(project.name),
          'The Wework local Task bridge did not retain the Project name'
        )
        await capture(control, 'collaboration-shared-core-07-local-task-bridge.png')

        const taskComposer = scoped(
          '[data-testid="work-item-new-task-chat-panel"] [data-testid="chat-message-input"]'
        )
        await selectE2EModel(
          control,
          undefined,
          undefined,
          scoped('[data-testid="work-item-new-task-chat-panel"]')
        )
        linkedIssueTaskModel = boardReplyModel.holdLinkedIssueTask(project.id, issue)
        await control.command('press', taskComposer, { key: 'Enter' })
        await control.command(
          'waitFor',
          scoped(
            '[data-testid="work-item-new-task-chat-panel"] [data-testid^="sent-issue-token-"]'
          ),
          {
            text: ISSUE_TITLE,
            timeoutMs: uiTimeoutMs,
          }
        )
        const taskBindings = await waitForApiValue(
          async () =>
            (await request(`/api/v1/loop-items/${issue.id}/tasks`)).filter(
              binding => !previousTaskIds.has(binding.taskId ?? binding.task_id)
            ),
          value => Array.isArray(value) && value.length > 0,
          'Starting work did not bind the new Wework local Task to the Issue',
          uiTimeoutMs
        )
        const binding = taskBindings[0]
        const bindingDeviceId = binding.deviceId ?? binding.device_id
        assert.ok(bindingDeviceId, 'The Task binding has no device identity')
        assert.notEqual(
          String(bindingDeviceId),
          String(remoteDevice.id),
          'The personal Task incorrectly reused the Project shared execution device'
        )
        assert.ok(
          binding.taskId ?? binding.task_id,
          'The Task binding has no runtime task identity'
        )
        const issueAfterPersonalTask = await waitForApiValue(
          () => request(`/api/v1/loop-items/${issue.id}`),
          value => value?.status === 'in_progress',
          'Starting the private local Task did not mark the shared Issue in progress',
          uiTimeoutMs
        )
        assert.equal(
          issueAfterPersonalTask.status,
          'in_progress',
          'Starting the private local Task did not preserve the shared Issue running state'
        )
        assert.equal(
          issueAfterPersonalTask.assignee_user_id,
          owner.id,
          'The private personal Task unexpectedly changed the shared Issue assignee'
        )
        await capture(control, 'collaboration-shared-core-08-local-task-bound.png')
        await waitForApiValue(
          async () => linkedIssueTaskModel.requests.length,
          count => count === 1,
          'The bound Issue did not reach the real local Codex model request',
          uiTimeoutMs
        )
        await verifyTaskTabLoadedCollaborationTask(
          control,
          binding.taskId ?? binding.task_id,
          taskTabIdsBefore,
          uiTimeoutMs
        )
        await capture(control, 'collaboration-shared-core-09-task-tab-refreshed.png')
        await verifyTaskTabRetention(control, resultDir)
        await control.command('click', scoped('[data-testid="workspace-tab-select-fixed-board"]'))
        await control.command('waitFor', scoped('[data-testid="wework-collaboration-platform"]'), {
          timeoutMs: uiTimeoutMs,
        })
        await verifyCollaborationLocalProjectImport(control, {
          cloudProjectId: project.id,
          cloudWorkspaceId: workspace.id,
          executorHome,
          scoped,
          workbenchReadyTimeoutMs,
        })
        await projectSpacePicker.verify(control, {
          deviceId: binding.deviceId ?? binding.device_id,
          taskId: binding.taskId ?? binding.task_id,
        })
      } finally {
        linkedIssueTaskModel?.release()
        try {
          await archiveFixture()
        } finally {
          try {
            await projectOnlyNavigation.cleanup()
          } finally {
            await projectSpacePicker.cleanup()
          }
        }
      }
    }),

    async cleanup() {
      linkedIssueTaskModel?.release()
      try {
        await archiveFixture()
      } finally {
        try {
          await projectOnlyNavigation.cleanup()
        } finally {
          await projectSpacePicker.cleanup()
        }
      }
    },

    diagnostics() {
      return {
        agentId: agent?.id ?? null,
        fixtureArchived,
        issueId: issue?.id ?? null,
        projectId: project?.id ?? null,
        workspaceId: workspace?.id ?? null,
      }
    },
  }
}
