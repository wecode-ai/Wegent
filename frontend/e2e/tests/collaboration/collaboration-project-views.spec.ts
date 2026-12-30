// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { expect, test, type Page, type Request } from '@playwright/test'
import { ADMIN_USER, REGULAR_USER } from '../../config/test-users'
import { createApiClient } from '../../utils/api-client'
import { projectTest, type Resource } from '../../utils/collaboration-project-fixture'
import {
  chooseCollaborationOption,
  dragCollaborationIssueToColumn,
  enableLegacyBoardGrouping,
  showAllProjectIssues,
  waitForIssueDrawerToSettle,
  webApi,
} from '../../utils/collaboration-test-support'

async function dragIssueToLane(page: Page, issueId: string, source: string, target: string) {
  return dragCollaborationIssueToColumn(page, issueId, target, source)
}

projectTest(
  'revalidates the authorized board without downloading unchanged cards',
  async ({ page, scheduledProject: { path, issueId } }) => {
    const endpoint = `/api/v1/cloud-projects/${path.split('/').at(-1)}/board-snapshot`
    const first = page.waitForResponse(
      response =>
        new URL(response.url()).pathname === endpoint &&
        response.request().headers()['x-board-revision'] === 'initial',
      { timeout: 10000 }
    )
    await page.goto(path)
    const response = await first
    expect(response.ok()).toBeTruthy()
    const { revision, snapshot } = await response.json()
    expect(snapshot.items).toContainEqual(expect.objectContaining({ id: issueId }))
    await expect(page.getByTestId(`collaboration-issue-${issueId}`)).toBeVisible()
    const unchanged = await page.evaluate(
      async ({ endpoint, revision }) => {
        const next = await fetch(endpoint, {
          cache: 'no-store',
          headers: { 'X-Board-Revision': revision },
          signal: AbortSignal.timeout(5000),
        })
        if (!next.ok) throw new Error(`Board validation returned ${next.status}`)
        return next.json()
      },
      { endpoint, revision }
    )
    expect(unchanged).toEqual({ revision })
  }
)

projectTest(
  'keeps the legacy milestone deep link through creation and refresh',
  async ({ page, scheduledProject: { path } }) => {
    const projectId = path.split('/').at(-1)!
    const title = `Web milestone ${crypto.randomUUID()}`
    await page.goto(`${path}?view=milestones`)
    await expect(page.getByTestId('milestones-page')).toBeVisible()
    await expect(page).toHaveURL(`${path}?view=milestones`)
    await page.getByTestId('milestone-create').click()
    await page.getByTestId('milestone-title').fill(title)
    const saved = page.waitForResponse(
      response =>
        response.url().endsWith(`/cloud-projects/${projectId}/milestones`) &&
        response.request().method() === 'POST'
    )
    await page.getByTestId('milestone-save').click()
    const response = await saved
    expect(response.ok()).toBe(true)
    const milestone = (await response.json()) as { id: string }
    await expect(page.getByTestId(`milestone-${milestone.id}`)).toContainText(title)
    await page.reload()
    await expect(page).toHaveURL(`${path}?view=milestones`)
    await expect(page.getByTestId(`milestone-${milestone.id}`)).toContainText(title)
  }
)

projectTest(
  'keeps the Milestone Issue table and create dialog compact',
  async ({ page, scheduledProject: { path } }) => {
    const projectId = path.split('/').at(-1)!
    const projectApi = `/api/v1/cloud-projects/${projectId}`
    const milestone = await webApi<Resource>(page, `${projectApi}/milestones`, {
      method: 'POST',
      body: { title: 'Filter controls' },
    })
    const issue = await webApi<Resource>(page, `${projectApi}/loop-items`, {
      method: 'POST',
      body: { title: 'Milestone Issue', milestone_id: milestone.id, status: 'completed' },
    })
    await page.goto(`${path}?view=milestones`)
    await page.getByTestId(`milestone-open-${milestone.id}`).click()

    const row = page.getByTestId(`collaboration-issue-table-row-${issue.id}`)
    await expect(row).toBeVisible()
    for (const [filter, sort] of [
      ['status', 'status'],
      ['assignee', 'assignee'],
      ['tag', 'tags'],
    ]) {
      const trigger = page.getByTestId(`collaboration-issue-table-${filter}-filter`)
      const header = page
        .getByRole('columnheader')
        .filter({ has: page.getByTestId(`collaboration-issue-table-sort-${sort}`) })
      await expect(trigger).toBeVisible()
      await expect(trigger).toHaveCSS('border-top-width', '0px')
      await expect(header.locator('svg')).toHaveCount(2)
      const label = header.getByTestId(`collaboration-issue-table-sort-${sort}`).locator('span')
      await expect
        .poll(() => label.evaluate(element => element.scrollWidth <= element.clientWidth))
        .toBe(true)
    }

    const status = page.getByTestId('collaboration-issue-table-status-filter')
    await chooseCollaborationOption(page, status, { value: 'pending' })
    await expect(row).toBeHidden()
    await chooseCollaborationOption(page, status, { value: '' })
    await expect(row).toBeVisible()

    await page.getByTestId('collaboration-issue-table-create').click()
    const dialog = page.getByTestId('cloud-todo-create-panel')
    const title = dialog.getByTestId('cloud-todo-title')
    const description = dialog.getByTestId('cloud-todo-detail-description')
    const assignee = dialog.getByTestId('cloud-todo-create-assignee')
    const milestonePicker = dialog.getByTestId('issue-milestone')
    const attachments = dialog
      .locator('section')
      .filter({ has: page.getByTestId('cloud-todo-attachment-input') })
    await expect(title).toBeVisible()
    await expect(milestonePicker).toBeEnabled()
    await expect(milestonePicker).toHaveAttribute('data-value', milestone.id)
    await expect(assignee).toHaveCSS('border-top-width', '1px')
    await expect(assignee.locator('..')).toHaveCSS('border-top-width', '0px')
    const tagInput = dialog.getByTestId('cloud-todo-create-tag-input')
    await expect(tagInput).toBeVisible()
    await tagInput.fill('regression')
    await tagInput.press('Enter')
    await expect(dialog.getByTestId('cloud-todo-create-tag-tag-regression')).toBeVisible()
    await dialog.getByTestId('cloud-todo-create-tag-tag-remove-regression').click()
    await expect(dialog.getByTestId('cloud-todo-create-tag-tag-regression')).toHaveCount(0)
    await expect(attachments).toBeVisible()
    const descriptionBox = (await description.boundingBox())!
    expect(descriptionBox.height).toBeGreaterThanOrEqual(160)
    const attachmentsBox = (await attachments.boundingBox())!
    expect(attachmentsBox.y - (descriptionBox.y + descriptionBox.height)).toBeLessThan(64)
  }
)

