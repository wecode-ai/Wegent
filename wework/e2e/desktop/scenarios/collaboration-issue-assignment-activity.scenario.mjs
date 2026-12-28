import assert from 'node:assert/strict'
import { verifyCommentAssignment } from '../modules/comment-assignment.mjs'
import { verifyIssueCommentWorkflow } from '../modules/issue-comment-workflow.mjs'
import { setAssignmentNotification } from '../modules/issue-save-notification-flows.mjs'
import { verifyAssignmentActivityReceipts } from '../modules/assignment-activity-receipts.mjs'
import {
  verifyIssueIdCopy,
  verifyIssueWebLink,
  verifyLocalIssueHasNoWebLink,
} from '../modules/issue-web-link.mjs'

import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { createLocalCollaborationProject, reloadMainWindow } from '../modules/workspace-flows.mjs'
import { selectCollaborationProjectView } from '../modules/collaboration-project-navigation.mjs'
import { until } from '../modules/plugin-regression-fixture.mjs'
import { openIssueSection } from '../modules/issue-linked-tasks.mjs'
import { waitForBoardValue } from '../modules/collaboration-board-flows.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const PROJECT_NAME = '负责人分配动态验收'
const ISSUE_TITLE = '每次分配都必须出现在动态中'
const COMMENT = '转派之前保留的讨论，用于核对动态顺序'
const MEMBER_NAME = `desktop-e2e-assignment-member-${process.pid}`
const MEMBER_PASSWORD = 'desktop-e2e-assignment-member-password'
const LOCAL_PROJECT = `本地分配动态-${process.pid}`
const LOCAL_ISSUE = '本地项目分配动态必须保留'

const scoped = selector => `${CONTENT} ${selector}`
const list = scoped('[data-testid="cloud-task-activity-list"]')
const history = scoped('[data-testid="issue-history"]')
const assignmentEvent = index => `${history} [data-testid="cloud-task-assignment-event-${index}"]`

