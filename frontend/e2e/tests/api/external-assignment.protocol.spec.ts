// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect } from '@playwright/test'
import { apiData, test } from '../../utils/project-mention-test-support'

// Only provider HTTP is simulated. The assignment journal and recipient inbox are real.
test.use({ storageState: './e2e/.auth/user.json', localIssueIndex: true })

for (const provider of ['github', 'gitlab'] as const) {
  test.describe(provider, () => {
    test.use({ taskProvider: provider })

    test('a reviewer gets one assistant wakeup each time an external Issue returns to them', async ({
      mentions,
    }) => {
      const { api, recipientApi, actor, recipient, project, issue, external } = mentions
      if (!external) throw new Error('External Issue fixture required')
      await mentions.grant('workspace', 'Developer')
      const assign = async () => {
        const result = await apiData(
          api.post<{ assignee_user_id: number }>(
            `/api/v1/cloud-projects/${project.id}/loop-items/${issue.id}/assign`,
            { version: issue.version, assignee_type: 'user', assignee_id: String(recipient.id) }
          )
        )
        expect(result.assignee_user_id).toBe(recipient.id)
      }
      const wakeups = async () => {
        const { events } = await apiData(
          recipientApi.get<{
            events: { payload: { itemId: string; assignmentId: string } }[]
          }>('/api/v1/stand-in-issue-events')
        )
        return events
          .filter(event => event.payload.itemId === issue.id)
          .map(event => event.payload.assignmentId)
      }

      await assign()
      const first = await wakeups()
      expect(first).toHaveLength(1)
      // A provider-side edit bypasses the local assignment journal.
      external.setAssignee(actor.id)
      await Promise.all([assign(), assign()])
      const returned = await wakeups()
      expect(returned).toHaveLength(2)
      expect(returned[0]).toBe(first[0])
      expect(returned[1]).toBeTruthy()
      expect(returned[1]).not.toBe(first[0])

      await assign()
      expect(await wakeups()).toEqual(returned)
    })
  })
}
