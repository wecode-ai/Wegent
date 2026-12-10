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
  let memberToken
  let owner
  let member
  let project
  let memberProject
  let issues
  let notices
  let longIssue
  let longComments
  let failReadIssue

  async function request(path, options = {}, token = ownerToken, expectedStatus) {
    const isPlainBody =
      options &&
      typeof options === 'object' &&
      !('method' in options) &&
      !('body' in options) &&
      !('headers' in options)
    const method = isPlainBody ? 'POST' : (options.method ?? 'GET')
    const body = isPlainBody
      ? JSON.stringify(options)
      : options.body !== undefined
        ? typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body)
        : undefined
    const response = await fetch(`${backendUrl}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
        ...(!isPlainBody && options.headers ? options.headers : {}),
      },
      ...(body !== undefined ? { body } : {}),
    })
    const text = await response.text()
    const ok = expectedStatus === undefined ? response.ok : response.status === expectedStatus
    assert.ok(ok, `${method} ${path}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : null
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
      owner = await request('/api/users/me')
      member = await request('/api/admin/users', {
        method: 'POST',
        body: {
          user_name: MEMBER_NAME,
          password: MEMBER_PASSWORD,
          role: 'user',
          auth_source: 'password',
        },
      })
      const login = await request(
        '/api/auth/login',
        {
          method: 'POST',
          body: { user_name: MEMBER_NAME, password: MEMBER_PASSWORD },
        },
        null
      )
      memberToken = login.access_token

      const workspace = await request('/api/v1/workspaces', { name: `Issue read ${process.pid}` })
      project = await request(`/api/v1/workspaces/${workspace.id}/projects`, {
        projectKey: 'READ',
        name: 'Issue notification read',
        taskProvider: 'local',
        providerConfig: {},
        visibility: 'private',
      })
      await request(`/api/v1/cloud-projects/${project.id}/members`, {
        method: 'POST',
        body: { user_id: member.id, role: 'Developer' },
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

      // Seed a 36-comment unread thread so middle comments collapse (indices 2..25).
      longIssue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, {
        title: 'Long unread discussion dual-anchor and explicit read',
        notify_assignee: false,
      })
      longComments = []
      for (let index = 1; index <= 36; index += 1) {
        const posted = await request(
          `/api/v1/cloud-projects/${project.id}/loop-items/${longIssue.id}/activity-comments`,
          { method: 'POST', body: { body: `Long discussion comment #${index}` } },
          memberToken
        )
        longComments.push(posted)
      }

      // Seed a member-owned private project Issue so revoking membership causes a real 404 on /read.
      const memberWorkspace = await request(
        '/api/v1/workspaces',
        { method: 'POST', body: { name: `Member read failure ${process.pid}` } },
        memberToken
      )
      memberProject = await request(
        `/api/v1/workspaces/${memberWorkspace.id}/projects`,
        {
          method: 'POST',
          body: {
            projectKey: 'READFAIL',
            name: 'Read failure project',
            taskProvider: 'local',
            providerConfig: {},
            visibility: 'private',
          },
        },
        memberToken
      )
      await request(
        `/api/v1/cloud-projects/${memberProject.id}/members`,
        { method: 'POST', body: { user_id: owner.id, role: 'Developer' } },
        memberToken
      )
      failReadIssue = await request(
        `/api/v1/cloud-projects/${memberProject.id}/loop-items`,
        { method: 'POST', body: { title: 'Explicit read failure preserves unread' } },
        memberToken
      )
      for (let index = 1; index <= 24; index += 1) {
        await request(
          `/api/v1/cloud-projects/${memberProject.id}/loop-items/${failReadIssue.id}/activity-comments`,
          { method: 'POST', body: { body: `Failure thread comment #${index}` } },
          memberToken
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

      // Story 1: Collapsed unread comments must remain unread; focusing a far comment via
      // notification while keeping a reply draft must unfold both anchors without losing the draft.
      const draftAnchor = longComments[2]
      const deepLinkTarget = longComments[24]
      const latestComment = longComments[35]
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

      // Focus comment #3, open reply composer and keep an unsent draft.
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
        'Comment #25 must still sit outside the single-anchor window of comment #3'
      )

      // Activate a notification pointing to far-away comment #25 while preserving the draft for #3.
      const commentNotice = await request('/api/v1/wework-notifications', {
        project_id: String(project.id),
        item_id: longIssue.id,
        title: 'Far collapsed comment notification',
        body: 'Jump to comment #25',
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

      // Story 2b: When explicit mark-read fails (real 404 after access revocation), surface alert
      // and preserve the unread state instead of optimistically clearing it.
      const failActivity = `${ACTIVE} [data-testid="cloud-task-activity-${failReadIssue.id}"]`
      const failMarkRead = `${failActivity} [data-testid="issue-discussion-mark-read"]`
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${memberProject.id}/issues/${failReadIssue.id}`,
      })
      await control.command('waitFor', `${failActivity} [data-testid="issue-collapsed-activity"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', failMarkRead, { timeoutMs: uiTimeoutMs })
      await request(
        `/api/v1/cloud-projects/${memberProject.id}/members/${owner.id}`,
        { method: 'DELETE' },
        memberToken,
        204
      )
      await control.command('scrollIntoView', failMarkRead)
      await control.command('clickWhenEnabled', failMarkRead, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', `${failActivity} [role="alert"]`, {
        timeoutMs: uiTimeoutMs,
      })
      assert.equal(
        Number(await control.command('getElementCount', failMarkRead)),
        1,
        'Failed explicit mark-read must keep the unread action mounted instead of clearing it'
      )
    },
  }
}