projectTest(
  'counts authoritative root completions and exposes the personal project breakdown',
  async ({ page, scheduledProject: { path, issueId } }) => {
    const projectId = path.split('/').at(-1)!
    await webApi(page, `/api/v1/cloud-projects/${projectId}/loop-items`, {
      method: 'POST',
      body: { title: 'Excluded child', parent_id: issueId, status: 'completed' },
    })
    const removed = await webApi<Resource>(page, `/api/v1/cloud-projects/${projectId}/loop-items`, {
      method: 'POST',
      body: { title: 'Deleted root', status: 'completed' },
    })
    await webApi(page, `/api/v1/loop-items/${removed.id}`, { method: 'DELETE' })
    const backfillPath = `/api/v1/cloud-projects/${projectId}/assistant-participations/backfill`
    for (const dryRun of [true, false, false]) {
      const result = await webApi<{
        dryRun: boolean
        created: number
        items: Array<{ issueId: string }>
      }>(page, backfillPath, { method: 'POST', body: { dryRun } })
      expect(result.dryRun).toBe(dryRun)
      expect(result.created).toBe(0)
      expect(result.items.some(item => item.issueId === removed.id)).toBe(false)
    }
    const issue = await webApi<Resource>(page, `/api/v1/loop-items/${issueId}`)
    await webApi(page, `/api/v1/loop-items/${issueId}`, {
      method: 'PATCH',
      body: { version: issue.version, status: 'completed' },
    })
    type Metrics = {
      definition_version: string
      as_of: string
      window: { start: string; end: string }
      completion: { completed: number; denominator: number; unknown: number; per_member: number }
      activity: { ai_active_seconds: number; ai_active_hours: number }
    }
    const metrics = await webApi<Metrics>(
      page,
      `/api/v1/cloud-projects/${projectId}/collaboration-metrics`
    )
    expect(metrics.definition_version).toBe('collab-v2')
    expect(metrics.completion).toMatchObject({
      completed: 1,
      denominator: 2,
      unknown: 0,
      per_member: 0.5,
    })
    expect(Date.parse(metrics.window.end) - Date.parse(metrics.window.start)).toBe(
      7 * 24 * 3600 * 1000
    )
    expect(metrics.window.end).toBe(metrics.as_of)
    expect(metrics.activity.ai_active_seconds).toBe(0)
    expect(metrics.activity.ai_active_hours).toBe(0)
    const personal = await webApi<{ projects: Array<{ project_id: string; completed: number }> }>(
      page,
      '/api/v1/collaboration-metrics/me'
    )
    expect(personal.projects.find(project => project.project_id === projectId)?.completed).toBe(1)
    const completed = await webApi<Resource>(page, `/api/v1/loop-items/${issueId}`)
    await webApi(page, `/api/v1/loop-items/${issueId}`, {
      method: 'PATCH',
      body: { version: completed.version, status: 'pending' },
    })
    expect(
      (await webApi<Metrics>(page, `/api/v1/cloud-projects/${projectId}/collaboration-metrics`))
        .completion.completed
    ).toBe(0)
  }
)

projectTest(
  'rejects subtree archiving through an editable parent with a private descendant',
  async ({ page, request, scheduledProject: { path, issueId } }) => {
    const projectId = path.split('/').at(-1)!
    const child = await webApi<Resource>(page, `/api/v1/cloud-projects/${projectId}/loop-items`, {
      method: 'POST',
      body: { title: 'Visible child', parent_id: issueId },
    })
    const createdGrandchild = await webApi<Resource>(
      page,
      `/api/v1/cloud-projects/${projectId}/loop-items`,
      {
        method: 'POST',
        body: { title: 'Private grandchild', parent_id: child.id },
      }
    )
    const grandchild = await webApi<Resource>(page, `/api/v1/loop-items/${createdGrandchild.id}`, {
      method: 'PATCH',
      body: { version: createdGrandchild.version, security_level: 'related' },
    })
    type ArchivedIssue = Resource & { status: string; parent_id: string | null }
    const ids = [issueId, child.id, grandchild.id]
    const readTree = () =>
      Promise.all(ids.map(id => webApi<ArchivedIssue>(page, `/api/v1/loop-items/${id}`)))
    const before = await readTree()
    const member = createApiClient(request)
    expect((await member.login(REGULAR_USER.username, REGULAR_USER.password, 1)).status).toBe(200)
    expect(
      (await member.get<{ can_edit: boolean }>(`/api/v1/loop-items/${issueId}`)).data?.can_edit
    ).toBe(true)
    expect((await member.get(`/api/v1/loop-items/${grandchild.id}`)).status).toBe(404)

    expect((await member.delete(`/api/v1/loop-items/${issueId}`)).status).toBe(404)
    const snapshot = (items: ArchivedIssue[]) =>
      items.map(({ id, version, status, parent_id }) => ({ id, version, status, parent_id }))
    expect(snapshot(await readTree())).toEqual(snapshot(before))

    await webApi(page, `/api/v1/loop-items/${issueId}`, { method: 'DELETE' })
    expect((await member.post(`/api/v1/loop-items/${issueId}/restore`)).status).toBe(404)
    const restored = await webApi<{ items: ArchivedIssue[] }>(
      page,
      `/api/v1/loop-items/${issueId}/restore`,
      { method: 'POST' }
    )
    expect(restored.items.map(item => item.id).sort()).toEqual([...ids].sort())
    expect(restored.items.map(({ id, status, parent_id }) => ({ id, status, parent_id }))).toEqual(
      expect.arrayContaining(before.map(({ id, status, parent_id }) => ({ id, status, parent_id })))
    )
  }
)

projectTest(
  'rejected robot starts preserve the board and detail status',
  async ({ page, scheduledProject: { path } }) => {
    const projectId = path.split('/').at(-1)!
    const agent = await webApi<Resource>(page, `/api/v1/cloud-projects/${projectId}/chat-agents`, {
      method: 'POST',
      body: {
        name: 'Runner authorization regression',
        runtime: 'codex',
        execution_policy: { mode: 'project_pool' },
        model_policy: { mode: 'user_select' },
        workspace_binding: { type: 'standalone' },
      },
    })
    // A completed, assigned Issue is valid without starting a run.
    const created = await webApi<Resource>(page, `/api/v1/cloud-projects/${projectId}/loop-items`, {
      method: 'POST',
      body: { title: 'Start without a runner', status: 'completed', assignee_agent_id: agent.id },
    })
    const inbox = await webApi<Resource>(page, `/api/v1/loop-items/${created.id}`, {
      method: 'PATCH',
      body: { version: created.version, status: 'inbox' },
    })
    await page.goto(path)
    await dragIssueToLane(page, created.id, 'inbox', 'in_progress')
    await expect(page.getByTestId('collaboration-board').getByRole('alert')).toContainText(
      /项目设置 → 运行安排|Project settings → Run settings/
    )
    await expect(
      page.getByTestId('cloud-todo-column-inbox').getByTestId(`cloud-todo-card-${created.id}`)
    ).toBeVisible()
    const persisted = await webApi<Resource & { status: string }>(
      page,
      `/api/v1/loop-items/${created.id}`
    )
    expect({ status: persisted.status, version: persisted.version }).toEqual({
      status: 'inbox',
      version: inbox.version,
    })
    await page.reload()
    await page
      .getByTestId('cloud-todo-column-inbox')
      .getByTestId(`cloud-todo-card-${created.id}`)
      .click()
    await chooseCollaborationOption(page, page.getByTestId('cloud-todo-detail-status'), {
      value: 'in_progress',
    })
    await expect(page.getByTestId('cloud-todo-save-error')).toContainText(
      /获项目授权的运行设备|device authorized for this project/
    )
    await expect(page.getByTestId('cloud-todo-detail-status')).toHaveAttribute(
      'data-value',
      'inbox'
    )
  }
)

