// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import {
  inCollaborationSidebar,
  revealCollaborationSidebarElement,
} from './collaboration-sidebar-navigation.mjs'
import { getSingleElementMetrics } from './conversation-layout.mjs'
import { withProjectRenderer } from './project-create-test-utils.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const scoped = selector => `${CONTENT} ${selector}`
const modalStep = { timeoutMs: 2_000 }

async function clickSidebarControlWithMouse(control, send, selector, blocked) {
  const { visibleIntersection, hitTestVisible } = await getSingleElementMetrics(
    control,
    selector,
    selector
  )
  assert.ok(visibleIntersection, `Sidebar control is outside the viewport: ${selector}`)
  assert.equal(hitTestVisible, !blocked, `Unexpected pointer hit testing on ${selector}`)
  const { left, right, top, bottom } = visibleIntersection
  const x = Math.round((left + right) / 2)
  const y = Math.round((top + bottom) / 2)
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  assert.equal(
    Number(await control.command('getElementCount', `${selector}:hover`)),
    blocked ? 0 : 1,
    `Unexpected hover state on ${selector}`
  )
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  }
}

async function verifyCoveredSidebarClick(control, send, sidebarControl) {
  const createIssue = scoped('[data-testid="collaboration-issue-create"]')
  const dialog = scoped('[data-testid="cloud-todo-create-panel"]')
  const title = `${dialog} [data-testid="cloud-todo-title"]`
  await revealCollaborationSidebarElement(control, sidebarControl, modalStep.timeoutMs)
  await control.command('focus', createIssue)
  await control.command('clickWhenEnabled', createIssue, modalStep)
  await control.command('waitFor', `${title}:focus`, modalStep)
  await control.command('nativePress', title, { key: 'Tab' })
  await control.command('waitFor', `${dialog} :focus`, modalStep)
  await clickSidebarControlWithMouse(control, send, sidebarControl, true)
  if (Number(await control.command('getElementCount', dialog))) {
    await control.command('click', `${dialog} [data-testid="cloud-todo-modal-close"]`)
  }
  await control.command('waitFor', dialog, { visible: false, ...modalStep })
  await control.command('waitFor', `${createIssue}:focus`, modalStep)
}

export async function verifyCollaborationBoardIssueModal(control, workspaceId) {
  const createGroup = inCollaborationSidebar(
    '[data-testid="collaboration-workspace-create"]',
    CONTENT
  )
  const toggleGroup = inCollaborationSidebar(
    `[data-testid="collaboration-workspace-toggle-${workspaceId}"]`,
    CONTENT
  )
  const createGroupDialog = scoped('.collaboration-workspace-create-dialog')
  const expandedGroup = `${toggleGroup}[aria-expanded="true"]`
  await control.command('waitFor', expandedGroup, modalStep)

  await withProjectRenderer(async (client, target) => {
    const send = (method, params) => client({ action: 'command', target, method, params })
    await send('Page.bringToFront')
    await verifyCoveredSidebarClick(control, send, createGroup)
    assert.equal(
      Number(await control.command('getElementCount', createGroupDialog)),
      0,
      'The covered sidebar opened the group creation dialog'
    )
    await clickSidebarControlWithMouse(control, send, createGroup, false)
    await control.command('waitFor', createGroupDialog, { visible: true, ...modalStep })
    await control.command('click', scoped('[data-testid="collaboration-workspace-create-cancel"]'))
    await control.command('waitFor', createGroupDialog, { visible: false, ...modalStep })

    await verifyCoveredSidebarClick(control, send, toggleGroup)
    assert.equal(
      await control.command('getAttribute', toggleGroup, { value: 'aria-expanded' }),
      'true',
      'The covered sidebar collapsed the group'
    )
    await clickSidebarControlWithMouse(control, send, toggleGroup, false)
    await control.command('waitFor', `${toggleGroup}[aria-expanded="false"]`, modalStep)
    await control.command('click', toggleGroup)
    await control.command('waitFor', expandedGroup, modalStep)
  })
}

export async function createCollaborationBoardIssue(control, title, status, timeoutMs) {
  await control.command('clickWhenEnabled', scoped('[data-testid="collaboration-issue-create"]'))
  const dialog = scoped('[data-testid="collaboration-issue-create-dialog"]')
  await control.command('waitFor', `${dialog} [data-testid="cloud-todo-create-panel"]`, {
    visible: true,
    timeoutMs,
  })
  await control.command('fill', `${dialog} [data-testid="cloud-todo-title"]`, {
    value: title,
  })
  await control.command('select', `${dialog} [data-testid="cloud-todo-create-status"]`, {
    value: status,
  })
  await control.command('clickWhenEnabled', `${dialog} [data-testid="cloud-todo-create-confirm"]`, {
    timeoutMs,
  })
  await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'), {
    text: title,
    visible: true,
    timeoutMs,
  })
  const detail = scoped('[data-testid="collaboration-issue-detail"]')
  await control.command('click', scoped('[data-testid="cloud-todo-detail-close"]'))
  await control.command('waitFor', detail, {
    visible: false,
    timeoutMs,
  })
  const cardSelector = [
    `${CONTENT} button[data-testid^="cloud-todo-card-"]`,
    ':not([data-testid^="cloud-todo-card-task-"])',
    ':not([data-testid^="cloud-todo-card-more-"])',
    ':not([data-testid^="cloud-todo-card-archive-"])',
    ':not([data-testid^="cloud-todo-card-add-child-"])',
  ].join('')
  await control.command('markElementWithText', cardSelector, {
    text: title,
    value: `archive-issue-${status}-${title}`,
    timeoutMs,
  })
  const cardTestId = await control.command(
    'getAttribute',
    `[data-e2e-anchor-id="archive-issue-${status}-${title}"]`,
    { value: 'data-testid' }
  )
  assert.match(cardTestId ?? '', /^cloud-todo-card-.+$/)
  const issueId = cardTestId.slice('cloud-todo-card-'.length)
  await control.command('waitFor', scoped(`[data-testid="collaboration-issue-${issueId}"]`), {
    text: title,
    timeoutMs,
  })
  return issueId
}
