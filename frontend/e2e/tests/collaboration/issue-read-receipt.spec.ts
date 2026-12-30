// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { expect } from '@playwright/test'
import { apiData, test } from '../../utils/project-mention-test-support'

test('saves the Issue while activity receipts are offline and catches up when connectivity returns', async ({
  page,
  mentions,
}) => {
  const path = `/api/v1/loop-items/${mentions.issue.id}`
  const detail = `${mentions.projectPath}/issues/${mentions.issue.id}`
  const receipts = `**${path}/read`
  let receiptsOffline = true
  await page.route(receipts, route =>
    receiptsOffline ? route.abort('connectionreset') : route.continue()
  )
  await page.goto(detail)
  const edit = page.getByTestId('issue-description-edit')
  await edit.click()
  const description = 'Persist this edit while the read receipt is offline'
  await page.getByTestId('cloud-todo-detail-description').fill(description)

  // Deliver a live message after subscription so its sequence exceeds the initial cursor.
  const comments = page.getByTestId('collaboration-comments')
  await expect(comments).toBeVisible()
  await expect(comments.getByRole('status')).toBeHidden()
  const failure = page.waitForEvent('requestfailed', {
    predicate: request => new URL(request.url()).pathname === path + '/read',
    timeout: 10_000,
  })
  const message = await mentions.chat().send({
    projectId: mentions.project.id,
    taskId: mentions.issue.id,
    clientMessageId: crypto.randomUUID(),
    text: 'Visible activity during edit',
  })
  await page.getByTestId(`collaboration-chat-card-${message.messageId}`).scrollIntoViewIfNeeded()
  await failure

  const saveError = page.getByText(/保存失败，请重试|Could not save\. Try again\./)
  await expect(saveError).toHaveCount(0)
  await page.getByTestId('cloud-todo-save').click()
  const persisted = () =>
    apiData(mentions.api.get<{ description: string; activity_read_sequence: number }>(path))
  await expect
    .poll(async () => (await persisted()).description, {
      message: 'edited description persisted while receipts were offline',
      timeout: 10_000,
    })
    .toBe(description)
  await expect(saveError).toHaveCount(0)
  receiptsOffline = false
  await expect
    .poll(
      async () => {
        await comments.dispatchEvent('scroll')
        return (await persisted()).activity_read_sequence
      },
      {
        message: 'visible activity receipt persisted after connectivity returned',
        timeout: 10_000,
      }
    )
    .toBeGreaterThanOrEqual(message.sequenceNumber)
  await page.reload()
  await expect(page.getByText(description, { exact: true })).toBeVisible()
})