projectTest(
  'expands linked task history in a bounded scroll area',
  async ({ page, scheduledProject: { path, issueId } }) => {
    // Persist historical session references through the real binding API.
    for (let index = 0; index < 9; index += 1) {
      await webApi(page, `/api/v1/loop-items/${issueId}/tasks`, {
        method: 'POST',
        body: {
          deviceId: 'archived-history-device',
          taskId: `${issueId}-history-${index}`,
          taskTitle: `Historical task ${index + 1}`,
        },
      })
    }

    await page.goto(path)
    await page.getByTestId(`cloud-todo-card-${issueId}`).click()
    const section = page.getByTestId('cloud-todo-tasks')
    const list = section.getByTestId('cloud-todo-task-list')
    const toggle = section.getByTestId('cloud-todo-toggle-tasks')
    await expect(section.getByTestId('cloud-todo-execution-task-count')).toHaveText('9')
    const rows = list.getByTestId(/^cloud-todo-open-task-conversation-/)
    const showAll = section.getByTestId('cloud-todo-toggle-tasks-show-all')
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(list).toBeHidden()
    await expect(rows).toHaveCount(0)
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(rows).toHaveCount(2)
    await expect(showAll).toHaveAttribute('aria-expanded', 'false')
    await showAll.click()
    await expect(rows).toHaveCount(9)
    await expect(showAll).toHaveAttribute('aria-expanded', 'true')

    const geometry = () =>
      list.evaluate(element => ({
        height: element.clientHeight,
        contentHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
      }))
    const before = await geometry()
    expect(before.height).toBeGreaterThan(0)
    expect(before.height).toBeLessThanOrEqual(280)
    expect(before.contentHeight).toBeGreaterThan(before.height)
    const last = rows.last()
    await list.hover()
    await page.mouse.wheel(0, before.contentHeight)
    await expect.poll(async () => (await geometry()).scrollTop).toBeGreaterThan(0)
    await expect(last).toBeInViewport()
    expect((await geometry()).height).toBe(before.height)
    await expect(toggle).toBeInViewport()

    await showAll.click()
    await expect(rows).toHaveCount(2)
    await expect(showAll).toHaveAttribute('aria-expanded', 'false')
    await showAll.click()
    await expect(rows).toHaveCount(9)
    expect((await geometry()).scrollTop).toBe(0)
  }
)

projectTest(
  'sorts lanes independently with compound rules and restores choices after reload',
  async ({ page, scheduledProject: { path, issueId } }) => {
    const projectId = path.split('/').at(-1)!
    const createIssue = async (priority: 'high' | 'urgent', status = 'pending') => {
      // The real database stores creation timestamps to second precision.
      await new Promise(resolve => setTimeout(resolve, 1_100))
      return webApi<Resource & { created_at: string }>(
        page,
        `/api/v1/cloud-projects/${projectId}/loop-items`,
        {
          method: 'POST',
          body: { title: `Sort ${priority}`, status, priority },
        }
      )
    }
    const high = await createIssue('high')
    const urgent = await createIssue('urgent')
    const newerHigh = await createIssue('high')
    expect(Date.parse(newerHigh.created_at)).toBeGreaterThan(Date.parse(high.created_at))
    const completedHigh = await createIssue('high', 'completed')
    const completedUrgent = await createIssue('urgent', 'completed')
    // Equal-priority cards deliberately have the opposite manual and time order.
    const manualOrder = [issueId, newerHigh.id, high.id, urgent.id]
    await webApi(page, `/api/v1/cloud-projects/${projectId}/loop-items/reorder`, {
      method: 'POST',
      body: { parent_id: null, status: 'pending', item_ids: manualOrder },
    })

    await page.goto(path)
    await showAllProjectIssues(page)
    const sort = page.getByTestId('cloud-board-sort-by-pending')
    const completedSort = page.getByTestId('cloud-board-sort-by-completed')
    const assertOrder = async (lane: string, ids: string[]) => {
      const cards = page
        .getByTestId(`cloud-todo-column-${lane}`)
        .locator('article[data-testid^="collaboration-issue-"]')
      await showAllProjectIssues(page)
      await expect(cards).toHaveCount(ids.length)
      for (const [index, id] of ids.entries()) {
        await expect(cards.nth(index)).toHaveAttribute('data-testid', `collaboration-issue-${id}`)
      }
    }

    await expect(sort).toHaveAttribute('data-sort-rules', 'priority-desc')
    await assertOrder('pending', [urgent.id, newerHigh.id, high.id, issueId])
    await assertOrder('completed', [completedUrgent.id, completedHigh.id])
    await sort.click()
    await page.getByTestId('cloud-board-sort-by-pending-manual').click()
    await sort.click()
    await completedSort.click()
    await page.getByTestId('cloud-board-sort-by-completed-rule-0-mode').click()
    await page.getByTestId('cloud-board-sort-by-completed-rule-0-mode-created-asc').click()
    await completedSort.click()
    await assertOrder('pending', manualOrder)
    await assertOrder('completed', [completedHigh.id, completedUrgent.id])
    await page.reload()
    await expect(sort).toHaveAttribute('data-sort-rules', 'manual')
    await expect(completedSort).toHaveAttribute('data-sort-rules', 'created-asc')
    await assertOrder('pending', manualOrder)
    await assertOrder('completed', [completedHigh.id, completedUrgent.id])
    await sort.click()
    await page.getByTestId('cloud-board-sort-by-pending-add').click()
    await page.getByTestId('cloud-board-sort-by-pending-add').click()
    await page.getByTestId('cloud-board-sort-by-pending-rule-1-mode').click()
    await page.getByTestId('cloud-board-sort-by-pending-rule-1-mode-created-asc').click()
    await sort.click()
    await expect(sort).toHaveAttribute('data-sort-rules', 'priority-desc,created-asc')
    await assertOrder('pending', [urgent.id, high.id, newerHigh.id, issueId])
    await page.reload()
    await expect(sort).toHaveAttribute('data-sort-rules', 'priority-desc,created-asc')
    await assertOrder('pending', [urgent.id, high.id, newerHigh.id, issueId])
    await expect(completedSort).toHaveAttribute('data-sort-rules', 'created-asc')

    await sort.click()
    await page.getByTestId('cloud-board-sort-by-pending-rule-1-up').click()
    await sort.click()
    await expect(sort).toHaveAttribute('data-sort-rules', 'created-asc,priority-desc')
    await assertOrder('pending', [issueId, high.id, urgent.id, newerHigh.id])

    await sort.click()
    await page.getByTestId('cloud-board-sort-by-pending-rule-0-down').click()
    await page.getByTestId('cloud-board-sort-by-pending-rule-1-mode').click()
    await page.getByTestId('cloud-board-sort-by-pending-rule-1-mode-created-desc').click()
    await sort.click()
    await expect(sort).toHaveAttribute('data-sort-rules', 'priority-desc,created-desc')
    await assertOrder('pending', [urgent.id, newerHigh.id, high.id, issueId])
    await expect(completedSort).toHaveAttribute('data-sort-rules', 'created-asc')
    const updatedAsc = [newerHigh.id, issueId, urgent.id, high.id]
    for (const id of updatedAsc) {
      await new Promise(resolve => setTimeout(resolve, 1_100))
      const current = await webApi<Resource>(page, `/api/v1/loop-items/${id}`)
      await webApi(page, `/api/v1/loop-items/${id}`, {
        method: 'PATCH',
        body: { version: current.version, description: `Updated ${id}` },
      })
    }
    await page.reload()
    await sort.click()
    await page.getByTestId('cloud-board-sort-by-pending-rule-1-remove').click()
    await sort.click()
    const createdAsc = [issueId, high.id, urgent.id, newerHigh.id]
    for (const [mode, expected] of [
      ['priority-asc', [issueId, newerHigh.id, high.id, urgent.id]],
      ['priority-desc', [urgent.id, newerHigh.id, high.id, issueId]],
      ['created-asc', createdAsc],
      ['created-desc', [...createdAsc].reverse()],
      ['updated-asc', updatedAsc],
      ['updated-desc', [...updatedAsc].reverse()],
    ] as const) {
      await sort.click()
      await page.getByTestId('cloud-board-sort-by-pending-rule-0-mode').click()
      await page.getByTestId(`cloud-board-sort-by-pending-rule-0-mode-${mode}`).click()
      await sort.click()
      await expect(sort).toHaveAttribute('data-sort-rules', mode)
      await assertOrder('pending', [...expected])
    }
  }
)

