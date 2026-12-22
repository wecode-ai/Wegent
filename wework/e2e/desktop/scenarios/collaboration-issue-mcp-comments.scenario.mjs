import assert from 'node:assert/strict'

import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'
import { createPersonalIssueAccessRegression } from '../modules/personal-issue-access.mjs'
import { startRealObjectStorage } from '../modules/real-object-storage.mjs'
import { verifyCollaborationBatchTools } from '../modules/collaboration-batch-tools.mjs'
import {
  verifyCollaborationDeliveryTools,
  verifyCollaborationExecutorTools,
  verifyCollaborationSpaceTools,
} from '../modules/collaboration-space-tools.mjs'
import { createExecutorBatchToolsRegression } from '../modules/collaboration-executor-batch-tools.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const REPORT = 'PR review regression: this report must be visible in the Issue activity.'
const PR_LINK = 'https://github.com/wecode-ai/Wegent/pull/3933'
const RECIPIENT_NAME = 'mcp-comment-reviewer'

/** Exercise the real MCP, persistence, Socket.IO and Issue activity UI together. */
export async function createDesktopScenario({
  resultDir,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
  modelResponseTimeoutMs,
}) {
  const storage = await startRealObjectStorage(resultDir, workbenchReadyTimeoutMs)
  const personalAccess = createPersonalIssueAccessRegression({
    uiTimeoutMs,
    modelResponseTimeoutMs,
    additionalTools: createExecutorBatchToolsRegression({ uiTimeoutMs }),
  })
  let backendUrl
  let authToken
  let project
  let issue
  let recipient
  let recipientToken
  let cloudEnvironment
  let requestId = 0

  async function request(path, options = {}) {
    const response = await fetch(`${backendUrl}${path}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
        ...options.headers,
      },
    })
    const text = await response.text()
    assert.equal(response.ok, true, `${path}: HTTP ${response.status}: ${text}`)
    return text ? JSON.parse(text) : null
  }

  async function callTool(name, args) {
    const response = await request('/mcp/wework-space/sse', {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: ++requestId,
        method: 'tools/call',
        params: {
          name,
          arguments: { space_id: String(project.id), item_id: issue.id, ...args },
        },
      }),
    })
    assert.ok(!response.error, `MCP ${name}: ${JSON.stringify(response.error)}`)
    assert.ok(!response.result.isError, `MCP ${name}: ${JSON.stringify(response.result)}`)
    return JSON.parse(response.result.content.find(block => block.type === 'text').text)
  }

  async function openIssue(control) {
    await control.command('openWeworkScheme', 'body', {
      value: `wework://boards/${project.id}/issues/${issue.id}`,
    })
    await control.command('waitFor', `${CONTENT} [data-testid="cloud-todo-detail-title"]`, {
      timeoutMs: uiTimeoutMs,
    })
  }

  async function assertMentionNotification(comment) {
    const inbox = await request('/api/v1/wework-notifications', {
      headers: { Authorization: `Bearer ${recipientToken}` },
    })
    const notifications = inbox.items.filter(item => item.payload?.commentId === comment.id)
    assert.equal(notifications.length, 1, 'MCP mention must create exactly one inbox notification')
    assert.equal(notifications[0].kind, 'mention')
    assert.equal(notifications[0].payload.projectId, String(project.id))
    assert.equal(notifications[0].payload.itemId, issue.id)
    assert.equal(
      notifications[0].url,
      `wework://boards/${project.id}/issues/${issue.id}/comments/${comment.id}`
    )
  }

  return {
    requiresCloudEnvironment: true,
    backendEnv: { ...storage.backendEnv, DELIVERY_MAX_ASSET_SIZE_MB: '1' },
    handleHttp: personalAccess.handleHttp,
    cleanup: storage.stop,
    setCloudEnvironment(environment) {
      cloudEnvironment = environment
    },

    async prepareCloud(cloud) {
      backendUrl = cloud.backendUrl
      authToken = cloud.authToken
      const workspace = await request('/api/v1/workspaces', {
        method: 'POST',
        body: JSON.stringify({ name: `Issue MCP comments ${process.pid}` }),
      })
      recipient = await request('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          user_name: RECIPIENT_NAME,
          password: 'mcp-mention-e2e-password',
          role: 'user',
          auth_source: 'password',
        }),
      })
      const login = await request('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ user_name: RECIPIENT_NAME, password: 'mcp-mention-e2e-password' }),
      })
      recipientToken = login.access_token
      await request(`/api/v1/workspaces/${workspace.id}/members`, {
        method: 'POST',
        body: JSON.stringify({ user_id: recipient.id, role: 'Viewer' }),
      })
      project = await request(`/api/v1/workspaces/${workspace.id}/projects`, {
        method: 'POST',
        body: JSON.stringify({
          projectKey: 'MCPREVIEW',
          name: 'PR review MCP comments',
          taskProvider: 'local',
          providerConfig: {},
          visibility: 'private',
        }),
      })
      issue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, {
        method: 'POST',
        body: JSON.stringify({ title: 'MCP review reports appear in Issue activity' }),
      })
      await personalAccess.prepare(cloud, project, issue)
      await verifyCollaborationBatchTools({ request, project })
      await verifyCollaborationSpaceTools({
        cloud,
        project,
        issue,
        recipient,
        recipientToken,
      })
    },

    async verify(control) {
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await openIssue(control)

      // Tool success and an ID alone do not prove the Issue can display the report.
      const mention = { type: 'user', id: String(recipient.id), label: RECIPIENT_NAME }
      const reportBody = `@${RECIPIENT_NAME} ${REPORT}`
      const written = await callTool('add_board_item_comment', {
        body: reportBody,
        mentions: [mention, mention],
      })
      assert.ok(written.id, `MCP did not return a persisted comment ID: ${JSON.stringify(written)}`)
      assert.deepEqual(written.mentions, [mention, mention])
      await assertMentionNotification(written)
      console.log(`[e2e] MCP add_board_item_comment succeeded: comment_id=${written.id}`)
      const reportSelector = `${CONTENT} [data-testid="cloud-task-activity-message-${written.id}"]`
      await control.command('waitFor', reportSelector, { text: REPORT })

      await reloadMainWindow(control, 'The desktop did not reconnect after the comment reload')
      await openIssue(control)
      await control.command('waitFor', reportSelector, { text: REPORT })
      assert.equal(Number(await control.command('getElementCount', reportSelector)), 1)
      await assertMentionNotification(written)

      // The native Executor uses this REST write path for the same MCP tool.
      const native = await request(
        `/api/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`,
        {
          method: 'POST',
          body: JSON.stringify({ body: `@${RECIPIENT_NAME} ${PR_LINK}`, mentions: [mention] }),
        }
      )
      await assertMentionNotification(native)
      await control.command(
        'waitFor',
        `${CONTENT} [data-testid="cloud-task-activity-message-${native.id}"]`,
        { text: PR_LINK }
      )
      const comments = await callTool('list_board_item_comments', {})
      assert.ok(
        comments.some(
          comment =>
            comment.id === written.id &&
            comment.body === reportBody &&
            comment.mentions.some(value => value.id === String(recipient.id))
        )
      )
      assert.ok(
        comments.some(comment => comment.id === native.id && comment.body.includes(PR_LINK))
      )
      const plain = await callTool('add_board_item_comment', {
        body: `@${RECIPIENT_NAME} plain text`,
      })
      const inbox = await request('/api/v1/wework-notifications', {
        headers: { Authorization: `Bearer ${recipientToken}` },
      })
      assert.equal(
        inbox.items.filter(item => item.payload?.commentId === plain.id).length,
        0,
        'Unstructured @name text must not create a mention notification'
      )

      const other = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, {
        method: 'POST',
        body: JSON.stringify({ title: 'Other Issue must not contain the review' }),
      })
      const unrelated = await callTool('list_board_item_comments', { item_id: other.id })
      assert.deepEqual(unrelated, [], 'Comment history leaked across Issues')
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${CONTENT} [data-testid="collaboration-error"], ${CONTENT} [data-testid="collaboration-navigation-error"]`
          )
        ),
        0,
        'Issue comments passed while collaboration displayed a loading error'
      )
      console.log(`[e2e] Issue comment assertions completed at ${new Date().toISOString()}`)
      await personalAccess.verify(control)
      await verifyCollaborationExecutorTools({
        cloud: cloudEnvironment,
        project,
        issue,
      })
      await verifyCollaborationDeliveryTools({
        cloud: cloudEnvironment,
        project,
        issue,
        recipient,
        resultDir,
      })
    },
  }
}
