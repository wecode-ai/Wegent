// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect } from '@playwright/test'
import { issueInvitationStory } from '../../utils/issue-invitation-story'
import { apiData, test } from '../../utils/project-mention-test-support'

// Only the upstream provider HTTP boundary is simulated in this API integration suite.
test.use({ storageState: './e2e/.auth/user.json' })
for (const provider of ['gitlab', 'github'] as const) {
  test.describe(`${provider} Issue invitation protocol (CP07, CP14)`, () => {
    test.use({
      taskProvider: provider,
      providerIssueCount: 2,
      localIssueIndex: true,
      issueSecurity: 'related',
    })
    test(
      'a guest can discuss one Issue until removed without joining its project',
      issueInvitationStory
    )
    test('a Viewer can comment on a related-only Issue during an explicit invitation', async ({
      mentions,
    }) => {
      const { api, recipientApi: viewer, project, issue, recipient } = mentions
      const participants = `/api/v1/loop-items/${issue.id}/collaborators`
      const comments = `/api/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`
      await mentions.grant('workspace', 'Viewer')
      expect((await viewer.get(comments)).status).toBe(404)
      await apiData(api.post(participants, { user_id: recipient.id }))
      await apiData(
        viewer.post(comments, {
          body: 'Feedback as an invited Viewer',
          client_message_id: crypto.randomUUID(),
        })
      )
      expect((await viewer.get(comments)).status).toBe(200)
      expect((await api.delete(`${participants}/${recipient.id}`)).status).toBe(204)
      expect((await viewer.get(comments)).status).toBe(404)
    })
  })
}