for (const hiddenSiblings of [false, true])
  projectTest(
    `keeps three committed sibling positions through a failed snapshot refresh and recovery (hidden=${hiddenSiblings})`,
    async ({ page, scheduledProject: { path, issueId } }) => {
      const projectId = path.split('/').at(-1)!
      const create = async (title: string, securityLevel: 'open' | 'related' = 'open') => {
        const created = await webApi<Resource>(
          page,
          `/api/v1/cloud-projects/${projectId}/loop-items`,
          {
            method: 'POST',
            body: { title, priority: 'high', status: 'pending' },
          }
        )
        return securityLevel === 'related'
          ? webApi<Resource>(page, `/api/v1/loop-items/${created.id}`, {
              method: 'PATCH',
              body: { version: created.version, security_level: securityLevel },
            })
          : created
      }
      const second = await create('Recovery B')
      const third = await create('Recovery C')
      const hidden = hiddenSiblings
        ? [await create('Hidden first', 'related'), await create('Hidden second', 'related')]
        : []
      const initialIds = hiddenSiblings
        ? [issueId, hidden[0].id, second.id, hidden[1].id, third.id]
        : [issueId, second.id, third.id]
      await webApi(page, `/api/v1/cloud-projects/${projectId}/loop-items/reorder`, {
        method: 'POST',
        body: { parent_id: null, status: null, item_ids: initialIds },
      })
      try {
        if (hiddenSiblings) {
          await switchProjectAccount(page, path, REGULAR_USER.username, REGULAR_USER.password)
          expect((await webApi<{ role: string }>(page, '/api/users/me')).role).toBe('user')
          expect(
            (await webApi<{ access_role: string }>(page, `/api/v1/cloud-projects/${projectId}`))
              .access_role
          ).toBe('Developer')
        }
        await page.goto(path)
        await showAllProjectIssues(page)
        const sort = page.getByTestId('cloud-board-sort-by-pending')
        await sort.click()
        await page.getByTestId('cloud-board-sort-by-pending-manual').click()
        await sort.click()
        const cards = page
          .getByTestId('cloud-todo-column-pending')
          .locator('article[data-testid^="collaboration-issue-"]')
        const expectOrder = async (ids = [second.id, issueId, third.id]) => {
          await showAllProjectIssues(page)
          await expect(cards).toHaveCount(3)
          for (const [index, id] of ids.entries())
            await expect(cards.nth(index)).toHaveAttribute(
              'data-testid',
              `collaboration-issue-${id}`
            )
          for (const item of hidden)
            await expect(page.getByTestId(`collaboration-issue-${item.id}`)).toHaveCount(0)
        }
        await expectOrder([issueId, second.id, third.id])
        const readSnapshot = () =>
          webApi<{ items: Array<Resource & { sort_order: number }> }>(
            page,
            `/api/v1/cloud-projects/${projectId}/board-snapshot`
          )
        const initial = (await readSnapshot()).items.sort((a, b) => a.sort_order - b.sort_order)
        expect(initial.map(item => item.id)).toEqual([issueId, second.id, third.id])
        expect(initial.map(item => item.sort_order)).toEqual(hiddenSiblings ? [0, 2, 4] : [0, 1, 2])
        const snapshotUrl = `**/api/v1/cloud-projects/${projectId}/board-snapshot`
        let droppedSnapshots = 0
        await page.route(snapshotUrl, async route => {
          // Fetch from the real backend before interrupting response delivery.
          const response = await route.fetch()
          expect(response.ok()).toBe(true)
          droppedSnapshots += 1
          await route.abort('failed')
        })
        try {
          const saved = page.waitForResponse(
            response =>
              response.request().method() === 'PATCH' &&
              response.url().endsWith(`/loop-items/${issueId}`)
          )
          await dragBefore(page, 'pending', issueId, 'pending', third.id)
          const response = await saved
          expect(response.ok()).toBe(true)
          expect((await response.json()).sort_order).toBe(hiddenSiblings ? 3 : 1)
          await expect(page.getByTestId('collaboration-error')).toHaveText(/load|加载/i)
          expect(droppedSnapshots).toBeGreaterThan(0)
          await expectOrder()
        } finally {
          await page.unroute(snapshotUrl)
        }
        const snapshot = await readSnapshot()
        expect(
          snapshot.items.sort((a, b) => a.sort_order - b.sort_order).map(item => item.id)
        ).toEqual([second.id, issueId, third.id])
        await page.reload()
        await expectOrder()
        await expect(page.getByTestId('collaboration-error')).toHaveCount(0)
      } finally {
        if (hiddenSiblings)
          await switchProjectAccount(page, path, ADMIN_USER.username, ADMIN_USER.password)
      }
      if (hiddenSiblings) {
        const all = await webApi<{ items: Array<Resource & { sort_order: number }> }>(
          page,
          `/api/v1/cloud-projects/${projectId}/board-snapshot`
        )
        expect(all.items.sort((a, b) => a.sort_order - b.sort_order).map(item => item.id)).toEqual([
          hidden[0].id,
          second.id,
          hidden[1].id,
          issueId,
          third.id,
        ])
      }
    }
  )

