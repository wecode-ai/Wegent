import {
  prepareIssueActors,
  enableIssueDevice,
  verifyRecipientStory,
} from '../modules/agent-recipient-ui.mjs'
import { sharingSteps } from '../modules/agent-sharing-story.mjs'
import { verifyMobileTaskNotifications } from '../modules/mobile-task-notifications.mjs'
import { openIssueLinkedTasks, openIssueSection } from '../modules/issue-linked-tasks.mjs'
import { verifyLocalProjectMigration } from '../modules/local-project-migration.mjs'
import {
  closeIssueCollaborators,
  openIssueCollaborators,
  verifyIndependentIssueDraft,
  verifyAgentLedIssue,
  verifyCatalogDelegation,
  verifyDelegationSettings,
  verifyIssueConflictRecovery,
  verifyNewIssueLayout,
  verifyIssueDeviceLayout,
  verifyIssueAssociationRecovery,
  chooseIssueProperty,
  verifyEnglishLinkedIssueLayout,
  pressFocusedIssueKey,
} from '../modules/independent-issue-draft.mjs'
import assert from 'node:assert/strict'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { join } from 'node:path'
import { verifyProjectFieldFocus } from '../modules/project-create-focus-indicator.mjs'
import { waitForBoardValue } from '../modules/collaboration-board-flows.mjs'
import { verifySidebarPageTab } from '../modules/sidebar-page-tabs.mjs'
import { verifyIssueCreator } from '../modules/collaboration-issue-detail-ui.mjs'
import {
  selectHomeStatus,
  verifyPersonalHomeComposerToggle,
  verifyPersonalHomeStickyToolbar,
} from '../modules/collaboration-personal-home.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  verifyIssueChildMode,
  verifyIssueSendModes,
  verifyUnsentCommentRetention,
} from '../modules/issue-comment-workflow.mjs'
import {
  inCollaborationSidebar,
  revealCollaborationSidebarElement,
} from '../modules/workspace-flows.mjs'