/** Real cloud persistence and Electron UI, without starting an AI execution. */
export function createDesktopScenario({ captureScreenshot, uiTimeoutMs, workbenchReadyTimeoutMs }) {
  let backendUrl
  let ownerToken
  let memberToken
  let owner
  let member
  let project
  let issue
  let commentId

  async function request(path, options = {}, token = ownerToken, expectedStatus) {
    const response = await fetch(`${backendUrl}${path}`, {
      ...options,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
        ...options.headers,
      },
    })
    const text = await response.text()
    assert.equal(
      expectedStatus === undefined ? response.ok : response.status === expectedStatus,
      true,
      `${path}: HTTP ${response.status}: ${text}`
    )
    return text ? JSON.parse(text) : null
  }

  async function openIssue(control) {
    await control.command('openWeworkScheme', 'body', {
      value: `wework://boards/${project.id}/issues/${issue.id}`,
    })
    const title = scoped('[data-testid="cloud-todo-detail-title"]')
    await control.command('waitFor', title, { timeoutMs: uiTimeoutMs })
    assert.equal(await control.command('getValue', title), ISSUE_TITLE)
    await control.command('waitFor', history, { timeoutMs: uiTimeoutMs })
    const historyToggle = `${history} [data-testid="issue-history-toggle"]`
    if (Number(await control.command('getElementCount', historyToggle)) > 0) {
      await openIssueSection(control, historyToggle)
    }
    await control.command('waitFor', `${history} [data-testid="cloud-task-status-event-0"]`)
  }

  async function verifyAssignments(control, expected, actor = owner.user_name) {
    await control.command('waitFor', assignmentEvent(expected.length - 1), {
      timeoutMs: uiTimeoutMs,
    })
    const toggle = `${history} [data-testid="issue-history-toggle"]`
    if (Number(await control.command('getElementCount', toggle)) === 1) {
      await openIssueSection(control, toggle)
    }
    for (let index = 0; index < expected.length; index += 1) {
      const { name, action } = expected[index]
      await control.command('waitFor', assignmentEvent(index), {
        text: name,
        timeoutMs: uiTimeoutMs,
      })
      const text = await control.command('getText', assignmentEvent(index))
      if (actor) assert.ok(text.includes(actor), `Assignment ${index} has no actor: ${text}`)
      assert.ok(text.includes(action), `Assignment ${index} has the wrong action: ${text}`)
    }
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          `${history} [data-testid^="cloud-task-assignment-event-"]`
        )
      ),
      expected.length,
      'The activity must render each saved assignment exactly once'
    )
  }

  async function changeAssignee(control, userId, historyLength, notify = true) {
    await control.command('click', scoped('[data-testid="cloud-todo-detail-assignee"]'))
    await setAssignmentNotification(control, notify)
    const target = userId ? `user:${userId}` : 'empty'
    await control.command('click', `[data-testid="cloud-todo-detail-assignee-option-${target}"]`)
    assert.equal(
      Number(
        await control.command('getElementCount', '[data-testid="wework-assignment-notify-confirm"]')
      ),
      0,
      'Assignee selection must save directly without a notification confirmation dialog'
    )
    await control.command('waitFor', assignmentEvent(historyLength - 1), {
      timeoutMs: uiTimeoutMs,
    })
    issue = await request(`/api/v1/loop-items/${issue.id}`)
    assert.equal(String(issue.assignee_user_id ?? ''), String(userId ?? ''))
    assert.equal(issue.assignment_history.length, historyLength)
  }

  async function verifyTimeline(control) {
    const order = JSON.parse(await control.command('getTestIdOrder', history))
    const newestFirst = [
      'cloud-task-assignment-event-3',
      'cloud-task-assignment-event-2',
      'cloud-task-assignment-event-1',
      'cloud-task-status-event-1',
      'cloud-task-assignment-event-0',
    ]
    assert.deepEqual(
      order.filter(id => newestFirst.includes(id)),
      newestFirst
    )
    const discussion = JSON.parse(await control.command('getTestIdOrder', list))
    assert.ok(discussion.includes(`cloud-task-activity-card-${commentId}`))
    assert.ok(!discussion.some(id => newestFirst.includes(id)))
    await control.command(
      'waitFor',
      scoped(`[data-testid="cloud-task-activity-${issue.id}"] > header`),
      { text: '共 1 条', timeoutMs: uiTimeoutMs }
    )
  }

  async function verifyCommentTypingKeepsReadingPosition(control) {
    const viewport = scoped('[data-testid="cloud-todo-detail-scroll"]')
    const composer = scoped('.task-detail-comment-bar')
    const editor = `${composer} [data-testid="cloud-task-activity-composer"][contenteditable="true"]`
    const close = scoped('[data-testid="cloud-todo-detail-close"]')
    const metrics = async () => JSON.parse(await control.command('getElementMetrics', viewport))[0]
    const padding = () =>
      control.command('getComputedStyleValue', viewport, { value: 'scroll-padding-bottom' })
    const previousSize = await control.command('setMainWindowSize', 'body', {
      value: JSON.stringify({ width: 900, height: 560 }),
    })
    try {
      await control.command('waitFor', editor, { visible: true })
      await until(
        metrics,
        value => value.scrollHeight - value.clientHeight > 100,
        'The Issue must have enough history to scroll while writing a comment'
      )
      await control.command('focusMainWindow', 'body')
      await control.command('focus', close)
      await control.command('scrollToRatioAsUser', viewport, { value: '0.25' })
      assert.equal(
        await control.command('getComputedStyleValue', composer, { value: 'position' }),
        'sticky'
      )
      assert.ok(Number.parseFloat(await padding()) > 0)
      await control.command('focus', editor)
      await control.command('waitFor', `${editor}:focus`)
      assert.equal(await padding(), '0px')
      const before = await metrics()
      assert.ok(before.scrollHeight - before.clientHeight - before.scrollTop > 50)
      let draft = ''
      for (const key of ['A', 'B', 'C']) {
        draft += key
        await control.command('pressWindowKey', editor, { key })
        await until(
          () => control.command('getValue', editor),
          value => value === draft,
          'The native keystroke must reach the Issue comment draft'
        )
        const after = await metrics()
        assert.ok(
          Math.abs(after.scrollTop - before.scrollTop) <= 1,
          `Writing a comment must preserve the reading position: ${JSON.stringify({ before, after })}`
        )
      }
      await control.command('fill', editor, { value: '' })
      await control.command('focus', close)
      assert.ok(Number.parseFloat(await padding()) > 0)
    } finally {
      await control.command('setMainWindowSize', 'body', { value: previousSize })
    }
  }

  async function verifyScheduleDatePersistence(control) {
    const trigger = scoped('[data-testid="cloud-todo-detail-start-date-trigger"]')
    const startInput = '[data-testid="cloud-todo-detail-start-date"]'
    const dueInput = '[data-testid="cloud-todo-detail-due-date"]'
    const clearButton = '[data-testid="cloud-todo-detail-start-date-clear"]'
    const readSchedule = async () => {
      const current = await request(`/api/v1/loop-items/${issue.id}`)
      return [current.start_at ? current.start_at.slice(0, 10) : null, current.due_at ? current.due_at.slice(0, 10) : null]
    }
    await control.command('clickWhenEnabled', trigger, { timeoutMs: uiTimeoutMs })
    await control.command('waitFor', startInput, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('waitFor', dueInput, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('fill', startInput, { value: '2026-12-15' })
    await control.command('fill', dueInput, { value: '2026-12-20' })
    await waitForBoardValue(
      readSchedule,
      ['2026-12-15', '2026-12-20'],
      'Date range input must persist both start_at and due_at to backend',
      uiTimeoutMs
    )
    // Clearing mid-edit without committing must restore the saved value instead of saving empty.
    await control.command('focusMainWindow', 'body')
    await control.command('fill', dueInput, { value: '' })
    await control.command('focus', startInput)
    await waitForBoardValue(
      () => control.command('getValue', dueInput),
      '2026-12-20',
      'Blurring a transiently emptied date field must restore the persisted date',
      uiTimeoutMs
    )
    assert.deepEqual(
      await readSchedule(),
      ['2026-12-15', '2026-12-20'],
      'Transiently clearing a date input mid-edit must not clear the persisted backend date'
    )
    // Explicit clear action must clear both persisted dates.
    await control.command('clickWhenEnabled', clearButton, { timeoutMs: uiTimeoutMs })
    await waitForBoardValue(
      readSchedule,
      [null, null],
      'Explicit clear must persist cleared start_at and due_at to backend',
      uiTimeoutMs
    )
    await control.command('press', startInput, { key: 'Escape' })
  }

  async function verifyLocalProject(control) {
    await control.command('click', scoped('[data-testid="cloud-todo-detail-close"]'))
    await createLocalCollaborationProject(control, CONTENT, LOCAL_PROJECT)
    await selectCollaborationProjectView(control, CONTENT, 'board')
    await control.command('click', scoped('[data-testid="collaboration-empty-project-create"]'))
    await control.command('fill', scoped('[data-testid="cloud-todo-title"]'), {
      value: LOCAL_ISSUE,
    })
    await control.command('click', scoped('[data-testid="cloud-todo-create-assignee"]'))
    const ownerOption = '[data-testid^="cloud-todo-create-assignee-option-user:"]'
    await control.command('waitFor', ownerOption, { timeoutMs: uiTimeoutMs })
    const localOwner = (await control.command('getText', ownerOption)).trim()
    assert.ok(localOwner, 'The local project did not expose its human owner')
    await control.command('click', ownerOption)
    await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-create-confirm"]'), {
      timeoutMs: uiTimeoutMs,
    })
    const title = scoped('[data-testid="cloud-todo-detail-title"]')
    await control.command('waitFor', title, { timeoutMs: uiTimeoutMs })
    assert.equal(await control.command('getValue', title), LOCAL_ISSUE)
    const expected = [{ name: localOwner, action: '指派' }]
    await verifyAssignments(control, expected, null)
    await verifyAssignmentActivityReceipts(control, '本人已读')

    const receipts = scoped(
      '[data-testid="issue-assignment-receipts"] [data-testid^="issue-assignment-receipt-"]'
    )
    const received = await control.command('getAttribute', receipts, { value: 'data-testid' })
    assert.ok(received, 'The local owner must have an initial assignment receipt')
    await control.command('click', scoped('[data-testid="cloud-todo-detail-assignee"]'))
    await control.command('waitFor', '[data-testid="cloud-todo-detail-assignee-redeliver"]', {
      text: localOwner,
    })
    await control.command('click', '[data-testid="cloud-todo-detail-assignee-redeliver"]')
    expected.push({ name: localOwner, action: '重新投递' })
    await verifyAssignments(control, expected, null)
    await control.command('waitFor', `${receipts}:not([data-testid="${received}"])`)
    await verifyAssignmentActivityReceipts(control, '本人已读')

    await control.command('click', scoped('[data-testid="cloud-todo-detail-assignee"]'))
    await control.command('click', '[data-testid="cloud-todo-detail-assignee-option-empty"]')
    await control.command('waitFor', scoped('[data-testid="cloud-todo-save"]'), {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
    expected.push({ name: '未指派', action: '取消指派' })
    await verifyAssignments(control, expected, null)
    await verifyAssignmentActivityReceipts(control, null)
    const activityId = await control.command(
      'getAttribute',
      scoped('section[data-testid^="cloud-task-activity-"]'),
      { value: 'data-testid' }
    )
    assert.ok(activityId?.startsWith('cloud-task-activity-'))
    const localIssueId = activityId.slice('cloud-task-activity-'.length)
    await control.command('click', scoped('[data-testid="cloud-todo-detail-close"]'))
    await reloadMainWindow(control, 'The desktop did not reconnect after local assignment reload')
    const card = scoped(`[data-testid="cloud-todo-card-${localIssueId}"]`)
    await control.command('waitFor', card, { text: LOCAL_ISSUE, timeoutMs: uiTimeoutMs })
    await control.command('click', card)
    await control.command('waitFor', title, { timeoutMs: uiTimeoutMs })
    assert.equal(await control.command('getValue', title), LOCAL_ISSUE)
    await verifyAssignments(control, expected, null)
    await captureScreenshot(control, 'assignment-activity-02-local-persisted.png', CONTENT)
    await verifyLocalIssueHasNoWebLink(control)
    await verifyIssueIdCopy(control, localIssueId)
    await verifyAssignmentActivityReceipts(control, null)
  }

  return {
    requiresCloudEnvironment: true,

    async prepareCloud(cloud) {
      backendUrl = cloud.backendUrl
      ownerToken = cloud.authToken
      owner = await request('/api/users/me')
      member = await request('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          user_name: MEMBER_NAME,
          password: MEMBER_PASSWORD,
          role: 'user',
          auth_source: 'password',
        }),
      })
      const login = await request(
        '/api/auth/login',
        {
          method: 'POST',
          body: JSON.stringify({ user_name: MEMBER_NAME, password: MEMBER_PASSWORD }),
        },
        null
      )
      memberToken = login.access_token
      const workspace = await request('/api/v1/workspaces', {
        method: 'POST',
        body: JSON.stringify({ name: `${PROJECT_NAME}-${process.pid}` }),
      })
      project = await request(`/api/v1/workspaces/${workspace.id}/projects`, {
        method: 'POST',
        body: JSON.stringify({
          projectKey: 'ASSIGNACT',
          name: PROJECT_NAME,
          taskProvider: 'local',
          providerConfig: {},
          visibility: 'private',
        }),
      })
      await request(`/api/v1/cloud-projects/${project.id}/members`, {
        method: 'POST',
        body: JSON.stringify({ user_id: member.id, role: 'Developer' }),
      })
      issue = await request(`/api/v1/cloud-projects/${project.id}/loop-items`, {
        method: 'POST',
        body: JSON.stringify({ title: ISSUE_TITLE, notify_assignee: false }),
      })
      // Creation defaults to the current human owner and records that assignment.
      assert.equal(String(issue.assignee_user_id), String(owner.id))
      assert.equal(issue.assignment_history.length, 1)
      assert.equal(issue.assignment_history[0].action, 'assign')
      assert.equal(issue.status_history.length, 1)
    },

    async verify(control) {
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('openWeworkScheme', 'body', {
        value: 'wework://boards/' + project.id,
      })
      await control.command('waitFor', scoped(`[data-testid="cloud-todo-card-${issue.id}"]`), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', scoped('[data-testid="project-open-web-link"]'), {
        timeoutMs: uiTimeoutMs,
      })
      await openIssue(control)
      await control.command('waitFor', scoped('[data-testid="issue-open-web-link"]'), {
        timeoutMs: uiTimeoutMs,
      })
      const expected = [{ name: owner.user_name, action: '指派' }]
      await verifyAssignments(control, expected)
      await verifyAssignmentActivityReceipts(control, '本人已读')

      const comment = await request(
        `/api/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`,
        { method: 'POST', body: JSON.stringify({ body: COMMENT }) }
      )
      commentId = comment.id
      assert.ok(commentId, 'The backend did not persist the timeline comment')
      await control.command(
        'waitFor',
        scoped(`[data-testid="cloud-task-activity-message-${commentId}"]`),
        { text: COMMENT, timeoutMs: uiTimeoutMs }
      )

      // Status and assignment records appear in history, beside the discussion.
      issue = await request(`/api/v1/loop-items/${issue.id}`)
      issue = await request(`/api/v1/loop-items/${issue.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ version: issue.version, status: 'in_progress' }),
      })
      await control.command('waitFor', scoped('[data-testid="cloud-task-status-event-1"]'), {
        text: '进行中',
        timeoutMs: uiTimeoutMs,
      })

      const previousNotifications = await request('/api/v1/wework-notifications', {}, memberToken)
      await changeAssignee(control, member.id, 2, false)
      expected.push({ name: member.user_name, action: '转派' })
      await verifyAssignments(control, expected)
      await verifyAssignmentActivityReceipts(control, '未读')
      const notifications = await request('/api/v1/wework-notifications', {}, memberToken)
      assert.deepEqual(
        notifications.items.map(notification => notification.id).sort(),
        previousNotifications.items.map(notification => notification.id).sort(),
        'Choosing Do not notify must still record activity without sending an assignment notification'
      )

      await changeAssignee(control, null, 3)
      expected.push({ name: '未指派', action: '取消指派' })
      await verifyAssignments(control, expected)
      await verifyAssignmentActivityReceipts(control, null)

      await changeAssignee(control, owner.id, 4)
      expected.push({ name: owner.user_name, action: '转派' })
      await verifyAssignments(control, expected)
      await verifyAssignmentActivityReceipts(control, '本人已读')
      await verifyTimeline(control)
      const savedHistory = issue.assignment_history

      await reloadMainWindow(control, 'The desktop did not reconnect after assignment reload')
      await openIssue(control)
      await verifyAssignments(control, expected)
      await verifyAssignmentActivityReceipts(control, '本人已读')
      await verifyTimeline(control)
      const persisted = await request(`/api/v1/loop-items/${issue.id}`)
      assert.deepEqual(persisted.assignment_history, savedHistory)
      assert.equal(String(persisted.assignee_user_id), String(owner.id))
      assert.deepEqual(await request(`/api/v1/loop-items/${issue.id}/tasks`), [])
      await captureScreenshot(control, 'assignment-activity-01-cloud-persisted.png', CONTENT)
      await verifyScheduleDatePersistence(control)
      await verifyCommentTypingKeepsReadingPosition(control)
      await verifyIssueIdCopy(control, issue.id)
      await verifyIssueWebLink(control, { request, project, issue })
      await verifyCommentAssignment(control, {
        request,
        project,
        projectChat: { backendUrl, authToken: ownerToken, projectId: project.id },
        owner,
        member,
        uiTimeoutMs,
        memberRequest: (path, expectedStatus) => request(path, {}, memberToken, expectedStatus),
      })
      await verifyIssueCommentWorkflow(control, { request, project, member, uiTimeoutMs })
      await verifyLocalProject(control)
    },

    diagnostics() {
      return { issueId: issue?.id, projectId: project?.id }
    },
  }
}
