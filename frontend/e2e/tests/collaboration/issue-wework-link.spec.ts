// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { expect } from '@playwright/test'
import { projectTest } from '../../utils/collaboration-project-fixture'

projectTest(
  'opens the selected Issue link and requests the Wework download when no client handles it',
  async ({ context, scheduledProject: { path, issueId } }) => {
    // Keep the fixture page on Wegent for authenticated project cleanup.
    const page = await context.newPage()
    await page.goto(`${path}/issues/${encodeURIComponent(issueId)}`)
    await expect(page.getByTestId('issue-copy-web-link')).toBeVisible()
    await expect(page.getByTestId('project-copy-web-link')).toBeAttached()
    await expect(page.getByTestId('project-open-in-wework')).toHaveAttribute(
      'href',
      'wework://boards/' + path.split('/').at(-1)
    )
    const link = page.getByTestId('issue-open-in-wework')
    await expect(link).toBeVisible({ timeout: 10_000 })
    await expect(link).toHaveAttribute(
      'href',
      `wework://boards/${path.split('/').at(-1)}/issues/${encodeURIComponent(issueId)}`
    )
    // CI Chromium has no OS handler for wework://.
    const download = page.waitForRequest(
      request =>
        request.isNavigationRequest() &&
        request.url() === 'https://github.com/wecode-ai/Wegent/releases/latest',
      { timeout: 10_000 }
    )
    await Promise.all([download, link.click({ noWaitAfter: true })])
  }
)