async function switchProjectAccount(page: Page, path: string, username: string, password: string) {
  await page.goto('/settings')
  const toggle = page.getByTestId('task-sidebar').getByTestId('user-floating-menu-toggle')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await page.getByTestId('task-sidebar').getByTestId('user-floating-menu-logout').click()
  await page.waitForURL(/\/login/)
  await page.locator('input[name="user_name"]').fill(username)
  await page.locator('input[name="password"]').fill(password)
  await page.locator('button[type="submit"]').click()
  await page.waitForURL(url => !url.pathname.includes('/login'))
  await page.goto(path)
}

async function dragBefore(
  page: Page,
  sourceLane: string,
  id: string,
  lane: string,
  beforeId: string | null
) {
  const source = page
    .getByTestId(`cloud-todo-column-${sourceLane}`)
    .getByTestId(`cloud-todo-card-${id}`)
  const target = beforeId
    ? page.getByTestId(`cloud-todo-column-${lane}`).getByTestId(`collaboration-issue-${beforeId}`)
    : page.getByTestId(`cloud-todo-column-dropzone-${lane}-viewport`)
  // Resolve the actionable card after any saved-order refresh or layout change.
  await source.hover({ position: { x: 20, y: 20 } })
  const from = (await source.boundingBox())!
  await page.mouse.move(from.x + 20, from.y + 20)
  await page.mouse.down()
  try {
    await page.mouse.move(from.x + 30, from.y + 20)
    await expect(page.getByTestId('project-board-drag-overlay')).toBeVisible()
    await target.scrollIntoViewIfNeeded()
    if (!beforeId) {
      // The content can extend below the lane. Drop inside its visible tail.
      await target.evaluate(viewport => {
        viewport.scrollTop = viewport.scrollHeight
      })
    }
    const to = (await target.boundingBox())!
    await page.mouse.move(
      beforeId ? to.x + to.width / 2 : to.x + 2,
      beforeId ? to.y + 10 : to.y + to.height - 2,
      { steps: 10 }
    )
  } finally {
    await page.mouse.up()
  }
  await expect(page.getByTestId('project-board-drag-overlay')).toHaveCount(0)
}

