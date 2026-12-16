// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect } from '@playwright/test'
import { openIssueParticipants } from '../../utils/collaboration-test-support'
import { apiData, test } from '../../utils/project-mention-test-support'

// The native story uses the browser. Provider stories use the existing external
// HTTP protocol fixture and real Wegent accounts, storage, authorization and chat.
for (const provider of ['local', 'gitlab', 'github'] as const) {
  test.describe(`${provider} Issue invitations (CP07, CP14)`, () => {
    test.use({ taskProvider: provider, localIssueIndex: true, issueSecurity: 'related' })

    test('a guest can discuss one Issue until removed without joining its project', async ({
      mentions,
      page,
    }) => {
      const { api, recipientApi: guest, project, issue, recipient } = mentions
      const projectPath = `/api/v1/cloud-projects/${project.id}`
      const path = `/api/v1/loop-items/${issue.id}`
      const participants = `${path}/collaborators`
      const sibling =
        provider === 'local'
          ? await apiData(
              api.post<{ id: string }>(`${projectPath}/loop-items`, { title: 'Private sibling' })
            )
          : { id: `${project.project_key}-2` }
      expect((await guest.get(path)).status).toBe(404)

      if (provider === 'local') {
        await page.goto(`${mentions.projectPath}/issues/${issue.id}`)
        const step = { timeout: 10000 }
        const picker = await openIssueParticipants(page)
        await picker.getByTestId('cloud-todo-add-collaborator').click(step)
        await page.getByTestId('cloud-todo-collaborator-select').fill(recipient.user_name, step)
        await page.getByTestId(`cloud-todo-collaborator-option-${recipient.id}`).click(step)
        await page.getByTestId('cloud-todo-confirm-collaborator').click(step)
        const added = page.waitForResponse(
          response =>
            response.url().includes(participants) && response.request().method() === 'POST',
          step
        )
        await page.getByTestId('issue-outside-collaborator-confirm').click(step)
        expect((await added).ok()).toBe(true)
      } else {
        await apiData(api.post(participants, { user_id: recipient.id }))
      }

      expect(await apiData(guest.get(path))).toMatchObject({
        id: issue.id,
        invited_only: true,
        can_edit: true,
        permissions: { execute: false },
      })
      const participating = '/api/v1/cloud-work-items/my-work?scope=participating'
      const list = () => apiData(guest.get<{ items: { id: string }[] }>(participating))
      expect((await list()).items.map(item => item.id)).toContain(issue.id)
      expect((await guest.get(projectPath)).status).toBe(404)
      expect((await guest.get(`/api/v1/loop-items/${sibling.id}`)).status).toBe(404)
      const message = await mentions.chat('recipient').send({
        projectId: project.id,
        taskId: issue.id,
        clientMessageId: crypto.randomUUID(),
        text: 'Guest feedback on this Issue only',
      })
      expect((await mentions.messages(issue.id)).map(row => row.messageId)).toContain(
        message.messageId
      )

      expect((await api.delete(`${participants}/${recipient.id}`)).status).toBe(204)
      expect((await guest.get(path)).status).toBe(404)
      expect((await guest.get(participants)).status).toBe(404)
      expect((await list()).items.map(item => item.id)).not.toContain(issue.id)
      expect(
        (await guest.get(`${projectPath}/loop-items/${issue.id}/activity-comments`)).status
      ).toBe(404)
    })
  })
}
