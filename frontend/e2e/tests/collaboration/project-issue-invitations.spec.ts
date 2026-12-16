// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { issueInvitationStory } from '../../utils/issue-invitation-story'
import { test } from '../../utils/project-mention-test-support'

test.describe('local Issue invitations (CP07, CP14)', () => {
  test.use({ issueSecurity: 'related', localIssueIndex: true })
  test(
    'a guest can discuss one Issue until removed without joining its project',
    issueInvitationStory
  )
})