for (const groupBy of ['priority', 'assignee', 'tag'] as const) {
  projectTest(
    `saves manual ${groupBy} lane order across statuses and reloads`,
    async ({ page, scheduledProject: { path, issueId } }) => {
      await enableLegacyBoardGrouping(page.context())
      const projectId = path.split('/').at(-1)!
      const project = await webApi<Resource & { current_user_id: number }>(
        page,
        `/api/v1/cloud-projects/${projectId}`
      )
      const create = async (
        title: string,
        extra: {
          status?: string
          priority?: string
          tags?: string[]
          assignee_user_id?: number
        } = {}
      ) => {
        const created = await webApi<Resource>(
          page,
          `/api/v1/cloud-projects/${projectId}/loop-items`,
          {
            method: 'POST',
            body: {
              title,
              priority: 'high',
              status: 'pending',
              tags: ['backend', 'shared'],
              ...extra,
            },
          }
        )
        // Creation assigns the creator by default; initialize the intended lane explicitly.
        return webApi<Resource>(page, `/api/v1/loop-items/${created.id}`, {
          method: 'PATCH',
          body: { version: created.version, assignee_user_id: extra.assignee_user_id ?? null },
        })
      }
      const first = await create('First')
      const second = await create('Second', { status: 'completed' })
      const outside = await create('Outside', {
        priority: 'low',
        tags: ['other'],
        assignee_user_id: project.current_user_id,
      })
      const snapshot = () =>
        webApi<{
          items: Array<
            Resource & {
              sort_order: number
              status: string
              tags: string[]
              assignee_user_id: number | null
            }
          >
        }>(page, `/api/v1/cloud-projects/${projectId}/board-snapshot`)
      await webApi(page, `/api/v1/cloud-projects/${projectId}/loop-items/reorder`, {
        method: 'POST',
        body: {
          parent_id: null,
          status: null,
          item_ids: [issueId, first.id, second.id, outside.id],
        },
      })
      await page.goto(path)
      await showAllProjectIssues(page)
      await page.getByTestId('cloud-board-group-by').click()
      await page.getByTestId(`cloud-board-group-option-${groupBy}`).click()
      const lane =
        groupBy === 'priority'
          ? 'priority-high'
          : groupBy === 'assignee'
            ? 'assignee-unassigned'
            : 'tag-shared'
      const sourceLane =
        groupBy === 'priority'
          ? 'priority-low'
          : groupBy === 'assignee'
            ? `assignee-${project.current_user_id}`
            : 'tag-other'
      const sort = page.getByTestId(`cloud-board-sort-by-${lane}`)
      const assertOrder = async (ids: string[]) => {
        await showAllProjectIssues(page)
        const cards = page
          .getByTestId(`cloud-todo-column-${lane}`)
          .locator('article[data-testid^="collaboration-issue-"]')
        await expect(cards).toHaveCount(ids.length)
        for (const [index, id] of ids.entries())
          await expect(cards.nth(index)).toHaveAttribute('data-testid', `collaboration-issue-${id}`)
      }
      const assertSavedMove = async (column: string, id: string) => {
        // A committed backend order can precede the board refresh and card remount.
        await expect(page.getByTestId('board-drop-feedback')).toBeVisible()
        await expect(
          page
            .getByTestId(`cloud-todo-column-${column}`)
            .getByTestId('board-drop-highlight')
            .getByTestId(`cloud-todo-card-${id}`)
        ).toBeVisible()
      }
      await expect(sort).toHaveAttribute('data-sort-rules', 'priority-desc')
      const before = await snapshot()
      await dragBefore(page, lane, second.id, lane, first.id)
      await assertOrder([first.id, second.id])
      expect(
        (await snapshot()).items.map(({ id, version, sort_order }) => ({ id, version, sort_order }))
      ).toEqual(before.items.map(({ id, version, sort_order }) => ({ id, version, sort_order })))
      await sort.click()
      await page.getByTestId(`cloud-board-sort-by-${lane}-manual`).click()
      await sort.click()
      const reorder = page.waitForResponse(
        response =>
          response.request().method() === 'PATCH' &&
          response.url().endsWith(`/loop-items/${second.id}`)
      )
      await dragBefore(page, lane, second.id, lane, first.id)
      expect((await reorder).ok()).toBe(true)
      await assertSavedMove(lane, second.id)
      await assertOrder([second.id, first.id])
      await page.reload()
      await expect(sort).toHaveAttribute('data-sort-rules', 'manual')
      await assertOrder([second.id, first.id])
      const crossReorder = page.waitForResponse(
        response =>
          response.request().method() === 'PATCH' &&
          response.url().endsWith(`/loop-items/${outside.id}`)
      )
      await dragBefore(page, sourceLane, outside.id, lane, first.id)
      expect((await crossReorder).ok()).toBe(true)
      await assertSavedMove(lane, outside.id)
      await assertOrder([second.id, outside.id, first.id])
      await page.reload()
      await assertOrder([second.id, outside.id, first.id])
      const saved = (await snapshot()).items
      expect(saved.find(item => item.id === second.id)).toMatchObject({
        status: 'completed',
        tags: ['backend', 'shared'],
        assignee_user_id: null,
      })
      expect(saved.find(item => item.id === first.id)?.status).toBe('pending')
      // Reorder through a status projection, including the blank lane tail, then
      // return to the original grouping and compare with the persisted global order.
      await page.getByTestId('cloud-board-group-by').click()
      await page.getByTestId('cloud-board-group-option-status').click()
      const pendingSort = page.getByTestId('cloud-board-sort-by-pending')
      await pendingSort.click()
      await page.getByTestId('cloud-board-sort-by-pending-manual').click()
      await pendingSort.click()
      const beforeReorder = page.waitForResponse(
        response =>
          response.request().method() === 'PATCH' &&
          response.url().endsWith(`/loop-items/${first.id}`)
      )
      await dragBefore(page, 'pending', first.id, 'pending', outside.id)
      expect((await beforeReorder).ok()).toBe(true)
      await assertSavedMove('pending', first.id)
      await expect
        .poll(async () => {
          const items = (await snapshot()).items
          return (
            items.find(item => item.id === first.id)!.sort_order <
            items.find(item => item.id === outside.id)!.sort_order
          )
        })
        .toBe(true)
      const tailReorder = page.waitForResponse(
        response =>
          response.request().method() === 'PATCH' &&
          response.url().endsWith(`/loop-items/${first.id}`)
      )
      await dragBefore(page, 'pending', first.id, 'pending', null)
      expect((await tailReorder).ok()).toBe(true)
      await assertSavedMove('pending', first.id)
      await expect
        .poll(async () => {
          const pending = (await snapshot()).items
            .filter(item => item.status === 'pending')
            .sort((a, b) => a.sort_order - b.sort_order)
          return pending.at(-1)?.id
        })
        .toBe(first.id)
      const canonical = (await snapshot()).items.sort((a, b) => a.sort_order - b.sort_order)
      expect(new Set(canonical.map(item => item.sort_order)).size).toBe(canonical.length)
      const expected = canonical
        .filter(item => [first.id, second.id, outside.id].includes(item.id))
        .map(item => item.id)
      const sharedProjectUpdates: string[] = []
      const onRequest = (request: Request) => {
        if (request.method() === 'PATCH' && request.url().endsWith(`/cloud-projects/${projectId}`))
          sharedProjectUpdates.push(request.url())
      }
      page.on('request', onRequest)
      const beforeGrouping = await webApi<Resource>(page, `/api/v1/cloud-projects/${projectId}`)
      await page.getByTestId('cloud-board-group-by').click()
      await page.getByTestId(`cloud-board-group-option-${groupBy}`).click()
      await expect(page.getByTestId('cloud-board-group-by')).toHaveAttribute('data-value', groupBy)
      await assertOrder(expected)
      page.off('request', onRequest)
      expect(sharedProjectUpdates).toEqual([])
      const afterGrouping = await webApi<Resource>(page, `/api/v1/cloud-projects/${projectId}`)
      expect(afterGrouping.version).toBe(beforeGrouping.version)
      await page.reload()
      await expect(page.getByTestId('cloud-board-group-by')).toHaveAttribute('data-value', groupBy)
      await assertOrder(expected)
    }
  )
}

projectTest(
  'keeps independent lane changes from two tabs after reload',
  async ({ page, scheduledProject: { path } }) => {
    const other = await page.context().newPage()
    try {
      await page.goto(path)
      await other.goto(path)
      const firstSort = page.getByTestId('cloud-board-sort-by-pending')
      const secondSort = other.getByTestId('cloud-board-sort-by-completed')
      await expect(firstSort).toHaveAttribute('data-sort-rules', 'priority-desc')
      await expect(secondSort).toHaveAttribute('data-sort-rules', 'priority-desc')
      await firstSort.click()
      await page.getByTestId('cloud-board-sort-by-pending-manual').click()
      await firstSort.click()
      await secondSort.click()
      await other.getByTestId('cloud-board-sort-by-completed-rule-0-mode').click()
      await other.getByTestId('cloud-board-sort-by-completed-rule-0-mode-created-asc').click()
      await secondSort.click()
      await expect(page.getByTestId('cloud-board-sort-by-completed')).toHaveAttribute(
        'data-sort-rules',
        'created-asc'
      )
      await expect(other.getByTestId('cloud-board-sort-by-pending')).toHaveAttribute(
        'data-sort-rules',
        'manual'
      )
      await page.reload()
      await other.reload()
      for (const tab of [page, other]) {
        await expect(tab.getByTestId('cloud-board-sort-by-pending')).toHaveAttribute(
          'data-sort-rules',
          'manual'
        )
        await expect(tab.getByTestId('cloud-board-sort-by-completed')).toHaveAttribute(
          'data-sort-rules',
          'created-asc'
        )
      }
    } finally {
      await other.close()
    }
  }
)

projectTest(
  'restores each account lane rules after switching users in the same browser',
  async ({ page, scheduledProject: { path } }) => {
    await page.goto(path)
    const sort = page.getByTestId('cloud-board-sort-by-pending')
    await sort.click()
    await page.getByTestId('cloud-board-sort-by-pending-manual').click()
    await sort.click()
    try {
      await switchProjectAccount(page, path, REGULAR_USER.username, REGULAR_USER.password)
      await expect(sort).toHaveAttribute('data-sort-rules', 'priority-desc')
      await sort.click()
      await page.getByTestId('cloud-board-sort-by-pending-rule-0-mode').click()
      await page.getByTestId('cloud-board-sort-by-pending-rule-0-mode-created-asc').click()
      await sort.click()
      await page.reload()
      await expect(sort).toHaveAttribute('data-sort-rules', 'created-asc')
    } finally {
      await switchProjectAccount(page, path, ADMIN_USER.username, ADMIN_USER.password)
    }
    await expect(sort).toHaveAttribute('data-sort-rules', 'manual')
  }
)