// Stories: start a private Issue without a project, invite a colleague, revoke access,
// find work through the three lists, restore/delete, and associate a real project.
export function createDesktopScenario({
  captureScreenshot,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
  resultDir,
  verifyPublishedAgent,
}) {
  let deviceEnvironment
  let cloud,
    owner,
    participant,
    participantToken,
    outsiderToken,
    actors,
    project,
    issue,
    sibling,
    homeIssue,
    completedChild,
    homeProjectIssue,
    agent,
    group
  const title = `Independent Issue ${process.pid}`
  const sidebar = id => inCollaborationSidebar(`[data-testid="${id}"]`)
  async function request(
    path,
    method = 'GET',
    body,
    token = cloud.authToken,
    expected = 200,
    format = 'json'
  ) {
    const response = await fetch(`${cloud.backendUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    assert.equal(response.status, expected, `${method} ${path}: ${response.status} ${text}`)
    return format === 'text' ? text : text ? JSON.parse(text) : null
  }
  async function click(control, id) {
    const target = `[data-testid="${id}"]`
    await control.command('scrollIntoView', target)
    await control.command('clickWhenEnabled', target, { timeoutMs: uiTimeoutMs })
  }
  async function navigate(control, id) {
    const target = sidebar(id)
    await revealCollaborationSidebarElement(control, target)
    await control.command('clickWhenEnabled', target, { timeoutMs: uiTimeoutMs })
  }
  const wait = (control, selector, options = {}) =>
    control.command('waitFor', selector, { timeoutMs: uiTimeoutMs, ...options })
  return {
    requiresCloudEnvironment: true,
    setCloudEnvironment(value) {
      deviceEnvironment = value
    },
    async prepareCloud(environment) {
      cloud = environment
      await request('/api/admin/setup-complete', 'POST')
      actors = await prepareIssueActors(request, cloud)
      const { leader } = actors
      ;({ participant, participantToken, outsiderToken, project, agent, owner } = actors)
      group = await request(
        `/api/v1/workspaces/${project.workspace_id}/collaboration-groups`,
        'POST',
        {
          name: 'Issue invitation group',
          leader,
          members: [leader, { kind: 'human', id: String(owner.id) }],
        },
        cloud.authToken,
        201
      )
      sibling = await request(
        '/api/v1/loop-items',
        'POST',
        {
          project_id: project.id,
          issue: { title: 'Narrow list retains a readable title', notify_assignee: false },
        },
        cloud.authToken,
        201
      )
      homeIssue = await request(
        '/api/v1/loop-items',
        'POST',
        {
          issue: {
            title: 'Independent Issue in the home workspace',
            description: 'Open from the same list as project Issues.',
            status: 'pending',
            priority: 'medium',
            assignee_id: owner.id,
            participants: [],
            archived: false,
            due_at: null,
          },
        },
        cloud.authToken,
        201
      )
      assert.ok(
        Math.abs(Date.parse(homeIssue.created_at + 'Z') - Date.now()) < 60_000,
        'The shared storage writer must preserve the personal Issue timestamp convention'
      )
      homeProjectIssue = await request(
        `/api/v1/cloud-projects/${project.id}/loop-items`,
        'POST',
        {
          title: 'Project Issue in the home workspace',
          assignee_user_id: owner.id,
          notify_assignee: false,
        },
        cloud.authToken,
        201
      )
      completedChild = await request('/api/v1/personal-issues', 'POST', {
        parent_id: homeIssue.id,
        title: 'Completed sibling report',
        status: 'completed',
      })
      const homeDetail = await request(`/api/v1/loop-items/${homeIssue.id}`)
      assert.ok(
        Math.abs(Date.parse(homeDetail.created_at) - Date.parse(homeProjectIssue.created_at)) <
          60_000,
        `Issues created together must use the same clock: personal ${homeDetail.created_at}, project ${homeProjectIssue.created_at}`
      )
    },
    async verify(control) {
      await ensureExperimentalFeaturesEnabled(control)
      await wait(control, '[data-testid="workspace-tab-select-fixed-board"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      const sharingDevice = await enableIssueDevice(
        control,
        deviceEnvironment,
        wait,
        captureScreenshot,
        workbenchReadyTimeoutMs
      )
      // Establish a fifth cloud Agent before opening discovery, independent of default provisioning.
      const deviceAgent = await actors.createDeviceAgent(sharingDevice)
      await click(control, 'workspace-tab-select-fixed-board')
      const steps = sharingSteps(control, { click, wait, captureScreenshot })
      await verifyCatalogDelegation(control, {
        agent,
        project,
        click,
        navigate,
        sidebar,
        wait,
        sharing: {
          ...actors.offers,
          ...steps,
          deviceOnlyAgent: deviceAgent.id,
          modelOnlyAgent: actors.recipientStory.supplied,
          device: String(sharingDevice.id),
          uiTimeoutMs,
          participant,
          participantToken,
          outsiderToken,
          request,
        },
      })
      await verifyRecipientStory(control, {
        project,
        story: actors.recipientStory,
        deviceEnvironment,
        request,
        click,
        wait,
        capture: steps.capture,
      })
      await verifyPublishedAgent?.(control, deviceEnvironment, sharingDevice, {
        group: actors.offers.group,
        participant,
      })
      await navigate(control, 'collaboration-primary-home')
      await wait(
        control,
        `${sidebar('collaboration-primary-home')}[aria-current="page"]:not([aria-expanded])`
      )
      const homeList = '[data-testid="personal-home-items-region"]'
      for (const scope of ['assigned', 'participating', 'created']) {
        await wait(
          control,
          `${homeList} [data-testid="personal-home-scope-${scope}"][aria-pressed="${scope === 'assigned'}"]`,
          { visible: true }
        )
      }
      const selectHomeScope = async scope => {
        await click(control, `personal-home-scope-${scope}`)
        await wait(
          control,
          `${homeList}[aria-busy="false"] [data-testid="personal-home-scope-${scope}"][aria-pressed="true"]`,
          { visible: true }
        )
      }
      await verifyPersonalHomeComposerToggle(control, homeList)
      const activeHome = '[data-testid="personal-home-stand-in"] [role="tabpanel"]:not([inert])'
      for (const id of [
        `independent-issue-${homeIssue.id}`,
        `personal-home-issue-${homeProjectIssue.id}`,
      ]) {
        const row = `${homeList} [data-testid="${id}"]`
        await wait(control, row, { visible: true })
        assert.equal(Number(await control.command('getElementCount', row)), 1)
        await wait(
          control,
          `${homeList} table[data-testid="collaboration-issue-table"]:not(:has(thead)) [data-testid="${id}"]`
        )
      }
      await captureScreenshot(control, 'shared-issue-list.png')
      // Inspect project and personal Issues in separate tabs, preserving the original list.
      for (const [id, item, menuItem] of [
        [`personal-home-issue-${homeProjectIssue.id}`, homeProjectIssue],
        [`independent-issue-${homeIssue.id}`, homeIssue, 'workspace-page-open-new-tab'],
      ]) {
        const detail = '[data-testid="cloud-todo-detail-content"]'
        await verifySidebarPageTab(control, {
          selector: `${homeList} [data-testid="${id}"]`,
          menuItem,
          kind: 'board',
          verifyPage: () => wait(control, detail, { visible: true, text: item.title }),
        })
        await wait(control, detail, { visible: false })
      }
      const verifySendModes = (item, commentsPath, name) =>
        verifyIssueSendModes(control, {
          scope: activeHome,
          name,
          capture: captureScreenshot,
          load: async () => ({
            status: (await request(`/api/v1/loop-items/${item.id}`)).status,
            comments: (await request(commentsPath)).length,
          }),
        })
      await click(control, `independent-issue-${homeIssue.id}`)
      await wait(
        control,
        '[data-testid="personal-home-stand-in"] [role="tabpanel"]:not([inert]) [data-testid="independent-issue-dialog"][role="region"] [data-testid="cloud-todo-detail-content"]',
        { visible: true, text: homeIssue.title }
      )
      await wait(control, '[data-testid="independent-issue-dialog"][aria-modal="true"]', {
        visible: false,
      })
      const linkedTasks = `${activeHome} [data-testid="cloud-todo-tasks"]`
      const expectTaskActions = async () => {
        await openIssueLinkedTasks(control, selector => `${activeHome} ${selector}`)
        for (const action of ['issue-link-existing-task', 'cloud-todo-create-task']) {
          await wait(control, `${linkedTasks} [data-testid="${action}"]`, { visible: true })
        }
      }
      const expectDiscussionActions = async ({ canMove }) => {
        const creation = `${activeHome} :is([data-testid="cloud-task-status-created"], [data-testid="cloud-task-status-event-0"])`
        await wait(control, creation, { text: '创建' })
        await control.command('scrollIntoView', creation)
        await wait(control, creation, { visible: true, text: '创建' })
        for (const action of [
          'task-comment-attach',
          'task-comment-form-mention',
          'task-comment-form-assignee',
          'task-comment-form-send-actions',
        ]) {
          const target = `${activeHome} [data-testid="task-comment-form"] [data-testid="${action}"]`
          await wait(control, target)
          await control.command('scrollIntoView', target)
          await wait(control, target, { visible: true })
        }
        await wait(
          control,
          `${activeHome} [data-testid="task-comment-form"] [data-testid="task-comment-form-move"]`,
          { visible: canMove }
        )
      }
      const expectTaskComposer = async () => {
        await click(control, 'cloud-todo-create-task')
        await wait(control, '[data-testid="work-item-new-task-chat-panel"]', { visible: true })
        await click(control, 'ai-chat-modal-close')
        await wait(control, '[data-testid="work-item-new-task-chat-panel"]', { visible: false })
      }
      await expectTaskActions()
      await expectDiscussionActions({ canMove: false })
      await expectTaskComposer()
      await click(control, 'issue-link-existing-task')
      await wait(control, '[data-testid="issue-existing-task-picker"]', { visible: true })
      await control.command('press', '[data-testid="issue-existing-task-search"]', {
        key: 'Escape',
      })
      await captureScreenshot(control, 'independent-issue-home-detail.png')
      const child = await verifyIssueChildMode(control, {
        scope: activeHome,
        issueId: homeIssue.id,
        name: 'independent-issue',
        capture: captureScreenshot,
        children: async () => (await request('/api/v1/personal-issues?scope=created')).items,
      })
      const childrenToggle = `${activeHome} [data-testid="cloud-todo-toggle-children"]`
      await openIssueSection(control, childrenToggle)
      const progress = await request(`/api/v1/personal-issues/${homeIssue.id}/progress`, 'POST', {
        issue_ids: [completedChild.id, child.id, child.id],
      })
      assert.equal(progress.requested, 2)
      assert.equal(progress.completed, 1)
      assert.equal(progress.unavailable, 0)
      const doneRow = `${activeHome} [data-testid="cloud-todo-open-child-task-${completedChild.id}"]`
      await wait(control, doneRow, { visible: true })
      await click(control, 'issue-children-filter-incomplete')
      await wait(control, doneRow, { visible: false })
      await wait(control, `${activeHome} [data-testid="cloud-todo-open-child-task-${child.id}"]`, {
        visible: true,
      })
      await click(control, 'issue-children-filter-incomplete')
      await wait(control, doneRow, { visible: true })
      await click(control, `cloud-todo-open-child-task-${child.id}`)
      await wait(control, `${activeHome} [data-testid="cloud-todo-detail-content"]`, {
        text: child.title,
        visible: true,
      })
      const parentLink = `${activeHome} [data-testid="issue-parent-link"]`
      await wait(control, parentLink, { text: homeIssue.id, visible: true })
      assert.equal(
        await control.command('getAttribute', parentLink, { value: 'data-tooltip-label' }),
        homeIssue.title
      )
      await captureScreenshot(control, 'independent-issue-child-opened.png')
      await click(control, 'issue-parent-link')
      await wait(control, `${activeHome} [data-testid="cloud-todo-detail-content"]`, {
        text: homeIssue.title,
        visible: true,
      })
      await openIssueSection(control, childrenToggle)
      await wait(control, `${activeHome} [data-testid="cloud-todo-open-child-task-${child.id}"]`, {
        visible: true,
      })
      await captureScreenshot(control, 'independent-issue-child-returned.png')
      const expectHomeDetail = text =>
        wait(control, `${activeHome} [data-testid="cloud-todo-detail-content"]`, {
          text,
          visible: true,
        })
      await verifyUnsentCommentRetention(control, {
        scope: activeHome,
        capture: captureScreenshot,
        comments: () => request(`/api/v1/personal-issues/${homeIssue.id}/comments`),
        openOther: async () => {
          await openIssueSection(control, childrenToggle)
          await click(control, `cloud-todo-open-child-task-${child.id}`)
          await expectHomeDetail(child.title)
        },
        openIssue: async () => {
          await click(control, 'issue-parent-link')
          await expectHomeDetail(homeIssue.title)
        },
        reopenIssue: async () => {
          await click(control, 'independent-issue-close')
          await wait(control, '[data-testid="independent-issue-dialog"]', { visible: false })
          await click(control, `independent-issue-${homeIssue.id}`)
          await expectHomeDetail(homeIssue.title)
        },
      })
      await verifySendModes(
        homeIssue,
        `/api/v1/personal-issues/${homeIssue.id}/comments`,
        'independent-issue'
      )
      await click(control, 'independent-issue-close')
      await wait(control, '[data-testid="independent-issue-dialog"]', { visible: false })
      await click(control, `personal-home-issue-${homeProjectIssue.id}`)
      await wait(
        control,
        '[data-testid="personal-home-stand-in"] [role="tabpanel"]:not([inert]) [data-testid="cloud-todo-detail-content"]',
        { visible: true, text: homeProjectIssue.title }
      )
      await expectTaskActions()
      await expectDiscussionActions({ canMove: true })
      await expectTaskComposer()
      await captureScreenshot(control, 'project-issue-home-detail.png')
      await verifySendModes(
        homeProjectIssue,
        `/api/v1/cloud-projects/${project.id}/loop-items/${homeProjectIssue.id}/activity-comments`,
        'project-issue'
      )
      await click(control, 'cloud-todo-detail-close')
      await wait(control, '[data-testid="cloud-todo-detail-content"]', { visible: false })
      const before = await request('/api/v1/cloud-projects')
      await verifyIssueConflictRecovery(control, {
        request,
        reopen: () => navigate(control, 'collaboration-primary-create-issue'),
        captureScreenshot,
      })
      await navigate(control, 'collaboration-primary-create-issue')
      await wait(control, '[data-testid="independent-issue-dialog"]')
      await verifyNewIssueLayout(control)
      await captureScreenshot(control, 'new-issue-shared-layout.png')
      await openIssueCollaborators(control)
      await verifyProjectFieldFocus(control, 'independent-issue-search-people', {
        includeParent: true,
      })
      await closeIssueCollaborators(control)
      await click(control, 'independent-issue-close')
      await verifyIssueAssociationRecovery(control, {
        request,
        reopen: () => navigate(control, 'collaboration-primary-create-issue'),
      })
      await verifyIndependentIssueDraft(control, {
        request,
        opener: sidebar('collaboration-primary-create-issue'),
        reopen: async () => {
          const target = sidebar('collaboration-primary-create-issue')
          await revealCollaborationSidebarElement(control, target)
          await pressFocusedIssueKey(control, target, 'Enter')
        },
        captureScreenshot,
      })
      await control.command('fill', '[data-testid="independent-issue-title"]', { value: title })
      await control.command('fill', '[data-testid="independent-issue-description"]', {
        value: 'Discuss a company-wide improvement without creating a project.',
      })
      await wait(
        control,
        '[data-testid="independent-issue-add-collaborator"][aria-expanded="false"]',
        { visible: true }
      )
      await wait(control, '[data-testid="independent-issue-options"][aria-expanded="false"]')
      // User story: runtime setup is available without blocking a draft or starting work.
      await click(control, 'independent-issue-options')
      await click(control, 'independent-issue-execution-settings')
      await control.command('waitFor', '[data-testid="settings-default-runner"]', { visible: true })
      await captureScreenshot(control, 'new-issue-optional-runtime.png')
      await click(control, 'independent-issue-options')
      const creationAttachmentName = 'issue-creation.txt'
      const creationAttachmentContent = 'An attachment saved with the new Issue.'
      await control.command('selectFile', '[data-testid="task-issue-share-file-input"]', {
        filename: creationAttachmentName,
        mimeType: 'text/plain',
        value: Buffer.from(creationAttachmentContent).toString('base64'),
      })
      await wait(control, '[data-testid="task-issue-share-local-file-0"]', {
        text: creationAttachmentName,
      })
      await click(control, 'independent-issue-save')
      await wait(control, '[data-testid="independent-issue-actions"]')
      await wait(
        control,
        '[data-testid="issue-conversation-drawers"] [data-testid="independent-issue-dialog"][role="region"]',
        { visible: true }
      )
      const mine = await request('/api/v1/personal-issues?scope=created')
      issue = mine.items.find(item => item.title === title)
      assert.ok(issue)
      assert.deepEqual(issue.metadata.participants, [])
      const [creationAttachment] = await request(`/api/v1/loop-items/${issue.id}/attachments`)
      assert.equal(creationAttachment.display_name, creationAttachmentName)
      const creationAttachmentPath = `/api/v1/loop-item-attachments/${creationAttachment.id}/content`
      assert.equal(
        await request(creationAttachmentPath, 'GET', undefined, cloud.authToken, 200, 'text'),
        creationAttachmentContent
      )
      await request(creationAttachmentPath, 'GET', undefined, outsiderToken, 404)
      assert.equal(
        (await request('/api/v1/cloud-projects')).items.length,
        before.items.length,
        'Creating an independent Issue must not create a hidden project'
      )
      await request(`/api/v1/personal-issues/${issue.id}`, 'GET', undefined, participantToken, 404)
      await request(
        `/api/v1/personal-issues/${issue.id}/comments`,
        'GET',
        undefined,
        outsiderToken,
        404
      )
      await click(control, 'independent-issue-actions')
      await click(control, 'independent-issue-edit')
      await control.command('fill', '[data-testid="independent-issue-search-people"]', {
        value: `  ${participant.user_name}  `,
      })
      await wait(control, `[data-testid="independent-issue-invite-${participant.id}"]`)
      await control.command('fill', '[data-testid="independent-issue-search-people"]', {
        value: participant.user_name,
      })
      await wait(control, `[data-testid="independent-issue-invite-${participant.id}"]`)
      await click(control, `independent-issue-invite-${participant.id}`)
      await click(control, `issue-participant-assignee-human:${participant.id}`)
      await click(control, 'independent-issue-save')
      await wait(control, '[data-testid="independent-issue-actions"]')
      const invited = await request(
        `/api/v1/personal-issues/${issue.id}`,
        'GET',
        undefined,
        participantToken
      )
      assert.equal(invited.assignee_id, participant.id)
      const bindingPath = `/api/v1/loop-items/${issue.id}/tasks`
      const device = await deviceEnvironment.waitForConnectedAppDevice()
      const taskAddress = {
        deviceId: device.execution_target_id ?? device.device_id,
        taskId: `personal-binding-${process.pid}`,
      }
      await request(bindingPath, 'POST', taskAddress, outsiderToken, 404)
      const binding = await request(bindingPath, 'POST', taskAddress, cloud.authToken, 201)
      assert.equal(binding.cloud_project_id, '')
      assert.deepEqual(
        (await request(bindingPath)).map(row => row.id),
        [binding.id]
      )
      assert.deepEqual(await request(bindingPath, 'GET', undefined, participantToken), [])
      await request(bindingPath, 'GET', undefined, outsiderToken, 404)
      assert.ok(
        (
          await request(
            '/api/v1/personal-issues?scope=assigned',
            'GET',
            undefined,
            participantToken
          )
        ).items.some(item => item.id === issue.id)
      )
      assert.equal(
        (
          await request('/api/v1/personal-issues?scope=created', 'GET', undefined, participantToken)
        ).items.some(item => item.id === issue.id),
        false
      )
      await request(
        `/api/v1/personal-issues/${issue.id}`,
        'DELETE',
        { version: invited.version },
        participantToken,
        404
      )
      await request(
        `/api/v1/personal-issues/${issue.id}/comments`,
        'POST',
        { body: 'Participant progress persisted through the real Backend.' },
        participantToken
      )
      await click(control, 'independent-issue-close')
      await selectHomeScope('created')
      await wait(control, `[data-testid="independent-issue-${issue.id}"]`)
      await click(control, `independent-issue-${issue.id}`)
      await wait(control, '[data-testid="independent-issue-dialog"]', {
        text: 'Participant progress persisted',
      })
      await verifyIssueCreator(
        control,
        selector => `[data-testid="independent-issue-dialog"] ${selector}`,
        owner.user_name,
        uiTimeoutMs
      )
      const attachmentName = 'issue-discussion.txt'
      const attachmentContent = 'An attachment added from the shared Issue discussion.'
      await control.command('selectFile', '[data-testid="task-comment-file-input"]', {
        filename: attachmentName,
        mimeType: 'text/plain',
        value: Buffer.from(attachmentContent).toString('base64'),
      })
      await control.command('fill', '[data-testid="independent-issue-comment"]', {
        value: 'Discussion attachment added from the composer.',
      })
      await click(control, 'independent-issue-comment-send')
      await wait(control, '[data-testid="independent-issue-activity-list"]', {
        text: attachmentName,
      })
      const attachments = await request(`/api/v1/loop-items/${issue.id}/attachments`)
      const attachment = attachments.find(file => file.display_name === attachmentName)
      assert.ok(attachment)
      const attachmentPath = `/api/v1/loop-item-attachments/${attachment.id}/content`
      assert.equal(
        await request(attachmentPath, 'GET', undefined, participantToken, 200, 'text'),
        attachmentContent
      )
      await request(attachmentPath, 'GET', undefined, outsiderToken, 404)
      await click(control, 'independent-issue-actions')
      await click(control, 'independent-issue-edit')
      await click(control, `issue-participant-remove-human:${participant.id}`)
      await click(control, 'independent-issue-save')
      await wait(control, '[data-testid="independent-issue-actions"]')
      const revoked = await request(`/api/v1/personal-issues/${issue.id}`)
      assert.equal(revoked.assignee_id, null)
      await request(attachmentPath, 'GET', undefined, participantToken, 404)
      await request(`/api/v1/personal-issues/${issue.id}`, 'GET', undefined, participantToken, 404)
      await request(
        `/api/v1/personal-issues/${issue.id}/comments`,
        'POST',
        { body: 'Denied after revocation' },
        participantToken,
        404
      )
      await click(control, 'independent-issue-actions')
      await click(control, 'independent-issue-archive')
      await click(control, 'independent-issue-actions')
      await wait(control, '[data-testid="independent-issue-archive"]', { text: '恢复' })
      await click(control, 'independent-issue-actions')
      await click(control, 'independent-issue-close')
      await selectHomeStatus(control, homeList, 'archived')
      await wait(control, `[data-testid="independent-issue-${issue.id}"]`)
      await click(control, `independent-issue-${issue.id}`)
      await click(control, 'independent-issue-actions')
      await click(control, 'independent-issue-archive')
      await click(control, 'independent-issue-actions')
      await wait(control, '[data-testid="independent-issue-archive"]', { text: '归档' })
      await click(control, 'independent-issue-actions')
      await selectHomeStatus(control, homeList, 'open')
      await wait(control, `${homeList} [data-testid="independent-issue-${issue.id}"]`, {
        visible: true,
      })
      await click(control, 'independent-issue-actions')
      await click(control, 'independent-issue-associate')
      await chooseIssueProperty(
        control,
        'independent-issue-project',
        String(project.id),
        project.name
      )
      await click(control, 'independent-issue-project-confirm')
      await wait(control, '[data-testid="independent-issue-dialog"]', { visible: false })
      const moved = await request(`/api/v1/loop-items/${issue.id}`)
      assert.equal(String(moved.cloud_project_id), String(project.id))
      const [movedBinding] = await request(bindingPath)
      assert.equal(movedBinding.id, binding.id)
      assert.equal(String(movedBinding.cloud_project_id), String(project.id))
      await request(`/api/v1/personal-issues/${issue.id}`, 'GET', undefined, participantToken, 404)
      await navigate(control, 'collaboration-primary-home')
      await wait(control, '[data-testid="personal-home"]')
      await wait(control, '[data-testid="personal-home-create"][hidden]')
      await wait(control, '[data-testid="personal-home-stand-in"]')
      for (const scope of ['assigned', 'created', 'participating']) {
        await selectHomeScope(scope)
        await wait(control, `${sidebar('collaboration-primary-home')}[aria-current="page"]`)
        if (scope === 'created') {
          await wait(control, `[data-testid="personal-home-issue-${issue.id}"]`)
          await click(control, `personal-home-issue-${issue.id}`)
          await wait(
            control,
            `${activeHome} [data-testid="collaboration-issue-detail"][role="region"]`,
            { visible: true }
          )
          await wait(control, homeList, { visible: true })
          await wait(control, `[data-testid="personal-home-issue-${sibling.id}"]`)
          await wait(control, `[data-testid="personal-home-issue-${issue.id}"] time[datetime]`)
          const metrics = async selector =>
            JSON.parse(await control.command('getElementMetrics', selector))[0]
          const center = await metrics(homeList)
          const detail = await metrics(activeHome)
          assert.ok(
            center.left + center.width <= detail.left + 1,
            'Drawer must push the list, not cover it'
          )
          const expand = `${activeHome} [data-testid="personal-issue-detail-expand"]`
          await control.command('clickWhenEnabled', expand, { visible: true })
          await wait(control, expand + '[aria-pressed="true"]', { visible: true })
          await click(control, `personal-home-issue-${sibling.id}`)
          await wait(
            control,
            `[data-testid="personal-home-tab-${sibling.id}"][aria-selected="true"]`
          )
          await wait(control, expand + '[aria-pressed="true"]', { visible: true })
          const titleBounds = await metrics(`[data-testid="cloud-todo-card-title-${sibling.id}"]`)
          assert.ok(titleBounds.width >= 90, 'Narrow card title must keep usable width')
          const expandedDetail = await metrics(activeHome)
          assert.ok(
            expandedDetail.width > detail.width,
            'Expanded preference must survive switching Issues'
          )

          await captureScreenshot(control, 'personal-issues-narrow-expanded.png')
          await control.command(
            'clickWhenEnabled',
            `${activeHome} [data-testid="cloud-todo-detail-close"]`,
            { visible: true }
          )
          await wait(control, `[data-testid="personal-home-tab-${sibling.id}"]`, { visible: false })
          await wait(control, `${activeHome} [data-testid="collaboration-issue-detail"]`, {
            visible: false,
          })
          await click(control, `personal-issues-project-${project.id}`)
          await wait(
            control,
            `${sidebar(`collaboration-workspace-project-${project.id}`)}[aria-current="page"]`
          )
          await wait(control, '[data-testid="collaboration-board"]')
          // Story: removing an invited collaborator on a private project Issue revokes access
          // immediately, and Undo in the participants popover restores their read permission.
          const invitedCollaborator = await request(
            `/api/v1/loop-items/${issue.id}/collaborators`,
            'POST',
            { user_id: participant.id },
            cloud.authToken,
            201
          )
          assert.equal(
            (
              await request(
                `/api/v1/loop-items/${issue.id}`,
                'GET',
                undefined,
                participantToken,
                200
              )
            ).can_view_detail,
            true,
            'Invited collaborator must have detail access before removal'
          )
          await control.command('openWeworkScheme', 'body', {
            value: `wework://boards/${project.id}/issues/${issue.id}`,
          })
          const detailCollaborators =
            '[data-testid="collaboration-issue-detail"] [data-testid="cloud-todo-collaborators"]'
          await wait(control, detailCollaborators, { visible: true })
          await control.command('clickWhenEnabled', detailCollaborators, { timeoutMs: uiTimeoutMs })
          const removeParticipantBtn = `[data-testid="issue-participant-remove-${invitedCollaborator.id}"]`
          await wait(control, removeParticipantBtn)
          await control.command('clickWhenEnabled', removeParticipantBtn, {
            timeoutMs: uiTimeoutMs,
          })
          await wait(control, '[data-testid="issue-participant-undo"]', { visible: true })
          await request(`/api/v1/loop-items/${issue.id}`, 'GET', undefined, participantToken, 404)
          await control.command('clickWhenEnabled', '[data-testid="issue-participant-undo"]', {
            timeoutMs: uiTimeoutMs,
          })
          await wait(control, '[data-testid="issue-participant-undo-banner"]', { visible: false })
          assert.equal(
            (
              await request(
                `/api/v1/loop-items/${issue.id}`,
                'GET',
                undefined,
                participantToken,
                200
              )
            ).can_view_detail,
            true,
            'Undoing participant removal must restore collaborator detail access'
          )
          await click(control, 'cloud-todo-detail-close')
          await wait(control, '[data-testid="collaboration-issue-detail"]', { visible: false })
          const home = sidebar('collaboration-primary-home')
          await wait(control, `${home}:not([aria-current]):not([aria-expanded])`)
          await wait(control, '[data-testid="personal-home-scope-assigned"]', { visible: false })
          await navigate(control, 'collaboration-primary-home')
          await wait(control, `${home}[aria-current="page"]`)
        }
      }
      await navigate(control, 'collaboration-primary-create-issue')
      await control.command('fill', '[data-testid="independent-issue-title"]', {
        value: `Delete ${title}`,
      })
      await click(control, 'independent-issue-save')
      await wait(control, '[data-testid="independent-issue-actions"]')
      const deletion = (await request('/api/v1/personal-issues?scope=created')).items.find(
        item => item.title === `Delete ${title}`
      )
      assert.ok(deletion)
      await click(control, 'independent-issue-actions')
      await click(control, 'independent-issue-delete')
      await wait(control, '[data-testid="independent-issue-confirm-delete"]')
      await click(control, 'independent-issue-confirm-delete')
      await wait(control, '[data-testid="independent-issue-confirm-delete"]', { visible: false })
      await wait(control, '[data-testid="independent-issue-dialog"]', { visible: false })
      await request(
        `/api/v1/personal-issues/${deletion.id}`,
        'GET',
        undefined,
        cloud.authToken,
        404
      )
      // Story: invite Agents and groups before creating, with an optional project destination.
      const typedTitle = `Typed participants ${process.pid}`
      await navigate(control, 'collaboration-primary-create-issue')
      await control.command('fill', '[data-testid="independent-issue-title"]', {
        value: typedTitle,
      })
      await openIssueCollaborators(control)
      await click(control, 'issue-participant-tab-agent')
      await wait(control, `[data-testid="issue-participant-invite-agent:${agent.id}"]`)
      await click(control, `issue-participant-invite-agent:${agent.id}`)
      assert.equal(
        Number(
          await control.command('getElementCount', '[data-testid="issue-participant-tab-group"]')
        ),
        0
      )
      await wait(control, `[data-testid="issue-participant-invite-group:${group.id}"]`)
      await click(control, `issue-participant-invite-group:${group.id}`)
      await click(control, `issue-participant-assignee-agent:${agent.id}`)
      await verifyDelegationSettings(control)
      await click(control, 'independent-issue-save')
      await wait(control, '[data-testid="independent-issue-actions"]')
      const typed = (await request('/api/v1/personal-issues?scope=created')).items.find(
        item => item.title === typedTitle
      )
      assert.ok(typed)
      assert.equal(typed.metadata.resource_participants.length, 2)
      assert.deepEqual(typed.metadata.assignee_resource, { kind: 'agent', id: agent.id })
      for (const resource of typed.metadata.resource_participants) {
        assert.equal(resource.instructions, undefined)
        assert.equal(resource.group_snapshot, undefined)
      }
      await request(`/api/v1/personal-issues/${typed.id}/resources/agent/${agent.id}`)
      await request(
        `/api/v1/personal-issues/${typed.id}/resources/agent/${agent.id}`,
        'GET',
        undefined,
        outsiderToken,
        404
      )
      await click(control, 'independent-issue-close')
      await verifyEnglishLinkedIssueLayout(control, {
        project,
        reopen: () => navigate(control, 'collaboration-primary-create-issue'),
        captureScreenshot,
      })
      await navigate(control, 'collaboration-primary-create-issue')
      await control.command('fill', '[data-testid="independent-issue-title"]', {
        value: `Project selection ${process.pid}`,
      })
      await chooseIssueProperty(
        control,
        'independent-issue-project',
        String(project.id),
        project.name
      )
      await click(control, 'independent-issue-options')
      await click(control, 'independent-issue-execution-settings')
      await click(control, 'issue-environment-picker-trigger')
      await wait(control, '[data-testid="issue-environment-picker"]')
      await wait(control, '[data-testid="collaboration-project-execution-environment-add"]')
      const appDevice = await deviceEnvironment.waitForConnectedAppDevice()
      const poolPath = `/api/v1/cloud-projects/${project.id}/execution-environments`
      if (!(await request(poolPath)).items.some(row => row.device_id === appDevice.id)) {
        await click(
          control,
          `collaboration-project-execution-environment-candidate-${appDevice.id}`
        )
      }
      await waitForBoardValue(
        async () => (await request(poolPath)).items.some(row => row.device_id === appDevice.id),
        true,
        'Adding a device from the Issue draft must persist its project authorization',
        uiTimeoutMs
      )
      await verifyIssueDeviceLayout(control, appDevice.id)
      await captureScreenshot(control, 'new-issue-project-devices.png')
      await pressFocusedIssueKey(control, '[data-testid="issue-environment-picker"]', 'Escape')
      await wait(control, '[data-testid="issue-environment-picker"]', { visible: false })
      await click(control, 'independent-issue-options')
      assert.equal(
        await control.command('getValue', '[data-testid="independent-issue-title"]'),
        `Project selection ${process.pid}`,
        'Device setup must preserve the Issue draft'
      )
      await click(control, 'independent-issue-save')
      await wait(control, '[data-testid="independent-issue-dialog"]', { visible: false })
      const selectedProjectIssues = await request(`/api/v1/cloud-projects/${project.id}/loop-items`)
      assert.ok(
        selectedProjectIssues.items.some(item => item.title === `Project selection ${process.pid}`)
      )
      await verifyAgentLedIssue(control, agent, project, appDevice, {
        owner: owner.id,
        capture: steps.capture,
        request,
        navigate,
        click,
        wait,
      })
      await verifyLocalProjectMigration(control, request, uiTimeoutMs)
      // Story: narrow viewport (< lg) Personal Home auto-paginates when scrolled with detail open.
      // Workbench Following excludes issues assigned to the viewer. Seed and page the same scope.
      for (let index = 0; index < 32; index += 1) {
        await request(
          `/api/v1/cloud-projects/${project.id}/loop-items`,
          'POST',
          {
            title: `Narrow pagination item ${index + 1} ${process.pid}`,
            assignee_user_id: owner.id,
            notify_assignee: false,
          },
          cloud.authToken,
          201
        )
      }
      const query =
        '/api/v1/cloud-work-items/my-work?scope=assigned&order=attention&include_completed=false&limit=30'
      const firstPage = await request(query)
      assert.ok(firstPage.next_cursor, 'Narrow pagination fixture must span two pages')
      const secondPage = await request(
        `${query}&cursor=${encodeURIComponent(firstPage.next_cursor)}`
      )
      const nextProjectRows = secondPage.items
        .filter(item => String(item.cloud_project_id) === String(project.id))
        .map(
          item =>
            `[data-testid="personal-home-project-${project.id}"] [data-testid="personal-home-issue-${item.id}"]`
        )
      assert.ok(nextProjectRows.length, 'The second page must contain the fixture project')
      await navigate(control, 'collaboration-primary-home')
      await wait(control, '[data-testid="personal-home"]')
      const previousWindowSize = await control.command('setMainWindowSize', 'body', {
        value: JSON.stringify({ width: 960, height: 760 }),
      })
      try {
        await click(control, 'personal-home-scope-assigned')
        await wait(control, '[data-testid="personal-home-scope-assigned"][aria-pressed="true"]')
        await wait(control, '[data-testid="personal-home-items-region"][aria-busy="false"]')
        const projectSection = `[data-testid="personal-home-project-${project.id}"]`
        const projectRows = `${projectSection} [data-testid^="personal-home-issue-"]`
        const loadMore = '[data-testid="personal-home-load-more"]:not(:disabled)'
        await wait(control, projectSection)
        await wait(control, loadMore)
        const loadedCount = async () =>
          Number(
            await control.command('getAttribute', projectSection, { value: 'data-issue-count' })
          )
        const initialRowCount = await loadedCount()
        assert.ok(
          initialRowCount > 0 && initialRowCount <= 30,
          `First page should contain at most 30 rows before scrolling, got ${initialRowCount}`
        )
        await wait(control, `${projectSection} [data-virtualized="true"]`)
        const viewport = '[data-testid="personal-home"]'
        const backendLog = join(resultDir, 'backend-rs-logs', 'api.log')
        let logOffset = (await stat(backendLog)).size
        let partialLine = ''
        let requestCount = 0
        const decoder = new StringDecoder('utf8')
        const pageRequests = async () => {
          const size = (await stat(backendLog)).size
          if (size <= logOffset) return requestCount
          for await (const chunk of createReadStream(backendLog, {
            start: logOffset,
            end: size - 1,
          })) {
            logOffset += chunk.length
            const lines = (partialLine + decoder.write(chunk)).split('\n')
            partialLine = lines.pop() ?? ''
            // Rust caps logged request targets at 128 characters. The cursor can
            // precede (and truncate) scope and limit, so check its visible prefix.
            requestCount += lines.filter(line => {
              const match = line.match(
                /\[API\] GET (\/api\/v1\/cloud-work-items\/my-work\?\S+) 200 /
              )
              if (!match) return false
              const params = new URL(match[1], cloud.backendUrl).searchParams
              const cursor = params.get('cursor')
              return cursor && firstPage.next_cursor.startsWith(cursor)
            }).length
          }
          return requestCount
        }
        // Independent issues can push every virtualized project row below the viewport.
        await control.command('scrollIntoViewAsUser', projectSection, { value: 'start' })
        await control.command('clickWhenEnabled', projectRows, {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
        await wait(control, '[data-testid="work-item-context-panel"]', { visible: true })
        try {
          await wait(control, loadMore)
        } catch (error) {
          try {
            console.error(
              '[personal-home-pagination] Cursor requests before scrolling to the end:',
              await pageRequests(),
              await control.command(
                'getElementMetrics',
                [
                  viewport,
                  '[data-testid="personal-home-items-region"]',
                  '[data-testid="personal-home-stand-in"]',
                  projectSection,
                ].join(', ')
              )
            )
          } catch (diagnosticError) {
            console.error('[personal-home-pagination] Failed to capture geometry:', diagnosticError)
          }
          throw error
        }
        assert.equal(
          await loadedCount(),
          initialRowCount,
          'Opening detail must retain the first page'
        )
        assert.equal(
          Number(await control.command('getElementCount', nextProjectRows.join(', '))),
          0,
          'The second page must not be mounted before the user scrolls'
        )
        assert.equal(
          await pageRequests(),
          0,
          'Opening detail must not request the next server cursor'
        )
        await control.command(
          'scrollIntoViewAsUser',
          '[data-testid="personal-home-items-region"]',
          { value: 'end' }
        )
        await waitForBoardValue(
          async () => (await loadedCount()) > initialRowCount,
          true,
          'Narrow Personal Home must auto-load the next page on scroll while detail is open',
          uiTimeoutMs
        )
        await waitForBoardValue(
          async () => (await pageRequests()) > 0,
          true,
          'User scroll must request the next cursor from the real Backend',
          uiTimeoutMs
        )
        await wait(control, '[data-testid="work-item-context-panel"]')
        const [viewportMetrics] = JSON.parse(await control.command('getElementMetrics', viewport))
        assert.ok(
          viewportMetrics.scrollHeight > viewportMetrics.clientHeight,
          'Narrow Personal Home viewport must remain scrollable'
        )
        // Virtual rows can change the list height as they are measured. Align the
        // live group boundary in the browser instead of deriving a stale scroll ratio.
        await control.command('scrollIntoViewAsUser', projectSection, { value: 'end' })
        try {
          await wait(control, nextProjectRows.join(', '), { visible: true })
        } catch (error) {
          const selector = [
            viewport,
            projectSection,
            projectSection + ' [data-virtualized="true"]',
            projectSection + ' [data-personal-home-block-index]',
            projectRows,
          ].join(', ')
          try {
            console.error(
              '[personal-home-pagination] Narrow viewport evidence:',
              await control.command('getElementMetrics', selector, {
                value: JSON.stringify({
                  attributeNames: [
                    'data-testid',
                    'data-issue-count',
                    'data-personal-home-block-index',
                  ],
                }),
              })
            )
          } catch (diagnosticError) {
            console.error('[personal-home-pagination] Failed to capture geometry:', diagnosticError)
          }
          throw error
        }
        const mountedCount = Number(await control.command('getElementCount', projectRows))
        assert.ok(
          mountedCount > 0 && mountedCount < (await loadedCount()),
          'The expanded project must keep only viewport rows mounted after paging'
        )
        await verifyPersonalHomeStickyToolbar(control, homeList)
      } finally {
        await control.command('setMainWindowSize', 'body', { value: previousWindowSize })
      }
      await verifyMobileTaskNotifications(cloud, participantToken)
    },
  }
}
