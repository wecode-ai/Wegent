import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { waitForNavigationFocus } from '../modules/collaboration-project-navigation.mjs'
import { readProjectChatMessages } from '../modules/project-chat-snapshot.mjs'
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
  let longIssue
  let longComments
  let progressIssue
  let progressMessages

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

  async function unassignFixture(issue, token) {
    const updated = await api('/api/v1/loop-items/' + issue.id, {
      method: 'PATCH',
      token,
      body: { version: issue.version, assignee_user_id: null, notify_assignee: false },
    })
    assert.equal(updated.assignee_user_id, null, 'Discussion-only fixture must be unassigned')
    return updated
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

  return {
    requiresCloudEnvironment: true,
    async prepareCloud({ backendUrl: url, authToken, executeDatabase }) {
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
      // Prepare the shared discussion before the reader joins the private project.
      // This avoids 24 live activity broadcasts and inbox refreshes during verification.
      // The earliest long-discussion collapse occurs after 20 activities. Use a later
      // draft anchor and earlier notification anchor to exercise two windows with one thread.
      longIssue = await api(`/api/v1/cloud-projects/${project.id}/loop-items`, {
        method: 'POST',
        token: memberToken,
        body: {
          title: 'Long unread discussion dual-anchor and explicit read',
          notify_assignee: false,
        },
      })
      longIssue = await unassignFixture(longIssue, memberToken)
      longComments = []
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

      // Historical progress is a persisted fixture; the desktop subscription and
      // every acknowledgement below use the real Backend, including its read cursor.
      progressIssue = await api(`/api/v1/cloud-projects/${project.id}/loop-items`, {
        method: 'POST',
        token: memberToken,
        body: { title: 'Collapsed agent progress read cursor', notify_assignee: false },
      })
      progressIssue = await unassignFixture(progressIssue, memberToken)
      const progressIds = [1, 2, 3].map(index => `read-progress-${process.pid}-${index}`)
      for (const [index, id] of progressIds.entries()) {
        await executeDatabase(
          'INSERT INTO project_chat_messages (message_id, client_message_id, project_id, task_id, sender_type, sender_id, sender_name, message_type, content, metadata, runtime_activity_key, status) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)',
          [
            id,
            id,
            String(project.id),
            progressIssue.id,
            'agent',
            'read-progress-agent',
            'Progress reviewer',
            'agent_status',
            `Checked step ${index + 1}`,
            '{}',
            createHash('sha256')
              .update('message\0' + id)
              .digest('hex'),
            'completed',
          ]
        )
      }

      await api(`/api/v1/cloud-projects/${project.id}/members`, {
        method: 'POST',
        body: { user_id: owner.id, role: 'Developer' },
        token: memberToken,
      })
      const history = await readProjectChatMessages(
        { backendUrl, authToken: ownerToken, projectId: String(project.id) },
        progressIssue.id,
        uiTimeoutMs
      )
      progressMessages = history.filter(message => progressIds.includes(message.messageId))
      assert.equal(
        progressMessages.length,
        3,
        'Progress fixture must be persisted and returned by the real Backend'
      )
      issues = []
      notices = []
      for (const title of [
        'System notification destination',
        'Direct Issue destination',
        'Unrelated Issue',
      ]) {
        let issue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, { title })
        // Only the board-card destination needs an assignment. The two deep-link
        // destinations test inbox reads, independent of assignment receipt tracking.
        if (issues.length < 2) issue = await unassignFixture(issue, ownerToken)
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
      // The initial feed subscription loads the pre-created notifications.
      await control.command('waitFor', BADGE, { text: '3' })

      for (const [index, action] of ['activateSystemNotification', 'openWeworkScheme'].entries()) {
        await control.command(action, 'body', {
          value: `wework://boards/${project.id}/issues/${issues[index].id}`,
        })
        await control.command('waitFor', `${ACTIVE} [data-testid="cloud-task-status-event-0"]`)
        // Wait for the real read response to update the badge before sampling persistence.
        await control.command('waitFor', BADGE, { text: String(2 - index) })
        const inbox = await request('/api/v1/wework-notifications')
        assert.ok(inbox.items.find(item => item.id === notices[index].id)?.read_at)
        assert.equal(inbox.unread_count, 2 - index)
        assert.equal(inbox.items.find(item => item.id === notices[2].id).read_at, null)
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
      await control.command('waitFor', BADGE, { visible: false })
      assert.equal((await request('/api/v1/wework-notifications')).unread_count, 0)

      const later = await request('/api/v1/wework-notifications', {
        project_id: String(project.id),
        item_id: issues[2].id,
        title: 'A later notification for the open Issue',
        body: 'Open the same Issue again',
        url: `wework://boards/${project.id}/issues/${issues[2].id}`,
      })
      // Notification creation refreshes the mounted inbox through its real event stream.
      await control.command('waitFor', BADGE, { text: '1' })
      await control.command('activateSystemNotification', 'body', { value: later.url })
      await control.command('waitFor', BADGE, { visible: false })
      assert.ok(
        (await request('/api/v1/wework-notifications')).items.find(item => item.id === later.id)
          ?.read_at
      )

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
      const unreadBefore = await request(`/api/v1/loop-items/${longIssue.id}`)
      assert.equal(
        unreadBefore.is_unread,
        true,
        'Opening an Issue with collapsed unread messages must not auto-clear unread state'
      )

      // Revoke and restore the desktop user's project grant on the same unread thread.
      // The member owns the project and Issue, so the desktop user cannot retain creator access.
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
      // The restored grant already permits this open discussion to receive a
      // comment deep link. Focus #4 without another drawer close and reopen.
      // Focus comment #4, open reply composer and keep an unsent draft.
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${longIssue.id}/comments/${draftAnchor.id}`,
      })
      const draftCardReplyToggle = `${longActivity} [data-testid="cloud-task-activity-reply-toggle-${draftAnchor.id}"]`
      await control.command('waitFor', draftCardReplyToggle, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', longMarkRead, { timeoutMs: uiTimeoutMs })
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
      const persistedRead = await request(`/api/v1/loop-items/${longIssue.id}`)
      assert.equal(
        persistedRead.is_unread,
        false,
        'Explicit mark-read must persist is_unread=false on backend'
      )
      assert.ok(
        (persistedRead.activity_read_sequence ?? 0) >= (latestComment.sequence_number ?? 1),
        'Explicit mark-read must advance activity_read_sequence through the latest comment'
      )
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${progressIssue.id}`,
      })
      const progressActivity = `${ACTIVE} [data-testid="cloud-task-activity-${progressIssue.id}"]`
      // The controller pins the first unread progress message as the unread anchor.
      // The two following messages must still form an unread collapsed group.
      const progressTrigger = `${progressActivity} [data-testid="issue-agent-progress-trigger-${progressMessages[1].messageId}"]`
      const progressMarkRead = `${progressActivity} [data-testid="issue-discussion-mark-read"]`
      const first = progressMessages[1].sequenceNumber
      const last = progressMessages.at(-1).sequenceNumber
      const lastRow = `${progressActivity} [data-activity-sequence="${last}"]`
      await control.command(
        'waitFor',
        `${progressTrigger}[data-activity-collapsed-last-sequence="${last}"]`,
        { visible: true }
      )
      await control.command('waitFor', progressMarkRead)
      assert.equal(Number(await control.command('getElementCount', lastRow)), 0)
      const collapsed = await request(`/api/v1/loop-items/${progressIssue.id}`)
      assert.equal(collapsed.is_unread, true)
      assert.ok(
        collapsed.activity_read_sequence < first,
        'Collapsed progress must not advance the Backend read cursor'
      )
      await control.command('clickWhenEnabled', progressTrigger)
      await control.command('waitFor', lastRow)
      await control.command('scrollIntoViewAsUser', lastRow)
      await control.command('waitFor', lastRow, { visible: true })
      await waitForValue(
        async () => Number(await control.command('getElementCount', progressMarkRead)),
        count => count === 0,
        'Expanded progress must persist read acknowledgement before removing the action'
      )
      const expanded = await request(`/api/v1/loop-items/${progressIssue.id}`)
      assert.ok(
        expanded.activity_read_sequence >= last,
        'Visible expanded progress must advance the Backend cursor'
      )
      assert.equal(expanded.is_unread, false)

      // Reconnect only once, after both discussion stories, and reopen the
      // long thread to verify its previously persisted read state.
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
      const mentions = `${longActivity} [data-testid="issue-discussion-mentions"]`
      await control.command('clickWhenEnabled', mentions)
      await control.command('waitFor', `${mentions}[data-checked]`)

      // A Developer can remove their own post without removing another member's reply.
      const issue = issues[0]
      const path = `/api/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`
      const post = await request(path, { body: 'Withdraw my comment' })
      const interleaved = await request(path, { body: 'A separate discussion' })
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${issue.id}`,
      })
      const activity = `${ACTIVE} [data-testid="cloud-task-activity-${issue.id}"]`
      const all = `${activity} [data-testid="issue-discussion-all"]`
      const unread = `${activity} [data-testid="issue-discussion-unread"]`
      await control.command('waitFor', `${all}[data-checked]`)

      // Receive the reply while filtered so opening the Issue can't mark it read first.
      await control.command('clickWhenEnabled', unread)
      await control.command('waitFor', `${unread}[data-checked]`)
      const reply = await api(path, {
        method: 'POST',
        token: memberToken,
        body: { body: 'Keep my response', reply_to_comment_id: post.id },
      })
      await api(`${path}/${reply.id}`, { method: 'DELETE', expectedStatus: 403 })
      const quote = `${ACTIVE} [data-testid="issue-discussion-quote-${reply.id}"]`
      const returnToReply = `${activity} [data-testid="issue-discussion-return-${post.id}"]`
      await control.command('waitFor', quote, { text: 'Withdraw my comment' })
      await control.command('clickWhenEnabled', quote)
      await waitForNavigationFocus(control, returnToReply)
      await control.command('clickWhenEnabled', returnToReply)
      await control.command('waitFor', `${unread}[data-checked]`)
      await waitForNavigationFocus(control, quote)
      assert.equal((await request(`/api/v1/loop-items/${issue.id}`)).is_unread, true)
      await control.command('clickWhenEnabled', all)
      await control.command('waitFor', `${all}[data-checked]`)
      await control.command('waitFor', quote, {
        text: 'Withdraw my comment',
        timeoutMs: uiTimeoutMs,
      })
      const order = JSON.parse(await control.command('getTestIdOrder', ACTIVE))
      const ids = [reply, interleaved, post].map(item => `cloud-task-activity-card-${item.id}`)
      assert.deepEqual(
        order.filter(id => ids.includes(id)),
        ids,
        'Latest reply must precede the intervening comment and its original post'
      )
      const remove = `${ACTIVE} [data-testid="issue-comment-delete-${post.id}"]`
      const click = selector =>
        control.command('clickWhenEnabled', selector, { timeoutMs: uiTimeoutMs })
      await click(remove)
      await click('[data-testid="issue-comment-delete-cancel"]')
      assert.ok((await request(path)).some(item => item.id === post.id))
      await click(remove)
      await click('[data-testid="issue-comment-delete-confirm"]')
      await waitForValue(
        () => control.command('getElementCount', remove),
        count => Number(count) === 0,
        'Confirmed comment deletion must update the discussion'
      )
      assert.equal(
        Number(await control.command('getElementCount', quote)),
        0,
        'Deleted text must leave the quote'
      )
      const remaining = await request(path)
      assert.ok(!remaining.some(item => item.id === post.id))
      assert.ok(remaining.some(item => item.id === reply.id))
      const response = `${ACTIVE} [data-testid="cloud-task-activity-message-${reply.id}"]`
      await control.command('waitFor', response, { timeoutMs: uiTimeoutMs })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${ACTIVE} [data-testid="issue-comment-delete-${reply.id}"]`
          )
        ),
        0
      )

      // The project owner can moderate another member's comment.
      const link = 'https://github.com/example/issue-discussion/pull/42'
      const hasBadge = async () =>
        (await request(`/api/v1/loop-items/${issue.id}`)).badges.some(badge => badge.url === link)
      const moderated = await request(path, { body: `Moderate this comment ${link}` })
      assert.equal(await hasBadge(), true, 'The link must be indexed before moderation')
      await api(`${path}/${moderated.id}`, { method: 'DELETE', token: memberToken })
      assert.ok(!(await request(path)).some(item => item.id === moderated.id))
      assert.equal(await hasBadge(), false, 'Deleting the only link must remove its badge')
    },
  }
}