for (const view of ['calendar', 'gantt'] as const) {
  projectTest(
    `preserves ${view} through navigation, reload and Issue detail`,
    async ({ page, scheduledProject: { path, issueId, title } }) => {
      await page.goto(path)
      const card = page.getByTestId(`collaboration-issue-${issueId}`)
      await expect(card).toContainText(title)
      const snapshot = await webApi<{ items: Array<{ id: string; is_unread: boolean }> }>(
        page,
        `/api/v1/cloud-projects/${path.split('/').at(-1)}/board-snapshot`
      )
      expect(snapshot.items.find(item => item.id === issueId)?.is_unread).toBe(true)
      await expect(page.getByTestId(`cloud-todo-card-unread-${issueId}`)).toHaveCount(0)
      await expect(card).not.toHaveClass(/bg-focus\/10/)

      const handle = page.getByTestId(`cloud-todo-card-${issueId}`)
      await handle.scrollIntoViewIfNeeded()
      const box = await handle.boundingBox()
      expect(box).not.toBeNull()
      await page.mouse.move(box!.x + 20, box!.y + 20)
      await page.mouse.down()
      try {
        await page.mouse.move(box!.x + 30, box!.y + 20)
        await expect(page.getByTestId('project-board-drag-overlay')).toBeVisible()
        await expect(page.getByTestId(`cloud-todo-card-unread-${issueId}`)).toHaveCount(0)
        // Release outside the original card so cancelling cannot produce a card click.
        await page.mouse.move(box!.x + 30, box!.y - 10)
        await page.keyboard.press('Escape')
      } finally {
        await page.mouse.up()
      }
      await expect(page.getByTestId('project-board-drag-overlay')).toHaveCount(0)
      await expect(page.getByTestId('collaboration-issue-detail')).toHaveCount(0)
      await expect(page).toHaveURL(path)

      await page.getByTestId(`collaboration-${view}-tab`).click()
      await expect(page).toHaveURL(`${path}?view=${view}`)
      await expect(page.getByTestId(`collaboration-${view}`)).toBeVisible()
      await page.reload()
      await expect(page).toHaveURL(`${path}?view=${view}`)
      await expect(page.getByTestId(`collaboration-${view}`)).toBeVisible()

      await page.getByTestId(`collaboration-${view}-issue-${issueId}`).first().click()
      await expect(page).toHaveURL(`${path}/issues/${issueId}?view=${view}`)
      await expect(page.getByTestId('collaboration-issue-detail')).toBeVisible()
      await page.reload()
      await expect(page).toHaveURL(`${path}/issues/${issueId}?view=${view}`)
      await expect(page.getByTestId('collaboration-issue-detail')).toBeVisible()
      await waitForIssueDrawerToSettle(page)
      await page.getByTestId('cloud-todo-detail-close').click()
      await expect(page).toHaveURL(`${path}?view=${view}`)
      await expect(page.getByTestId(`collaboration-${view}`)).toBeVisible()
    }
  )
}

