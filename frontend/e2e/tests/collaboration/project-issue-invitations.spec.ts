// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { issueInvitationStory } from '../../utils/issue-invitation-story'
import { expect } from '@playwright/test'
import { apiData, test } from '../../utils/project-mention-test-support'

test.describe('local Issue invitations (CP07, CP14)', () => {
  test.use({ issueSecurity: 'related', localIssueIndex: true })
  test(
    'a guest can discuss one Issue until removed without joining its project',
    issueInvitationStory
  )
})

test('removing a member revokes incidental delivery access but keeps an explicit Issue invitation (CP14, CP17)', async ({
  mentions,
}) => {
  const { api, recipientApi: member, workspace, project, issue, recipient } = mentions
  await mentions.grant('workspace', 'Developer')
  const projectPath = `/api/v1/cloud-projects/${project.id}`
  const sibling = await apiData(
    api.post<{ id: string }>(`${projectPath}/loop-items`, { title: 'Independent invitation' })
  )
  const automatic = `/api/v1/loop-items/${issue.id}`
  const invited = `/api/v1/loop-items/${sibling.id}`
  for (const path of [automatic, invited]) {
    const draft = await apiData(
      member.post<{ id: string }>(`${path}/deliveries`, {
        title: 'Daily reconciliation',
        markdown: 'Checked the receipts and discrepancies.',
      })
    )
    expect(await apiData(member.post(`/api/v1/deliveries/${draft.id}/finalize`, {}))).toMatchObject(
      {
        status: 'delivered',
      }
    )
    expect((await member.get(`${path}/deliveries`)).status).toBe(200)
  }
  await apiData(api.post(`${invited}/collaborators`, { user_id: recipient.id }))
  expect(
    (await api.delete(`/api/v1/workspaces/${workspace.id}/members/${recipient.id}`)).status
  ).toBe(204)
  for (const path of [projectPath, automatic, `${automatic}/deliveries`]) {
    expect((await member.get(path)).status).toBe(404)
    expect((await api.get(path)).status).toBe(200)
  }
  expect(await apiData(member.get(invited))).toMatchObject({
    invited_only: true,
    permissions: { execute: false },
  })
  expect((await member.get(`${invited}/deliveries`)).status).toBe(200)
  expect((await api.delete(`${invited}/collaborators/${recipient.id}`)).status).toBe(204)
  expect((await member.get(`${invited}/deliveries`)).status).toBe(404)
})
