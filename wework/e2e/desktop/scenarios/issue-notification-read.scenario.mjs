import assert from 'node:assert/strict'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { reloadMainWindow } from '../modules/workspace-flows.mjs'

const ACTIVE = '[data-workspace-tab-content][aria-hidden="false"]'
const BADGE = '[data-testid="wework-notifications-unread"]'
const MEMBER_NAME = `issue-read-member-${process.pid}`
const MEMBER_PASSWORD = 'issue-read-member-e2e-only'
const REPLY_DRAFT = '保留中的回复草稿-双锚点验证'

export function createDesktopScenario({ uiTimeoutMs }) {
  let backendUrl
  let ownerToken
  let project
  let issues
  let notices
  let owner
  let memberToken

  async function api(path, { method = 'GET', body, token = ownerToken, expectedStatus } = {}) {
    const response = await fetch(`${backendUrl}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      ...(body !== undefined
        ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
        : {}),
    })
    const text = await response.text()
    const ok = expectedStatus === undefined ? response.ok : response.status === expectedStatus
    assert.ok(ok, `${method} ${path}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : null
  }

  function request(path, body) {
    return api(path, body === undefined ? { method: 'GET' } : { method: 'POST', body })
  }

  async function waitForValue(load, predicate, description) {
    const deadline = Date.now() + uiTimeoutMs
    let latest
    while (Date.now() < deadline) {
      latest = await load()
      if (predicate(latest)) return latest
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail(`${description}: ${JSON.stringify(latest)}`)
  }

  async function waitForInbox(predicate) {
    return waitForValue(
      () => request('/api/v1/wework-notifications'),
      predicate,
      'Issue notification read state did not settle'
    )
  }

  return {
    requiresCloudEnvironment: true,
    async prepareCloud({ backendUrl: url, authToken }) {
      backendUrl = url
      ownerToken = authToken
      owner = await api('/api/users/me')
      await api('/api/admin/users', {
        method: 'POST',
        body: {
          user_name: MEMBER_NAME,
          password: MEMBER_PASSWORD,
          role: 'user',
          auth_source: 'password',
        },
      })
      const login = await api('/api/auth/login', {
        method: 'POST',
        body: { user_name: MEMBER_NAME, password: MEMBER_PASSWORD },
        token: null,
      })
      memberToken = login.access_token
      const workspace = await api('/api/v1/workspaces', {
        method: 'POST',
        body: { name: `Issue read ${process.pid}` },
        token: memberToken,
      })
      project = await api(`/api/v1/workspaces/${workspace.id}/projects`, {
        method: 'POST',
        token: memberToken,
        body: {
          projectKey: 'READ',
          name: 'Issue notification read',
          taskProvider: 'local',
          providerConfig: {},
          visibility: 'private',
        },
      })
      await api(`/api/v1/cloud-projects/${project.id}/members`, {
        method: 'POST',
        body: { user_id: owner.id, role: 'Developer' },
        token: memberToken,
      })
      issues = []
      notices = []
      for (const title of [
        'System notification destination',
        'Direct Issue destination',
        'Unrelated Issue',
      ]) {
        const issue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, { title })
        // Notifications must be consumed even when the Issue itself is already read.
        assert.equal(issue.is_unread, false)
        issues.push(issue)
        notices.push(
          await request('/api/v1/wework-notifications', {
            project_id: String(project.id),
            item_id: issue.id,
            title,
            body: 'Read this Issue',
            url: `wework://boards/${project.id}/issues/${issue.id}`,
          })
        )
      }
    },

    async verify(control) {
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('click', '[data-testid="wework-notifications-button"]')
      await control.command('click', '[data-testid="wework-notifications-refresh"]')
      await control.command('waitFor', BADGE, { text: '3' })
      await control.command('click', '[data-testid="wework-notifications-button"]')

      for (const [index, action] of ['activateSystemNotification', 'openWeworkScheme'].entries()) {
        await control.command(action, 'body', {
          value: `wework://boards/${project.id}/issues/${issues[index].id}`,
        })
        await control.command('waitFor', `${ACTIVE} [data-testid="cloud-task-status-event-0"]`)
        const inbox = await waitForInbox(
          value => value.items.find(item => item.id === notices[index].id)?.read_at != null
        )
        assert.equal(inbox.unread_count, 2 - index)
        assert.equal(inbox.items.find(item => item.id === notices[2].id).read_at, null)
        // No manual notification refresh: the read response must update the badge immediately.
        await control.command('waitFor', BADGE, { text: String(2 - index) })
        await control.command(
          'clickWhenEnabled',
          `${ACTIVE} [data-testid="cloud-todo-detail-close"]`
        )
        // The board stays covered until the drawer's exit animation commits.
        await control.command('waitFor', `${ACTIVE} [data-testid="collaboration-issue-detail"]`, {
          visible: false,
        })
      }
      await control.command('click', `${ACTIVE} [data-testid="cloud-todo-card-${issues[2].id}"]`)
      await control.command('waitFor', `${ACTIVE} [data-testid="cloud-task-status-event-0"]`)
      await waitForInbox(value => value.unread_count === 0)
      await control.command('waitFor', BADGE, { visible: false })

      const later = await request('/api/v1/wework-notifications', {
        project_id: String(project.id),
        item_id: issues[2].id,
        title: 'A later notification for the open Issue',
        body: 'Open the same Issue again',
        url: `wework://boards/${project.id}/issues/${issues[2].id}`,
      })
      await control.command('click', '[data-testid="wework-notifications-button"]')
      await control.command('click', '[data-testid="wework-notifications-refresh"]')
      await control.command('waitFor', BADGE, { text: '1' })
      await control.command('click', '[data-testid="wework-notifications-button"]')
      await control.command('activateSystemNotification', 'body', { value: later.url })
      await waitForInbox(value => value.items.find(item => item.id === later.id)?.read_at != null)
      await control.command('waitFor', BADGE, { visible: false })

      // The earliest long-discussion collapse occurs after 20 activities. Use a later
      // draft anchor and earlier notification anchor to exercise two windows with one thread.
      const longIssue = await api(`/api/v1/cloud-projects/${project.id}/loop-items`, {
        method: 'POST',
        token: memberToken,
        body: {
          title: 'Long unread discussion dual-anchor and explicit read',
          notify_assignee: false,
        },
      })
      const longComments = []
      for (let index = 1; index <= 24; index += 1) {
        longComments.push(
          await api(
            `/api/v1/cloud-projects/${project.id}/loop-items/${longIssue.id}/activity-comments`,
            {
              method: 'POST',
              body: { body: `Long discussion comment #${index}` },
              token: memberToken,
            }
          )
        )
      }

      // Story 1: Collapsed unread comments must remain unread; focusing a far comment via
      // notification while keeping a reply draft must unfold both anchors without losing the draft.
      const draftAnchor = longComments[3]
      const hiddenAfterBothAnchors = longComments[13]
      const deepLinkTarget = longComments[2]
      const latestComment = longComments.at(-1)
      const longActivity = `${ACTIVE} [data-testid="cloud-task-activity-${longIssue.id}"]`
      const longMarkRead = `${longActivity} [data-testid="issue-discussion-mark-read"]`
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${longIssue.id}`,
      })
      await control.command(
        'waitFor',
        `${longActivity} [data-testid="cloud-task-activity-message-${latestComment.id}"]`,
        { timeoutMs: uiTimeoutMs }
      )
      await control.command('waitFor', `${longActivity} [data-testid="issue-collapsed-activity"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', longMarkRead, { timeoutMs: uiTimeoutMs })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${longActivity} [data-testid="cloud-task-activity-message-${draftAnchor.id}"]`
          )
        ),
        0,
        'Collapsed middle comments must stay unmounted before focus or expand'
      )
      assert.equal(
        (await request(`/api/v1/loop-items/${longIssue.id}`)).is_unread,
        true,
        'Opening an Issue with collapsed unread messages must not auto-clear unread state'
      )

      // Revoke and restore the desktop user's project grant on the same unread thread.
      // The member owns the project and Issue, so the desktop user cannot retain creator access.
      const unreadBefore = await request(`/api/v1/loop-items/${longIssue.id}`)
      const firstHiddenSequence = Number(
        await control.command(
          'getAttribute',
          `${longActivity} [data-testid="issue-collapsed-activity"]`,
          { value: 'data-activity-collapsed-first-sequence' }
        )
      )
      assert.ok(firstHiddenSequence > unreadBefore.activity_read_sequence)
      await api(`/api/v1/cloud-projects/${project.id}/members/${owner.id}`, {
        method: 'DELETE',
        token: memberToken,
        expectedStatus: 204,
      })
      await api(`/api/v1/loop-items/${longIssue.id}`, { expectedStatus: 404 })
      await control.command('scrollIntoView', longMarkRead)
      await control.command('clickWhenEnabled', longMarkRead, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', `${longActivity} [role="alert"]`, { timeoutMs: uiTimeoutMs })
      assert.equal(
        Number(await control.command('getElementCount', longMarkRead)),
        1,
        'Failed explicit mark-read must keep the unread action mounted instead of clearing it'
      )
      await api(`/api/v1/cloud-projects/${project.id}/members`, {
        method: 'POST',
        token: memberToken,
        body: { user_id: owner.id, role: 'Developer' },
      })
      const unreadAfter = await request(`/api/v1/loop-items/${longIssue.id}`)
      assert.equal(
        unreadAfter.is_unread,
        true,
        'Failed explicit mark-read must preserve backend unread state'
      )
      // A previously queued automatic acknowledgement may still finish before the revoke.
      // It cannot cross the first hidden message, while explicit mark-read would.
      assert.ok(
        unreadAfter.activity_read_sequence >= unreadBefore.activity_read_sequence &&
          unreadAfter.activity_read_sequence < firstHiddenSequence,
        'Failed explicit mark-read must leave the hidden activity unread on the backend'
      )
      await reloadMainWindow(control, 'The desktop did not reconnect after restoring Issue access')
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${longIssue.id}`,
      })
      await control.command('waitFor', longMarkRead, { timeoutMs: uiTimeoutMs })

      // Focus comment #4, open reply composer and keep an unsent draft.
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${longIssue.id}/comments/${draftAnchor.id}`,
      })
      const draftCardReplyToggle = `${longActivity} [data-testid="cloud-task-activity-reply-toggle-${draftAnchor.id}"]`
      await control.command('waitFor', draftCardReplyToggle, { timeoutMs: uiTimeoutMs })
      await control.command('scrollIntoView', draftCardReplyToggle)
      await control.command('click', draftCardReplyToggle)
      const replyComposer = `${ACTIVE} [data-testid="issue-reply-composer"]`
      const replyEditor = `${replyComposer} [data-testid="cloud-task-activity-composer"]`
      await control.command('waitFor', replyEditor, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('fill', replyEditor, { value: REPLY_DRAFT })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${longActivity} [data-testid="cloud-task-activity-message-${deepLinkTarget.id}"]`
          )
        ),
        0,
        'Comment #3 must still sit before the single-anchor window of comment #4'
      )

      // Activate a notification pointing to earlier collapsed comment #3 while preserving the draft for #4.
      const commentNotice = await request('/api/v1/wework-notifications', {
        project_id: String(project.id),
        item_id: longIssue.id,
        title: 'Far collapsed comment notification',
        body: 'Jump to comment #3',
        url: `wework://boards/${project.id}/issues/${longIssue.id}/comments/${deepLinkTarget.id}`,
      })
      await control.command('activateSystemNotification', 'body', { value: commentNotice.url })
      await control.command(
        'waitFor',
        `${longActivity} [data-testid="cloud-task-activity-message-${deepLinkTarget.id}"]`,
        { visible: true, timeoutMs: uiTimeoutMs }
      )
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${longActivity} [data-testid="cloud-task-activity-message-${draftAnchor.id}"]`
          )
        ),
        1,
        'Dual-anchor unfolding must keep the reply draft target mounted alongside the notification target'
      )
      await control.command('waitFor', replyComposer, { visible: true, timeoutMs: uiTimeoutMs })
      assert.ok(
        (await control.command('getText', replyEditor)).includes(REPLY_DRAFT),
        'Notification focus to another comment must preserve the unsent reply draft'
      )

      // Two ten-row anchor windows still leave #14 before the final ten rows.
      // A single twenty-row window would mount this message.
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${longActivity} [data-testid="cloud-task-activity-message-${hiddenAfterBothAnchors.id}"]`
          )
        ),
        0,
        'Dual-anchor unfolding must leave comment #14 hidden for the explicit read test'
      )
      assert.equal((await request(`/api/v1/loop-items/${longIssue.id}`)).is_unread, true)
      // Story 2a: Explicit mark-read persists to backend and survives reload.
      await control.command('scrollIntoView', longMarkRead)
      await control.command('clickWhenEnabled', longMarkRead, { timeoutMs: uiTimeoutMs })
      await waitForValue(
        async () => Number(await control.command('getElementCount', longMarkRead)),
        count => count === 0,
        'Explicit mark-read must remove the mark-read action from the DOM'
      )
      const persistedRead = await waitForValue(
        () => request(`/api/v1/loop-items/${longIssue.id}`),
        item => item.is_unread === false,
        'Explicit mark-read must persist is_unread=false on backend'
      )
      assert.ok(
        (persistedRead.activity_read_sequence ?? 0) >= (latestComment.sequence_number ?? 1),
        'Explicit mark-read must advance activity_read_sequence through the latest comment'
      )
      await reloadMainWindow(control, 'The desktop did not reconnect after explicit mark-read')
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${longIssue.id}`,
      })
      await control.command(
        'waitFor',
        `${longActivity} [data-testid="cloud-task-activity-message-${latestComment.id}"]`,
        { timeoutMs: uiTimeoutMs }
      )
      assert.equal(
        Number(await control.command('getElementCount', longMarkRead)),
        0,
        'Explicit mark-read must remain cleared after reloading the window'
      )
    },
  }
}