projectTest(
  'saves mixed lanes and preserves status, tags and Issues through drag and deletion',
  async ({ page, scheduledProject: { path, issueId } }) => {
    const projectId = path.split('/').at(-1)!
    const issuePath = `/api/v1/loop-items/${issueId}`
    const issue = await webApi<{ version: number }>(page, issuePath)
    await webApi(page, issuePath, {
      method: 'PATCH',
      body: { version: issue.version, status: 'completed', tags: ['shared'] },
    })
    await page.goto(path)
    const toolbar = page.getByTestId('cloud-board-toolbar')
    const actions = toolbar.getByTestId('cloud-board-view-actions')
    const viewPicker = actions.getByTestId('board-view-picker')
    await expect(viewPicker).toBeVisible()
    await expect(actions.getByTestId('cloud-board-focus-running')).toBeVisible()
    const pickerBox = await viewPicker.boundingBox()
    const searchBox = await toolbar.getByTestId('cloud-board-search').boundingBox()
    expect(pickerBox).not.toBeNull()
    expect(searchBox).not.toBeNull()
    expect(
      Math.abs(pickerBox!.y + pickerBox!.height / 2 - searchBox!.y - searchBox!.height / 2)
    ).toBeLessThanOrEqual(1)
    await page.getByTestId('board-view-picker').click()
    await page.getByTestId('board-view-new').click()
    await page.getByTestId('board-view-name').fill('Mixed regression')
    for (let index = 0; index < 4; index += 1)
      await page.getByTestId('board-view-lane-remove-0').click()
    for (const [index, tag] of [
      [1, 'alpha'],
      [2, 'beta'],
    ] as const) {
      await page.getByTestId('board-view-add-lane').click()
      await page.getByTestId(`board-view-lane-value-${index}`).click()
      await page.getByTestId(`board-view-lane-value-${index}-search`).fill(tag)
      await page.getByTestId(`board-view-lane-value-${index}-create`).click()
    }
    await page.getByTestId('board-view-add-lane').click()
    await chooseCollaborationOption(page, page.getByTestId('board-view-lane-type-3'), {
      value: 'status',
    })
    await chooseCollaborationOption(page, page.getByTestId('board-view-lane-value-3'), {
      value: 'pending',
    })
    await page.getByTestId('board-view-add-lane').click()
    await chooseCollaborationOption(page, page.getByTestId('board-view-lane-type-4'), {
      value: 'status',
    })
    await chooseCollaborationOption(page, page.getByTestId('board-view-lane-value-4'), {
      value: 'in_progress',
    })
    await page.getByTestId('board-view-set-default').check()
    await page.getByTestId('board-view-save').click()
    await expect(page.getByTestId('board-view-editor')).toHaveCount(0)
    const saved = await webApi<{
      board_views: {
        default_view_id: string
        views: Array<{ id: string; columns: Array<{ id: string }> }>
      }
    }>(page, `/api/v1/cloud-projects/${projectId}`)
    const view = saved.board_views.views[0]
    expect(saved.board_views.default_view_id).toBe(view.id)
    await expect(page.getByTestId('board-view-navigation').getByRole('button')).toHaveCount(1)
    const [done, alpha, beta, pending] = view.columns.map(column => column.id)
    const workingLane = page.getByTestId(`cloud-todo-column-${view.columns[4].id}`)
    const focusToggle = actions.getByTestId('cloud-board-focus-running')
    await expect(focusToggle).toBeVisible()
    await focusToggle.click()
    await expect(workingLane).toHaveClass(/w-\[480px\]/)
    await expect(page.getByTestId(`cloud-todo-column-${alpha}`)).toHaveClass(/w-\[292px\]/)
    await focusToggle.click()
    await expect(workingLane).toHaveClass(/w-\[292px\]/)
    await expect(page.getByTestId('collaboration-board-settings')).toHaveCount(0)
    await page.getByTestId('board-view-picker').click()
    await page.getByTestId('board-view-edit').click()
    await expect(page.getByTestId('board-view-name')).toHaveValue('Mixed regression')
    await expect(page.getByTestId('board-view-lane-value-1')).toHaveText('alpha')
    await expect(page.getByTestId('board-view-lane-value-2')).toHaveText('beta')
    await expect(page.getByTestId('board-view-set-default')).toBeChecked()
    await expect(page.getByTestId(`board-view-preview-${alpha}`)).toContainText('alpha')
    await expect(page.getByTestId('cloud-board-display-menu')).toBeVisible()
    await page.getByTestId('cloud-board-display-menu').click()
    await expect(
      page.getByTestId('board-view-editor').getByTestId('cloud-project-card-display-settings')
    ).toBeVisible()
    await page.getByTestId('cloud-project-card-display-settings').press('Escape')
    await expect(page.getByTestId('cloud-project-card-display-settings')).toHaveCount(0)
    await expect(page.getByTestId('board-view-editor')).toBeVisible()
    await page.getByTestId('board-view-lane-value-0').scrollIntoViewIfNeeded()
    for (const index of [0, 1]) {
      const field = page.getByTestId(`board-view-lane-value-${index}`)
      const arrow = field.locator('svg.lucide-chevron-down')
      const fieldBox = await field.boundingBox()
      const arrowBox = await arrow.boundingBox()
      expect(fieldBox).not.toBeNull()
      expect(arrowBox).not.toBeNull()
      expect(
        Math.abs(arrowBox!.y + arrowBox!.height / 2 - fieldBox!.y - fieldBox!.height / 2)
      ).toBeLessThanOrEqual(1)
      const rightInset = fieldBox!.x + fieldBox!.width - arrowBox!.x - arrowBox!.width
      expect(rightInset).toBeGreaterThanOrEqual(12)
      expect(rightInset).toBeLessThanOrEqual(13)
    }
    await page.getByTestId('board-view-lane-value-1').click()
    await expect(page.getByTestId('board-view-lane-value-1-search')).toHaveValue('')
    await expect(page.getByTestId('board-view-lane-value-1-option-alpha')).toHaveAttribute(
      'aria-selected',
      'true'
    )
    await expect(page.getByTestId('board-view-lane-value-1-option-beta')).toBeDisabled()
    await expect(page.getByTestId('board-view-lane-value-1-option-shared')).toBeVisible()
    const triggerBounds = await page.getByTestId('board-view-lane-value-1').boundingBox()
    const popupBounds = await page.getByTestId('board-view-lane-value-1-popover').boundingBox()
    expect(triggerBounds).not.toBeNull()
    expect(popupBounds).not.toBeNull()
    const gap = Math.min(
      Math.abs(popupBounds!.y - triggerBounds!.y - triggerBounds!.height),
      Math.abs(triggerBounds!.y - popupBounds!.y - popupBounds!.height)
    )
    expect(gap).toBeGreaterThanOrEqual(3)
    expect(gap).toBeLessThanOrEqual(5)
    await page.getByTestId('board-view-lane-value-1-search').press('Escape')
    await expect(page.getByTestId('board-view-editor')).toBeVisible()
    await expect(page.getByTestId('project-board-settings-dialog')).toHaveCount(0)
    await page.getByTestId('board-view-cancel').click()
    await page.goto(`${path}?view=manage&section=project`)
    await page.getByTestId('cloud-project-manage-tags-toggle').click()
    for (const tag of ['shared', 'alpha', 'beta'])
      await expect(page.getByTestId(`cloud-project-tag-${tag}`)).toBeVisible()
    await page.goto(path)
    await expect(page.getByTestId('board-view-picker')).toContainText('Mixed regression')
    await expect(page.getByTestId('collaboration-board').locator('p[role="status"]')).toHaveCount(0)
    const expectItem = async (status: string, tags: string[]) =>
      expect
        .poll(async () => {
          const item = await webApi<{ status: string; tags: string[] }>(page, issuePath)
          return { status: item.status, tags: item.tags }
        })
        .toEqual({ status, tags })
    const card = (lane: string) =>
      page.getByTestId(`cloud-todo-column-${lane}`).getByTestId(`cloud-todo-card-${issueId}`)
    await dragIssueToLane(page, issueId, done, alpha)
    await expectItem('completed', ['shared', 'alpha'])
    await expect(card(done)).toBeVisible()
    await expect(card(alpha)).toBeVisible()
    await expect(page.getByTestId('board-drop-feedback')).toBeVisible()
    await expect(card(alpha).getByTestId(`cloud-todo-card-status-${issueId}`)).toContainText(
      /已完成|Done|Completed/
    )
    await dragIssueToLane(page, issueId, alpha, beta)
    await expectItem('completed', ['shared', 'beta'])
    await expect(card(alpha)).toHaveCount(0)
    await dragIssueToLane(page, issueId, beta, pending)
    await expectItem('pending', ['shared', 'beta'])
    await expect(card(beta)).toBeVisible()
    await expect(card(pending)).toBeVisible()
    await dragIssueToLane(page, issueId, pending, done)
    await expectItem('completed', ['shared', 'beta'])
    await page.reload()
    await expect(page.getByTestId('board-view-picker')).toContainText('Mixed regression')
    await expect(card(done)).toBeVisible()
    await expect(card(beta)).toBeVisible()
    await page.getByTestId('board-view-picker').click()
    await page.getByTestId('board-view-edit').click()
    await page.getByTestId('board-view-delete').click()
    await page.getByTestId('board-view-delete').click()
    await expect(page.getByTestId('board-view-editor')).toHaveCount(0)
    await page.getByTestId('board-view-picker').click()
    await expect(page.getByTestId(`board-view-${view.id}`)).toHaveCount(0)
    await expect(page.getByTestId('board-view-default')).toContainText(/默认|Default/)
    await expectItem('completed', ['shared', 'beta'])
  }
)

test('keeps the legacy My Work and Run Center links and routes retired', async ({ page }) => {
  await page.goto('/collaboration/created')
  await expect(page.getByTestId('collaboration-platform-root')).toBeVisible()
  await expect(page.getByTestId('collaboration-primary-issues-created')).toHaveAttribute(
    'aria-current',
    'page'
  )
  const assigned = page.getByTestId('collaboration-primary-issues-assigned')
  await expect(assigned).toBeVisible()
  await assigned.click()
  await expect(page).toHaveURL(/\/collaboration\/assigned$/)
  await expect(page.getByTestId('personal-issues-assigned')).toBeVisible()
  await expect(page.getByTestId('collaboration-nav-my-work')).toHaveCount(0)
  await expect(page.getByTestId('collaboration-nav-runs')).toHaveCount(0)
  for (const removed of ['my-work', 'runs']) {
    await page.goto(`/collaboration/${removed}`)
    await expect(page).toHaveURL(/\/collaboration$/)
    await expect(page.getByTestId('collaboration-platform-root')).toBeVisible()
  }
})
