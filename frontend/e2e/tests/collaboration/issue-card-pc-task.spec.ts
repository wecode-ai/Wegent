// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect } from '@playwright/test'
import type { DeviceListResponse } from '../../../src/apis/devices'
import { projectTest, type Resource } from '../../utils/collaboration-project-fixture'
import { showAllProjectIssues, webApi } from '../../utils/collaboration-test-support'

projectTest(
  'opens Issue details from a board card with PC-only task progress',
  async ({ page, scheduledProject: { path, issueId } }) => {
    const { items } = await webApi<DeviceListResponse>(page, '/api/devices')
    const device = items.find(item => item.device_type === 'app')
    expect(device, 'Expected a registered App device for the task binding').toBeDefined()

    const issuePath = `/api/v1/loop-items/${issueId}`
    await webApi(page, `${issuePath}/tasks`, {
      method: 'POST',
      body: { deviceId: device!.device_id, taskId: crypto.randomUUID() },
    })
    await webApi(page, issuePath, {
      method: 'PATCH',
      body: { version: (await webApi<Resource>(page, issuePath)).version, status: 'in_review' },
    })

    await page.goto(path)
    await showAllProjectIssues(page)
    const card = page.getByTestId(`collaboration-issue-${issueId}`)
    await expect(card.getByTestId('runtime-device-access')).toContainText(/PC App/i, {
      timeout: 10_000,
    })
    await card.getByTestId(`cloud-todo-card-${issueId}`).click()
    await expect(page).toHaveURL(`${path}/issues/${issueId}`, { timeout: 5_000 })
    await expect(page.getByTestId('collaboration-comments')).toBeVisible({ timeout: 5_000 })
  }
)
