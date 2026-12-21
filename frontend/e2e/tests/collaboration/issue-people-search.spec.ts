// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect } from '@playwright/test'
import { REGULAR_USER } from '../../config/test-users'
import { createApiClient } from '../../utils/api-client'
import { projectTest, type Resource } from '../../utils/collaboration-project-fixture'
import { openIssueParticipants, webApi } from '../../utils/collaboration-test-support'

projectTest(
  'finds project members and outsiders by email and grants access to the selected Issue only',
  async ({ page, request, scheduledProject: { path } }) => {
    const projectPath = `/api/v1/cloud-projects/${path.split('/').at(-1)}`
    const suffix = crypto.randomUUID().slice(0, 8)
    const query = `issue-people-${suffix}`
    const accounts: number[] = []
    const createPerson = async (kind: 'outsider' | 'member') => {
      const name = `${kind}-${suffix}`
      const { id } = await webApi<{ id: number }>(page, '/api/admin/users', {
        method: 'POST',
        body: {
          user_name: name,
          email: `${query}-${kind}@example.com`,
          password: REGULAR_USER.password,
          role: 'user',
        },
      })
      accounts.push(id)
      return { id, name }
    }

    try {
      const outsider = await createPerson('outsider')
      const member = await createPerson('member')
      await webApi(page, `${projectPath}/members`, {
        method: 'POST',
        body: { user_id: member.id, role: 'Developer' },
      })
      const issue = await webApi<Resource>(page, `${projectPath}/loop-items`, {
        method: 'POST',
        body: { title: `Issue people search ${suffix}` },
      })
      const issuePath = `/api/v1/loop-items/${issue.id}`
      const guest = createApiClient(request)
      expect((await guest.login(outsider.name, REGULAR_USER.password, 1)).status).toBe(200)
      expect((await guest.get(issuePath)).status).toBe(404)

      await page.goto(`${path}/issues/${issue.id}`)
      const step = { timeout: 10_000 }
      const expectMemberFirst = async (prefix: string) => {
        const memberOption = page.getByTestId(prefix + member.id)
        const outsiderOption = page.getByTestId(prefix + outsider.id)
        await expect(outsiderOption).toContainText(/非项目成员|Outside this project/, step)
        await expect(memberOption.or(outsiderOption)).toHaveText(
          [new RegExp(member.name), new RegExp(outsider.name)],
          step
        )
        return outsiderOption
      }

      // Assign first, while both users are still eligible directory candidates.
      await page.getByTestId('cloud-todo-detail-assignee').click(step)
      await page.getByTestId('cloud-todo-detail-assignee-search').fill(query, step)
      const assignee = await expectMemberFirst('cloud-todo-detail-assignee-option-user:')
      await assignee.click(step)
      await page.getByTestId('issue-outside-assignee-cancel').click(step)
      expect((await guest.get(issuePath)).status).toBe(404)

      const participants = await openIssueParticipants(page)
      await participants.getByTestId('cloud-todo-add-collaborator').click(step)
      await page.getByTestId('cloud-todo-collaborator-select').fill(query, step)
      const participant = await expectMemberFirst('cloud-todo-collaborator-option-')
      await participant.click(step)
      await page.getByTestId('cloud-todo-confirm-collaborator').click(step)
      await page.getByTestId('issue-outside-collaborator-confirm').click(step)
      await expect
        .poll(async () => (await guest.get(issuePath)).status, {
          ...step,
          message: 'The invited participant can open the Issue',
        })
        .toBe(200)
      expect((await guest.get(projectPath)).status).toBe(404)

      await page.getByTestId('cloud-todo-detail-assignee').click(step)
      await page.getByTestId('cloud-todo-detail-assignee-search').fill(query, step)
      await assignee.click(step)
      await page.getByTestId('issue-outside-assignee-confirm').click(step)
      await expect
        .poll(async () => (await guest.get<{ assignee_user_id: number }>(issuePath)).data, {
          ...step,
          message: 'The outsider is persisted as the Issue assignee',
        })
        .toMatchObject({ assignee_user_id: outsider.id })
      expect((await guest.get(projectPath)).status).toBe(404)
    } finally {
      for (const id of accounts) {
        await webApi(page, `/api/admin/users/${id}`, { method: 'DELETE' })
      }
    }
  }
)
