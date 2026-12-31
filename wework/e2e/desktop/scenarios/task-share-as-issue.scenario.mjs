import { openIssueLinkedTasks } from '../modules/issue-linked-tasks.mjs'
import { standInRoleFixture } from '../modules/stand-in-role-fixture.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readCloudProjectTask } from '../modules/cloud-attachment-flow.mjs'
import { createCloudProjectFixture } from '../modules/cloud-checkpoint-flows.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { readPersistedRuntimeWorkTask } from '../modules/runtime-task-evidence.mjs'
import { writeStoppedRunningHistoryFixtures } from '../modules/running-history-fixtures.mjs'
import { waitForSingleProjectByTitle } from '../modules/project-identity-flows.mjs'
import { waitForValue } from '../modules/wait.mjs'
import { reloadMainWindow, waitForWorkbenchDebugState } from '../modules/workspace-flows.mjs'
import { selectWorkbenchTheme } from '../modules/appearance-theme.mjs'
import { selectE2EModel } from '../modules/shared.mjs'
import { verifyIssueCreationColumns } from '../modules/independent-issue-draft.mjs'
import { switchPersonalPluginAccount } from '../modules/plugin-personal-uninstall-flow.mjs'
import {
  initializeFixtureAssistant,
  prepareStandInOnboardingFixture,
} from '../modules/stand-in-onboarding-fixture.mjs'
import {
  seedNativeTerminalHistory,
  TERMINAL_HISTORY_TURN_COUNT,
} from '../modules/terminal-history-search.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  responseCompleted,
  responseCreated,
  requestContainsToolOutput,
  selectShellToolCommand,
} from '../modules/response-protocol.mjs'

const prompt = 'Investigate a model error for conversation sharing'
const remotePrompt = `${prompt} in the remote project`
const generatedFilename = 'model-error.txt'
const generatedContent = 'Empty payload reproduction'
const generatedImage = 'preview-example.png'
const imageData = readFileSync(
  new URL('../../../resources/icons/32x32.png', import.meta.url)
).toString('base64')
const reply = 'The model error occurs when the response payload is empty.'
const reviewPrompt = 'E2E_ASSIGNED_INDEPENDENT_ISSUE_REVIEW'
const reviewReply = 'The reproduction was confirmed by the assigned reviewer.'
const reviewerName = 'Issue reviewer'
const selectionStoryPrompt = 'E2E_SELECTION_SHARE_STORY'
const selectionStoryFollowup = 'E2E_SELECTION_SHARE_FOLLOWUP'
const selectionStoryLast = 'The later assistant message stays after the selected source.'
const selectionStoryText = 'selected-code-fragment'
const selectionStorySource = [
  'The phrase selected-code-fragment also appears in this introduction.',
  ...Array.from(
    { length: 12 },
    (_, index) =>
      `Context paragraph ${index + 1}: retain the full message for reading, but share only explicitly selected text.`
  ),
  '\x60\x60\x60plaintext\n/Users/example/selected-code-fragment/workspace\n\x60\x60\x60',
  'End of the original source message.',
].join('\n\n')
const activePane = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const selector = id => `[data-testid="${id}"]`

async function verifyLinkedIssueMenu(control, lastId, timeoutMs) {
  const ids = ['task-linked-issues', 'task-linked-issues-popover', lastId]
  const targets = ids.map(selector).join(', ')
  const value = JSON.stringify({ attributeNames: ['data-testid'] })
  const deadlineAt = Date.now() + timeoutMs
  const [trigger, panel] = await waitForValue(
    async () => {
      const rows = JSON.parse(
        await control.command('getElementMetrics', targets, { value, deadlineAt })
      )
      return ids.map(id => rows.find(row => row.attributes['data-testid'] === id && row.visible))
    },
    ([button, menu, item]) =>
      button &&
      menu &&
      item?.hitTestVisible &&
      item.visibleIntersection?.width >= item.width - 1 &&
      item.visibleIntersection?.height >= item.height - 1,
    'The last linked issue must be fully visible and clickable before scrolling',
    timeoutMs
  )
  assert.ok(
    panel.top >= 7 &&
      panel.bottom <= panel.viewportHeight - 7 &&
      panel.left >= 7 &&
      panel.right <= panel.viewportWidth - 7,
    'The linked issues popover must fit inside the viewport'
  )
  const gap = Math.max(trigger.top - panel.bottom, panel.top - trigger.bottom)
  assert.ok(Math.abs(gap - 4) <= 1, `Expected a 4px linked issues trigger gap, got ${gap}px`)
}

export function createDesktopScenario({
  captureScreenshot,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workspacePath,
  executorHome,
  codexSqliteHome,
  restartDesktopApp,
}) {
  let cloud, colleague, colleagueToken, outsiderToken, project, restrictedProject
  let projectAssignee, projectAssigneeToken
  let cloudEnvironment
  const remoteWorkspace = join(workspacePath, 'remote-share-source')
  async function request(
    path,
    {
      token = cloud.authToken,
      body,
      status = 200,
      method = body === undefined ? 'GET' : 'POST',
    } = {}
  ) {
    const response = await fetch(`${cloud.backendUrl}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const error = response.ok ? '' : await response.clone().text()
    assert.equal(response.status, status, `${path}: ${response.status} ${error}`)
    return response.json()
  }
  async function selectAttachment(control, filename, content) {
    await control.command('selectFile', selector('task-issue-share-file-input'), {
      filename,
      mimeType: 'text/plain',
      value: Buffer.from(content).toString('base64'),
    })
    await wait(control, selector('task-issue-share-files'), { text: filename })
  }

  async function assertAttachment(path, token, status, expected) {
    const response = await fetch(`${cloud.backendUrl}/api${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(response.status, status, path)
    if (expected) assert.equal(await response.text(), expected)
  }

  const wait = (control, target, options = {}) =>
    control.command('waitFor', target, { timeoutMs: uiTimeoutMs, ...options })
  const click = (control, target) =>
    control.command('clickWhenEnabled', target, { timeoutMs: uiTimeoutMs })

  async function inviteColleague(control, person = colleague) {
    await control.command('fill', selector('independent-issue-search-people'), {
      value: person.user_name,
    })
    await click(control, selector(`independent-issue-invite-${person.id}`))
  }

  async function selectProject(control, target) {
    await click(control, selector('independent-issue-project'))
    await control.command('fill', selector('independent-issue-project-search'), {
      value: target.name,
    })
    await click(control, selector(`independent-issue-project-option-${target.id}`))
    await wait(control, `${selector('independent-issue-project')}[data-value="${target.id}"]`)
  }

  async function verifyRemoteShare(control) {
    await mkdir(remoteWorkspace, { recursive: true })
    const { composerSelector } = await createCloudProjectFixture(control, remoteWorkspace)
    await control.command('fill', composerSelector, { value: remotePrompt })
    await click(control, `${activePane} ${selector('send-message-button')}`)
    await wait(control, `${activePane} ${selector('message-assistant')}`, {
      text: reply,
      timeoutMs: modelResponseTimeoutMs,
    })
    await waitForWorkbenchDebugState(
      control,
      snapshot => snapshot.pane?.status?.taskExecution?.running === false,
      'The remote source task must finish before it can be shared',
      modelResponseTimeoutMs
    )
    const address = await readCloudProjectTask(control, cloudEnvironment, remoteWorkspace)
    const share = `${activePane} ${selector('task-share-as-issue')}`
    await click(control, share)
    await wait(control, selector('independent-issue-dialog'), { visible: true })
    const title = 'Remote task excerpt and artifact'
    await control.command('fill', selector('independent-issue-title'), { value: title })
    await inviteColleague(control)
    const assignee = selector(`issue-participant-assignee-human:${colleague.id}`)
    await click(control, `${assignee}[aria-pressed="true"]`)
    await wait(control, `${assignee}[aria-pressed="false"]`)
    await control.command('markElementWithText', selector('task-issue-share-excerpt'), {
      text: reply,
      value: 'remote-share-excerpt',
    })
    const excerpt = '[data-e2e-anchor-id="remote-share-excerpt"]'
    await click(control, excerpt)
    await wait(control, `${excerpt}[aria-pressed="true"]`)
    const fileTile = `${selector('task-issue-share-conversation-files')} li:has([data-tooltip-label="${generatedFilename}"])`
    await click(control, `${fileTile} button[data-testid^="task-issue-share-preview-"]`)
    await wait(control, selector('cloud-file-preview-text'), { text: generatedContent })
    await click(control, selector('cloud-file-preview-close'))
    await click(control, `${fileTile} button[aria-pressed="false"]`)
    await wait(control, `${fileTile} button[aria-pressed="true"]`)
    await click(control, selector('independent-issue-save'))
    await wait(control, selector('independent-issue-actions'), { visible: true })

    const { items } = await request('/v1/personal-issues?scope=created')
    const issue = items.find(row => row.title === title)
    assert.ok(issue)
    const issuePath = `/v1/personal-issues/${issue.id}`
    const source = await request(`${issuePath}/source`)
    assert.equal(source.device_id, address.deviceId)
    assert.equal(source.task_id, address.taskId)
    await request(`${issuePath}/source`, { token: colleagueToken, status: 404 })
    const detail = await request(issuePath, { token: colleagueToken })
    assert.equal(detail.assignee_id, null)
    assert.ok(detail.description.includes(reply))
    assert.ok(!detail.description.includes(remotePrompt), 'Unselected remote prompt was shared')
    const files = detail.metadata.share.files
    assert.deepEqual(
      files.map(file => file.filename),
      [generatedFilename]
    )
    const [file] = files
    const attachment = `${issuePath}/attachments/${file.id}`
    await assertAttachment(attachment, colleagueToken, 200, generatedContent)
    await assertAttachment(attachment, outsiderToken, 404)
    await click(control, selector('independent-issue-open-source'))
    await wait(control, selector('independent-issue-dialog'), { visible: false })
    await wait(control, `${activePane} ${selector('message-assistant')}`, { text: reply })
    const reopened = await readCloudProjectTask(control, cloudEnvironment, remoteWorkspace)
    assert.equal(reopened.taskId, address.taskId)
    await verifyRemoteSharePreference(control, address)
  }

  async function verifyRemoteSharePreference(control, source) {
    const picker = selector('independent-issue-project')
    const dialog = selector('independent-issue-dialog')
    const share = `${activePane} ${selector('task-share-as-issue')}`
    const openShare = async expectedTarget => {
      await click(control, share)
      await wait(control, dialog, { visible: true })
      await wait(control, `${picker}:enabled[data-value="${expectedTarget}"]`)
    }
    const closeShare = async changed => {
      await click(control, selector('independent-issue-close'))
      if (changed) await click(control, selector('independent-issue-discard-confirm'))
      await wait(control, dialog, { visible: false })
    }

    await openShare('')
    await selectProject(control, project)
    await closeShare(true)

    const otherWorkspace = join(workspacePath, 'remote-share-other-source')
    await mkdir(otherWorkspace, { recursive: true })
    const { composerSelector } = await createCloudProjectFixture(control, otherWorkspace)
    await control.command('fill', composerSelector, { value: remotePrompt })
    await click(control, `${activePane} ${selector('send-message-button')}`)
    await wait(control, `${activePane} ${selector('message-assistant')}`, {
      text: reply,
      timeoutMs: modelResponseTimeoutMs,
    })
    const other = await readCloudProjectTask(control, cloudEnvironment, otherWorkspace)
    assert.equal(other.deviceId, source.deviceId)
    assert.notEqual(other.taskId, source.taskId)
    await openShare('')
    await selectProject(control, restrictedProject)
    await closeShare(true)

    await reloadMainWindow(control)
    for (const [address, workspace, target] of [
      [source, remoteWorkspace, project],
      [other, otherWorkspace, restrictedProject],
    ]) {
      await click(control, selector(`runtime-local-task-row-${address.taskId}`))
      await waitForWorkbenchDebugState(
        control,
        ({ workbench }) =>
          workbench?.currentRuntimeTask?.taskId === address.taskId &&
          workbench.currentRuntimeTask.deviceId === address.deviceId,
        'The original cloud source task must open before checking its share target',
        uiTimeoutMs
      )
      const restored = await readCloudProjectTask(control, cloudEnvironment, workspace)
      assert.equal(restored.taskId, address.taskId)
      assert.equal(restored.deviceId, address.deviceId)
      await openShare(target.id)
      await closeShare(false)
    }
  }

  return {
    requiresCloudEnvironment: true,
    setCloudEnvironment(environment) {
      cloudEnvironment = environment
    },
    async prepareCloud(environment) {
      cloud = environment
      await request('/admin/setup-complete', { body: {} })
      const createUser = async name => {
        const login = { user_name: `${name}-${process.pid}`, password: 'task-share-e2e-only' }
        const user = await request('/admin/users', {
          body: { ...login, role: 'user', auth_source: 'password' },
          status: 201,
        })
        const auth = await request('/auth/login', { body: login })
        assert.ok(auth.access_token)
        return [user, auth.access_token]
      }
      ;[colleague, colleagueToken] = await createUser('share-colleague')
      ;[, outsiderToken] = await createUser('share-outsider')
      ;[projectAssignee, projectAssigneeToken] = await createUser('share-project-assignee')
      project = await request('/v1/cloud-projects', {
        body: {
          name: 'Model Support',
          task_provider: 'local',
          visibility: 'private',
        },
        status: 201,
      })
      restrictedProject = await request('/v1/cloud-projects', {
        body: {
          name: 'Restricted Incident Desk',
          task_provider: 'local',
          visibility: 'private',
          default_issue_security: 'related',
        },
        status: 201,
      })
      for (const target of [project, restrictedProject]) {
        await request(`/v1/cloud-projects/${target.id}/members`, {
          body: { user_id: colleague.id, role: 'Developer' },
          status: 201,
        })
      }
      await request(`/v1/cloud-projects/${project.id}/members`, {
        body: { user_id: projectAssignee.id, role: 'Developer' },
        status: 201,
      })
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const input = JSON.stringify(body)
      if (input.includes(selectionStoryPrompt)) {
        const id = 'selection-share-story'
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([
            responseCreated(id),
            assistantMessage(
              input.includes(selectionStoryFollowup) ? selectionStoryLast : selectionStorySource
            ),
            responseCompleted(id),
          ])
        )
        return true
      }
      if (input.includes(reviewPrompt)) {
        const id = 'independent-issue-review'
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        response.end(
          createSse([responseCreated(id), assistantMessage(reviewReply), responseCompleted(id)])
        )
        return true
      }
      if (!input.includes(prompt)) return false
      const id = 'task-share-response'
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      const events = requestContainsToolOutput(body)
        ? [
            assistantMessage(
              `${reply}\n\nCheck the response status and compare it with the empty payload.\n\nSave the minimal reproduction as an attachment.\n\n[${generatedFilename}](./${generatedFilename})\n\n[${generatedImage}](./${generatedImage})`
            ),
          ]
        : selectedToolCall(
            'share-generate-file',
            selectShellToolCommand(
              body,
              `node -e "const fs=require('node:fs');const path=require('node:path');const cwd=process.env.WEGENT_TASK_WORKSPACE || process.cwd();fs.writeFileSync(path.join(cwd,'${generatedFilename}'),'${generatedContent}');fs.writeFileSync(path.join(cwd,'${generatedImage}'),Buffer.from('${imageData}','base64'))"`,
              input.includes(remotePrompt) ? remoteWorkspace : workspacePath
            )
          )
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      const composer = `${activePane} [data-testid="chat-message-input"][contenteditable="true"]`
      const share = `${activePane} ${selector('task-share-as-issue')}`
      const dialog = selector('independent-issue-dialog')
      const description = selector('independent-issue-description')
      const save = selector('independent-issue-save')
      const assistant = `${activePane} ${selector('message-assistant')}`
      await wait(control, selector('runtime-chat-section-new-chat-button'), { visible: true })
      await click(control, selector('runtime-chat-section-new-chat-button'))
      await wait(control, composer, { visible: true })
      await selectE2EModel(control)
      await control.command('fill', composer, { value: prompt })
      await click(control, `${activePane} ${selector('send-message-button')}`)
      await wait(control, assistant, { text: reply, timeoutMs: modelResponseTimeoutMs })
      await waitForWorkbenchDebugState(
        control,
        snapshot => snapshot.pane?.status?.taskExecution?.running === false,
        'The source task must finish before taking the share snapshot',
        modelResponseTimeoutMs
      )
      await wait(control, share, { visible: true })
      const shareLabel = `${share} ${selector('task-share-as-issue-label')}`
      await wait(control, shareLabel, { visible: true })
      await captureScreenshot(control, '01-task-share-entry.png')
      const wideWindow = await control.command('setMainWindowSize', 'body', {
        value: JSON.stringify({ width: 390, height: 700 }),
      })
      try {
        await wait(control, share, { visible: true })
        await wait(control, shareLabel, { visible: false })
        assert.ok(await control.command('getAttribute', share, { value: 'aria-label' }))
        await captureScreenshot(control, '01a-task-share-icon-only.png')
      } finally {
        await control.command('setMainWindowSize', 'body', { value: wideWindow })
      }
      await wait(control, shareLabel, { visible: true })

      // A colleague can discuss an excerpt without getting access to the whole task.
      await click(control, share)
      await wait(control, dialog, { visible: true })
      const title = selector('independent-issue-title')
      assert.match(await control.command('getValue', title), /model error/i)
      await wait(control, `${save}:not(:disabled)`)
      await wait(control, selector('independent-issue-search-people'), { visible: true })
      await wait(control, selector('independent-issue-options'), { visible: true })
      await wait(control, '[data-testid="independent-issue-options"][aria-expanded="false"]')
      await verifyIssueCreationColumns(control)
      await wait(control, selector('issue-participant-self'), { visible: true })
      assert.match(
        await control.command('getText', selector('task-issue-share-visibility')),
        /仅自己可见|Only you can see this issue/
      )
      await captureScreenshot(control, '02-task-share-dialog.png')
      await click(control, selector('independent-issue-options'))
      await wait(control, '[data-testid="independent-issue-options"][aria-expanded="true"]')
      await click(control, selector('independent-issue-options'))
      await wait(control, '[data-testid="independent-issue-options"][aria-expanded="false"]')
      await control.command('fill', title, { value: 'Private model error notes' })
      await click(control, save)
      await wait(control, selector('independent-issue-actions'), { visible: true })
      const privateIssue = (await request('/v1/personal-issues?scope=created')).items.find(
        row => row.title === 'Private model error notes'
      )
      assert.ok(privateIssue)
      assert.deepEqual(privateIssue.metadata.participants, [])
      await request(`/v1/personal-issues/${privateIssue.id}`, {
        token: colleagueToken,
        status: 404,
      })
      await captureScreenshot(control, '02a-task-share-private-result.png')
      await click(control, selector('independent-issue-close'))
      const selectionText = 'response payload is empty'
      await control.command('selectText', `${activePane} [data-testid="message-assistant"]`, {
        value: selectionText,
      })
      await click(control, selector('share-selection-as-issue-button'))
      await wait(control, dialog, { visible: true })
      await wait(control, '[data-testid="task-issue-share-excerpt"][aria-pressed="mixed"]', {
        text: selectionText,
      })
      await wait(control, selector('task-issue-share-highlight'), { text: selectionText })
      await wait(control, selector('task-issue-share-excerpts'), { text: reply })
      await wait(control, selector('task-issue-share-excerpts'), { text: prompt })
      await control.command('fill', title, { value: 'Selected model error excerpt' })
      await click(control, save)
      await wait(control, selector('independent-issue-actions'), { visible: true })
      const selectionIssue = (await request('/v1/personal-issues?scope=created')).items.find(
        row => row.title === 'Selected model error excerpt'
      )
      assert.ok(selectionIssue)
      const selectionDetail = await request(`/v1/personal-issues/${selectionIssue.id}`)
      assert.ok(selectionDetail.description.includes(selectionText))
      assert.ok(!selectionDetail.description.includes(reply))
      await click(control, selector('independent-issue-close'))
      await control.command('selectText', `${activePane} [data-testid="message-assistant"]`, {
        value: selectionText,
      })
      await click(control, selector('share-selection-as-issue-button'))
      await wait(control, dialog, { visible: true })
      await click(control, selector('task-issue-share-whole-message'))
      await click(
        control,
        `${selector('task-issue-share-excerpt')}:has(${selector('task-issue-share-excerpt-content-0')})`
      )
      await control.command('fill', title, { value: 'Whole message with context' })
      await click(control, save)
      await wait(control, selector('independent-issue-actions'), { visible: true })
      const wholeIssue = (await request('/v1/personal-issues?scope=created')).items.find(
        row => row.title === 'Whole message with context'
      )
      assert.ok(wholeIssue)
      const wholeDetail = await request(`/v1/personal-issues/${wholeIssue.id}`)
      assert.ok(wholeDetail.description.includes(reply))
      assert.ok(wholeDetail.description.includes(prompt))
      await click(control, selector('independent-issue-close'))
      await click(control, share)
      await wait(control, dialog, { visible: true })
      await inviteColleague(control)
      await wait(
        control,
        `${selector(`issue-participant-assignee-human:${colleague.id}`)}[aria-pressed="true"]`
      )
      await control.command('fill', title, { value: 'Model error follow-up' })
      await control.command('fill', description, {
        value: 'Please verify the empty response case.',
      })
      const shareContent = selector('task-issue-share-content')
      const gallery = `${shareContent} ${selector('task-issue-share-conversation-files')}`
      await wait(control, `${gallery} ${selector('task-issue-share-thumbnail-image')}`, {
        visible: true,
      })
      await wait(control, `${shareContent} ${selector('task-issue-share-excerpts')}`, {
        visible: true,
      })
      const metrics = async target =>
        JSON.parse(await control.command('getElementMetrics', target))[0]
      const excerptsBounds = await metrics(selector('task-issue-share-excerpts'))
      const galleryBounds = await metrics(gallery)
      const todoBounds = await metrics(description)
      assert.ok(excerptsBounds.bottom < galleryBounds.top && galleryBounds.bottom < todoBounds.top)
      const projectBounds = await metrics(selector('independent-issue-project'))
      assert.ok(projectBounds.right < galleryBounds.left)
      assert.ok(projectBounds.top > excerptsBounds.top)
      await control.command('markElementWithText', selector('task-issue-share-excerpt'), {
        text: reply,
        value: 'share-selected-reply',
      })
      const excerpt = '[data-e2e-anchor-id="share-selected-reply"]'
      const userExcerpt = `${dialog} ${selector('task-issue-share-excerpt')}:not(${excerpt})`
      await click(control, excerpt)
      await wait(
        control,
        `${excerpt}[aria-pressed="true"] ${selector('task-issue-share-excerpt-check')}`
      )
      await wait(control, `${userExcerpt}[aria-pressed="false"]`)
      await captureScreenshot(control, '03b-task-share-single-excerpt.png')
      await click(control, selector('task-issue-share-select-all'))
      await wait(control, `${excerpt}[aria-pressed="true"]`)
      await wait(control, `${userExcerpt}[aria-pressed="true"]`)
      const expand = selector('task-issue-share-all-excerpts')
      const replyContent = `${excerpt} [data-testid^="task-issue-share-excerpt-content-"]`
      const collapsedHeight = (await metrics(replyContent)).height
      await click(control, expand)
      await wait(control, `${expand}[aria-expanded="true"]`)
      assert.ok(
        (await metrics(replyContent)).height > collapsedHeight,
        'Expanding reveals the full excerpt'
      )
      await captureScreenshot(control, '03a-task-share-expanded-multiple.png')
      await click(control, expand)
      await wait(control, `${expand}[aria-expanded="false"]`)
      assert.equal((await metrics(replyContent)).height, collapsedHeight)
      await click(control, userExcerpt)
      await wait(control, `${userExcerpt}[aria-pressed="false"]`)
      await click(control, excerpt)
      await wait(control, `${excerpt}[aria-pressed="false"]`)
      await click(control, excerpt)
      await wait(control, `${excerpt}[aria-pressed="true"]`)
      await control.command('selectFile', selector('task-issue-share-file-input'), {
        filename: generatedImage,
        mimeType: 'image/png',
        value: readFileSync(
          new URL('../../../resources/icons/128x128.png', import.meta.url)
        ).toString('base64'),
      })
      const uploadedThumbnail = `${selector('task-issue-share-local-file-0')} img`
      await wait(control, uploadedThumbnail, { visible: true })
      await captureScreenshot(control, '03e-task-share-gallery.png')
      const previousSize = await control.command('setMainWindowSize', 'body', {
        value: JSON.stringify({ width: 390, height: 700 }),
      })
      try {
        await control.command('scrollIntoView', gallery)
        const [narrowGallery] = JSON.parse(await control.command('getElementMetrics', gallery))
        assert.ok(narrowGallery.scrollWidth > narrowGallery.clientWidth)
        const localPreview = selector('task-issue-share-preview-local-file-0')
        await control.command('scrollIntoView', localPreview)
        const [scrolledGallery] = JSON.parse(await control.command('getElementMetrics', gallery))
        assert.ok(scrolledGallery.scrollLeft > 0, 'Last attachment must be reachable in the row')
        const previewBounds = await metrics(localPreview)
        const removeBounds = await metrics(selector('task-issue-share-remove-file-0'))
        assert.ok(removeBounds.right <= previewBounds.left, 'Attachment actions must not overlap')
        await captureScreenshot(control, '03f-task-share-narrow-gallery.png')
      } finally {
        await control.command('setMainWindowSize', 'body', { value: previousSize })
      }
      await click(control, selector('task-issue-share-preview-local-file-0'))
      await wait(control, `${selector('cloud-file-preview-image')}[alt="preview-example.png"]`, {
        visible: true,
      })
      await captureScreenshot(control, '03c-task-share-image-preview.png')
      const previewClose = selector('cloud-file-preview-close')
      const [closeBounds] = JSON.parse(await control.command('getElementMetrics', previewClose))
      const x = closeBounds.left + closeBounds.width / 2
      const y = closeBounds.top + closeBounds.height / 2
      const headerDrag = `${selector('workbench-main-header')} .electron-titlebar-drag-region`
      if (process.platform === 'darwin') {
        const [dragBounds] = JSON.parse(await control.command('getElementMetrics', headerDrag))
        assert.ok(dragBounds, 'The workbench must have a native titlebar region')
        assert.equal(
          await control.command('getComputedStyleValue', headerDrag, {
            value: '-webkit-app-region',
          }),
          'no-drag',
          `Preview close at (${x}, ${y}) must be clickable over the native titlebar ${JSON.stringify(dragBounds)}`
        )
      }
      await control.command('clickAt', 'body', { value: JSON.stringify({ x, y }) })
      await wait(control, selector('cloud-file-preview-dialog'), { visible: false })
      if (process.platform === 'darwin') {
        await wait(
          control,
          'body[data-collaboration-modal-open]:not([data-wework-file-preview-open])'
        )
        assert.equal(
          await control.command('getComputedStyleValue', headerDrag, {
            value: '-webkit-app-region',
          }),
          'no-drag',
          'The underlying Issue dialog must still block native window dragging'
        )
      }
      await click(control, selector('task-issue-share-remove-file-0'))
      await selectAttachment(control, 'draft.txt', 'Do not share this draft')
      await click(control, selector('task-issue-share-remove-file-0'))
      await wait(control, selector('task-issue-share-conversation-files'), {
        text: generatedFilename,
      })
      const fileTile = `${gallery} li:has([data-tooltip-label="${generatedFilename}"])`
      const fileSelection = `${fileTile} button[aria-pressed]`
      await click(control, `${fileTile} button[data-testid^="task-issue-share-preview-"]`)
      await wait(control, selector('cloud-file-preview-text'), { text: generatedContent })
      await captureScreenshot(control, '03d-task-share-file-preview.png')
      await click(control, selector('cloud-file-preview-close'))
      await wait(control, selector('cloud-file-preview-dialog'), { visible: false })
      await wait(control, `${fileSelection}[aria-pressed="false"]`)
      await wait(control, `${excerpt}[aria-pressed="true"]`)
      assert.equal(await control.command('getValue', title), 'Model error follow-up')
      await click(control, fileSelection)
      await wait(
        control,
        `${fileSelection}[aria-pressed="true"] ${selector('task-issue-share-selected-file')}`
      )
      assert.match(
        await control.command('getText', selector('task-issue-share-selection-count')),
        /(?:已选 1 个文件 · 1 段会话|Files 1, excerpts 1)/
      )
      await captureScreenshot(control, '03-task-share-selected-content.png')
      await click(control, save)
      await wait(control, selector('independent-issue-actions'), { visible: true })
      await captureScreenshot(control, '04-task-share-independent-result.png')
      const mine = await request('/v1/personal-issues?scope=created')
      const issue = mine.items.find(item => item.title === 'Model error follow-up')
      assert.ok(issue, 'The shared issue must be saved without a project')
      assert.equal(issue.assignee_id, colleague.id)
      assert.equal(
        (await request('/v1/me/issue-assignment-count', { token: colleagueToken })).count,
        1
      )
      assert.equal(
        (await request('/v1/me/issue-assignment-count', { token: outsiderToken })).count,
        0
      )
      assert.match(issue.description, /Please verify the empty response case/)
      assert.ok(issue.description.includes(reply))
      assert.match(issue.description, /(?:助手|Assistant) · /)
      assert.ok(!issue.description.includes(prompt), 'Unchecked user message must stay private')
      const participating = await request('/v1/personal-issues?scope=participating', {
        token: colleagueToken,
      })
      assert.ok(participating.items.some(row => row.id === issue.id))
      await request(`/v1/personal-issues/${issue.id}`, { token: colleagueToken })
      await request(`/v1/personal-issues/${issue.id}`, { token: outsiderToken, status: 404 })
      const files = issue.metadata.share.files
      assert.deepEqual(
        files.map(file => file.filename),
        [generatedFilename]
      )
      assert.ok(!Object.hasOwn(files[0], 'object_key'))
      const card = selector(`independent-issue-attachment-${files[0].id}`)
      const [tile] = JSON.parse(
        await control.command('getElementMetrics', `.task-detail-rail-file:has(${card})`)
      )
      const [preview] = JSON.parse(
        await control.command('getElementMetrics', `${card} .task-detail-rail-preview`)
      )
      assert.ok(
        Math.abs(preview.width - (tile.width - 2)) <= 1,
        'The shared attachment thumbnail must fill its card between the two borders'
      )
      const attachment = `/v1/personal-issues/${issue.id}/attachments/${files[0].id}`
      await assertAttachment(attachment, colleagueToken, 200, generatedContent)
      await assertAttachment(attachment, outsiderToken, 404)
      const issueAttachments = await request(`/v1/loop-items/${issue.id}/attachments`, {
        token: colleagueToken,
      })
      assert.deepEqual(
        issueAttachments.map(file => file.id),
        [files[0].id]
      )
      const attachmentContent = `/v1/loop-item-attachments/${files[0].id}/content`
      await assertAttachment(attachmentContent, colleagueToken, 200, generatedContent)
      await assertAttachment(attachmentContent, outsiderToken, 404)
      const sourcePath = `/v1/personal-issues/${issue.id}/source`
      const source = await request(sourcePath)
      assert.ok(source.device_id && source.task_id)
      await openIssueLinkedTasks(control, target => `${dialog} ${target}`)
      await click(control, selector('issue-link-existing-task'))
      await control.command('fill', selector('issue-existing-task-search'), {
        value: source.task_id,
      })
      const knownTask = `${selector('issue-existing-task-picker')} button[data-testid$="-${source.task_id}"]`
      await click(control, knownTask)
      await wait(control, selector('cloud-todo-execution-task-count'), { text: '1' })
      const [binding] = await request(`/v1/loop-items/${issue.id}/tasks`)
      assert.equal(binding.task_id, source.task_id)
      const oldest = JSON.parse(
        await control.command('getLocalRuntimeTranscript', 'body', {
          value: JSON.stringify({
            taskId: source.task_id,
            afterCursor: 'start',
            limit: 1,
            includeFullContent: true,
          }),
        })
      )
      assert.equal(oldest.hasMoreBefore, false)
      assert.ok(JSON.stringify(oldest.messages).includes(prompt))
      await request(sourcePath, { token: colleagueToken, status: 404 })
      const oversizedShare = new FormData()
      oversizedShare.set(
        'metadata',
        JSON.stringify({
          request_id: crypto.randomUUID(),
          source: { device_id: source.device_id, task_id: source.task_id, title: source.title },
          issue: { title: 'Share outside attachment count limit' },
        })
      )
      for (let index = 0; index < 101; index++) {
        oversizedShare.append('file', new Blob(), `empty-${index}.txt`)
      }
      const rejected = await fetch(`${cloud.backendUrl}/api/v1/personal-issues/share`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cloud.authToken}` },
        body: oversizedShare,
      })
      assert.equal(rejected.status, 422)
      assert.match((await rejected.json()).detail, /at most 100 attachments/)
      const inbox = await request('/v1/wework-notifications?category=collaboration', {
        token: colleagueToken,
      })
      const notices = inbox.items.filter(
        item => item.kind === 'issue_shared' && item.payload.personalIssueId === issue.id
      )
      assert.equal(notices.length, 1)
      assert.equal(notices[0].url, `wework://personal-issues/${issue.id}`)
      await click(control, selector('independent-issue-close'))
      if (process.platform === 'darwin') {
        await wait(
          control,
          'body:not([data-collaboration-modal-open]):not([data-wework-file-preview-open])'
        )
        assert.equal(
          await control.command('getComputedStyleValue', headerDrag, {
            value: '-webkit-app-region',
          }),
          'drag',
          'Closing both the preview and the Issue dialog must restore window dragging'
        )
      }
      await click(control, selector('task-linked-issues'))
      await wait(control, selector(`task-linked-issue-${issue.id}`), { visible: true })
      // The first private share is last in the newest-first list of four issues.
      const lastLink = `task-linked-issue-${privateIssue.id}`
      await verifyLinkedIssueMenu(control, lastLink, uiTimeoutMs)
      await captureScreenshot(control, '04a-task-linked-issue.png')
      await click(control, selector(lastLink))
      await wait(control, `${dialog}[aria-label=${JSON.stringify(privateIssue.title)}]`, {
        visible: true,
      })
      await click(control, selector('independent-issue-open-source'))
      await wait(control, dialog, { visible: false })
      await click(control, selector('task-linked-issues'))
      await click(control, selector(`task-linked-issue-${issue.id}`))
      await wait(control, selector('independent-issue-open-source'), { visible: true })
      await click(control, selector('independent-issue-open-source'))
      await wait(control, assistant, { text: reply })
      await wait(control, dialog, { visible: false })
      const revoked = await request(`/v1/personal-issues/${issue.id}`, {
        method: 'PATCH',
        body: {
          title: issue.title,
          description: issue.description,
          status: issue.status,
          priority: issue.priority,
          assignee_id: null,
          due_at: issue.metadata.due_at,
          participants: [],
          version: issue.version,
        },
      })
      await assertAttachment(attachment, colleagueToken, 404)
      await assertAttachment(attachment, cloud.authToken, 200, generatedContent)

      // Sharing to a project uses its normal creation and visibility rules.
      await click(control, share)
      await wait(control, dialog, { visible: true })
      await inviteColleague(control)
      await control.command('fill', title, { value: 'Project model error follow-up' })
      await control.command('fill', description, { value: 'Review this with the project team.' })
      await selectProject(control, project)
      await wait(control, selector('issue-project-scope'), { visible: true })
      await wait(control, selector('independent-issue-search-people'), { visible: true })
      await inviteColleague(control, projectAssignee)
      await wait(
        control,
        `${selector(`issue-participant-assignee-human:${colleague.id}`)}[aria-pressed="true"]`
      )
      await click(control, selector(`issue-participant-assignee-human:${projectAssignee.id}`))
      await selectAttachment(control, 'project-notes.txt', 'Project reproduction')
      const recipientColumn = await metrics(selector('issue-participants'))
      const searchField = await metrics(selector('independent-issue-search-people'))
      const sharedContent = await metrics(selector('task-issue-share-content'))
      assert.ok(searchField.right <= recipientColumn.right)
      assert.ok(recipientColumn.right < sharedContent.left)
      await captureScreenshot(control, '05-task-share-project-audience.png')
      await click(control, save)
      const viewIssue = selector('task-share-view-project-issue')
      await wait(control, viewIssue, { visible: true })
      await wait(control, assistant, { text: reply })
      await captureScreenshot(control, '06-task-share-project-result.png')
      const projectItems = await request(`/v1/cloud-projects/${project.id}/loop-items`, {
        token: colleagueToken,
      })
      const shared = projectItems.items.find(item => item.title === 'Project model error follow-up')
      assert.ok(shared, 'A project member must see the issue on its board')
      assert.equal(shared.description, 'Review this with the project team.')
      const assignedIssue = await request(`/v1/loop-items/${shared.id}`, {
        token: projectAssigneeToken,
      })
      const assignmentId = assignedIssue.human_task_binding?.assignmentId
      assert.ok(assignmentId, 'The project assignee must have the normal Issue assignment binding')
      const assigneeIntake = await request('/v1/stand-in-issue-events', {
        token: projectAssigneeToken,
      })
      assert.deepEqual(
        assigneeIntake.events
          .filter(({ payload }) => payload.itemId === shared.id)
          .map(({ payload }) => payload),
        [{ assignmentId, itemId: shared.id, projectId: String(project.id) }]
      )
      const inviteeIntake = await request('/v1/stand-in-issue-events', { token: colleagueToken })
      assert.ok(inviteeIntake.events.every(({ payload }) => payload.itemId !== shared.id))
      const projectFiles = await request(`/v1/loop-items/${shared.id}/attachments`, {
        token: colleagueToken,
      })
      const [projectFile] = Array.isArray(projectFiles) ? projectFiles : projectFiles.items
      assert.equal(projectFile.display_name, 'project-notes.txt')
      assert.match(projectFile.sha256, /^[a-f0-9]{64}$/)
      await assertAttachment(
        `/v1/loop-item-attachments/${projectFile.id}/content`,
        colleagueToken,
        200,
        'Project reproduction'
      )
      await assertAttachment(
        `/v1/loop-item-attachments/${projectFile.id}/content`,
        outsiderToken,
        404
      )
      const projectInbox = await request('/v1/wework-notifications?category=collaboration', {
        token: colleagueToken,
      })
      assert.ok(
        projectInbox.items.some(
          item => item.kind === 'issue_shared' && item.payload.itemId === shared.id
        )
      )
      await request(`/v1/loop-items/${shared.id}`, { token: outsiderToken, status: 404 })
      const personalAfterProject = await request('/v1/personal-issues?scope=created')
      assert.ok(!personalAfterProject.items.some(item => item.title === shared.title))
      // Restricted projects retain their own visibility and get a truthful receipt.
      await click(control, share)
      await wait(control, dialog, { visible: true })
      await control.command('fill', title, { value: 'Restricted model error follow-up' })
      await selectProject(control, restrictedProject)
      assert.match(
        await control.command('getText', selector('issue-project-scope')),
        /相关人员|people involved/
      )
      assert.match(await control.command('getText', save), /^(创建事项|Create Issue)$/i)
      await captureScreenshot(control, '07-task-share-restricted-audience.png')
      await click(control, save)
      await wait(control, viewIssue, { visible: true })
      await captureScreenshot(control, '08-task-share-restricted-result.png')
      assert.match(
        await control.command('getText', selector('transient-notice')),
        /添加协作者|add collaborators/
      )
      const restricted = await request(`/v1/cloud-projects/${restrictedProject.id}/loop-items`, {
        token: colleagueToken,
      })
      assert.ok(!restricted.items.some(item => item.title === 'Restricted model error follow-up'))
      await click(control, viewIssue)
      await wait(control, selector('cloud-todo-detail-close'), { visible: true })
      await wait(control, 'body', { text: 'Restricted model error follow-up' })
      await wait(control, selector('independent-issue-open-source'), { visible: true })
      await captureScreenshot(control, '09-task-share-project-detail.png')
      await click(control, selector('independent-issue-open-source'))
      await wait(control, assistant, { text: reply })
      await wait(control, selector('cloud-todo-detail-close'), { visible: false })
      await wait(control, selector('task-linked-issues'), { visible: true })
      await captureScreenshot(control, '10-task-share-back-to-conversation.png')

      const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      const sourceTaskId = snapshot.workbench.currentRuntimeTask.taskId
      await restartDesktopApp(async () => {
        const task = readPersistedRuntimeWorkTask(executorHome, sourceTaskId)
        assert.ok(task?.thread_id, 'The completed source conversation must have native history')
        seedNativeTerminalHistory(codexSqliteHome, task.thread_id)
        writeStoppedRunningHistoryFixtures(executorHome, [task])
      })
      const sourceRow = selector(`runtime-local-task-row-${sourceTaskId}`)
      await wait(control, sourceRow, { visible: true })
      await click(control, sourceRow)
      await wait(control, assistant, {
        text: `Native search answer ${TERMINAL_HISTORY_TURN_COUNT - 1}`,
        timeoutMs: modelResponseTimeoutMs,
      })
      await click(control, share)
      await wait(control, selector('task-issue-share-excerpt-content-0'), { text: prompt })
      await wait(control, selector('task-issue-share-excerpt-content-1'), {
        text: `Native search answer ${TERMINAL_HISTORY_TURN_COUNT - 1}`,
      })
      const historyExcerpt = selector('task-issue-share-excerpt')
      assert.equal(Number(await control.command('getElementCount', historyExcerpt)), 2)
      const earlierMessages = selector('task-issue-share-all-excerpts')
      const firstMessage = await metrics(selector('task-issue-share-excerpt-content-0'))
      const lastMessage = await metrics(selector('task-issue-share-excerpt-content-1'))
      const loadGap = await metrics(earlierMessages)
      assert.ok(firstMessage.bottom <= loadGap.top && loadGap.bottom <= lastMessage.top)
      await click(
        control,
        `${historyExcerpt}:has(${selector('task-issue-share-excerpt-content-1')})`
      )
      await captureScreenshot(control, '10a-task-share-real-history-start.png')
      await click(control, selector('task-issue-share-all-excerpts'))
      await wait(control, '[data-testid="task-issue-share-all-excerpts"][aria-expanded="true"]')
      await wait(control, selector('task-issue-share-excerpts'), { text: 'Native search prompt' })
      const firstPageSize = Number(await control.command('getElementCount', historyExcerpt))
      assert.ok(firstPageSize > 2 && firstPageSize < TERMINAL_HISTORY_TURN_COUNT)
      await click(control, selector('task-issue-share-collapse-excerpts'))
      await wait(control, `${earlierMessages}[aria-expanded="false"]`)
      assert.equal(Number(await control.command('getElementCount', historyExcerpt)), 2)
      await click(control, earlierMessages)
      await wait(control, `${earlierMessages}[aria-expanded="true"]`)
      assert.equal(Number(await control.command('getElementCount', historyExcerpt)), firstPageSize)
      await click(control, selector('task-issue-share-all-excerpts'))
      await wait(control, selector(`task-issue-share-excerpt-content-${firstPageSize}`))
      assert.equal(
        Number(await control.command('getElementCount', `${historyExcerpt}[aria-pressed="true"]`)),
        1
      )
      await captureScreenshot(control, '10b-task-share-earlier-pages.png')
      await click(control, selector('independent-issue-close'))

      await wait(control, selector('independent-issue-discard-dialog'), { visible: true })
      await click(control, selector('independent-issue-discard-confirm'))
      await wait(control, dialog, { visible: false })

      // A search page owns its selection even when that message is outside the pane window.
      const historicalQuery = `Native search answer ${TERMINAL_HISTORY_TURN_COUNT - 100}`
      const historicalFragment = historicalQuery.slice('Native '.length)
      // Open the real search UI through its renderer key handler.
      await control.command('press', composer, {
        key: `${process.platform === 'darwin' ? 'Meta' : 'Control'}+F`,
      })
      await wait(control, selector('conversation-find-input'), { visible: true })
      await control.command('fill', selector('conversation-find-input'), { value: historicalQuery })
      await wait(control, assistant, { text: historicalQuery })
      await control.command('markElementWithText', assistant, {
        text: historicalQuery,
        value: 'share-history-search-source',
      })
      await control.command('selectText', '[data-e2e-anchor-id="share-history-search-source"]', {
        value: historicalFragment,
      })
      await click(control, selector('share-selection-as-issue-button'))
      await wait(control, selector('task-issue-share-highlight'), {
        text: historicalFragment,
        visible: true,
      })
      await control.command('fill', title, { value: 'Historical search excerpt' })
      await click(control, save)
      await wait(control, selector('independent-issue-actions'), { visible: true })
      const searchIssue = (await request('/v1/personal-issues?scope=created')).items.find(
        row => row.title === 'Historical search excerpt'
      )
      assert.ok(searchIssue)
      const searchDetail = await request(`/v1/personal-issues/${searchIssue.id}`)
      assert.ok(searchDetail.description.includes(historicalFragment))
      assert.ok(!searchDetail.description.includes(historicalQuery))
      await captureScreenshot(control, '10c-share-search-result.png')
      await click(control, selector('independent-issue-close'))
      await click(control, selector('conversation-find-close-button'))

      await verifyRemoteShare(control)
      const { deviceId } = JSON.parse(await control.command('getLocalExecutorStatus', 'body'))
      await initializeFixtureAssistant(cloud.backendUrl, colleagueToken, deviceId)
      await switchPersonalPluginAccount(control, { ...cloud, authToken: colleagueToken })
      await prepareStandInOnboardingFixture(control, cloud, uiTimeoutMs, colleagueToken)
      assert.equal(
        (await request('/v1/me/issue-assignment-count', { token: colleagueToken })).count,
        0
      )
      const boardTab = `[data-workspace-tab-content][aria-hidden="false"] ${selector('workspace-tab-select-fixed-board')}`
      const badge = `${boardTab} ${selector('workspace-tab-issue-assignment-count')}`
      await wait(control, `${boardTab} [data-issue-assignment-count="0"]`, { visible: true })
      assert.equal(Number(await control.command('getElementCount', badge)), 0)
      const userId = colleague.id
      const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, uiTimeoutMs)
      const model = catalog.models.find(item => item.runtime === 'codex' && item.is_default)
      assert.ok(model, 'The assignee must have the real E2E runner model registration')
      const settings = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId },
        uiTimeoutMs
      )
      const reviewer = standInRoleFixture(settings.executionDeviceId)
      settings.roles.push(reviewer)
      Object.assign(reviewer, {
        enabled: true,
        name: reviewerName,
        prompt: reviewPrompt,
        model,
        collaboration: {
          ...reviewer.collaboration,
          enabled: true,
          includeIndependentIssues: true,
          allProjects: false,
          projects: [],
          policy: {
            automatic: true,
            askBeforeAct: false,
            immediate: true,
            sessionStrategy: 'independent',
          },
        },
      })
      const saved = await requestExecutor(
        control,
        'runtime.stand_in.personal.save',
        { userId, settings },
        uiTimeoutMs
      )
      assert.ok(
        saved.roles[0].independentIssuesEnabledAfter,
        'Enable the assistant rule before assigning'
      )
      await click(control, boardTab)
      await click(control, selector('collaboration-primary-home'))
      await wait(control, selector('personal-home-empty'), { visible: true })

      // Starting from an empty inbox needs only a title and keeps the issue private.
      await wait(control, selector('personal-home-browse-templates'), { visible: true })
      await click(control, selector('personal-home-create-issue'))
      await wait(control, title, { visible: true })
      assert.equal(await control.command('getValue', title), '')
      await wait(control, `${save}:disabled`, { visible: true })
      await control.command('fill', title, { value: 'Review my notes' })
      await wait(control, `${save}:enabled`, { visible: true })
      assert.match(
        await control.command('getText', selector('task-issue-share-visibility')),
        /仅自己可见|Only you can see this issue/
      )
      await click(control, selector('independent-issue-editor-cancel'))
      await click(control, selector('independent-issue-discard-confirm'))
      await wait(control, dialog, { visible: false })

      await request(`/v1/personal-issues/${issue.id}`, {
        method: 'PATCH',
        body: {
          title: revoked.title,
          description: revoked.description,
          status: revoked.status,
          priority: revoked.priority,
          assignee_id: colleague.id,
          due_at: revoked.metadata.due_at,
          participants: [colleague.id],
          version: revoked.version,
        },
      })
      await wait(control, badge, { text: '1', visible: true })
      await wait(control, selector('personal-home-items-region'), {
        text: revoked.title,
        visible: true,
      })
      await captureScreenshot(control, '11-assignee-collaboration-tab.png')
      await click(control, boardTab)
      await click(control, selector('personal-home-scope-assigned'))
      await wait(control, '[data-testid="personal-home-scope-assigned"][aria-pressed="true"]')
      await wait(control, '[data-testid="personal-home-items-region"][aria-busy="false"]', {
        text: revoked.title,
        visible: true,
      })
      const deadline = Date.now() + Math.min(modelResponseTimeoutMs, 45000)
      const commentsPath = `/v1/personal-issues/${issue.id}/comments`
      let published = []
      do {
        const comments = await request(commentsPath, { token: cloud.authToken })
        published = comments.filter(comment => comment.body === reviewReply)
        if (published.length) break
        await new Promise(resolve => setTimeout(resolve, 250))
      } while (Date.now() < deadline)
      assert.equal(
        published.length,
        1,
        'The assignee’s preconfigured assistant must publish one result'
      )
      // The sender sees the person and AI attribution. Only the assignee sees the private role.
      assert.equal(published[0].assistant_name, 'AI')
      assert.equal(published[0].author_id, userId)
      const assigneeComments = await request(commentsPath, { token: colleagueToken })
      const ownReply = assigneeComments.find(comment => comment.id === published[0].id)
      assert.ok(ownReply, 'Both accounts must see the same published reply')
      assert.equal(ownReply.assistant_name, reviewerName)
      assert.equal(ownReply.author_id, userId)
      assert.equal(ownReply.body, reviewReply)
      await click(control, selector(`independent-issue-${issue.id}`))
      const reviewArticle = `${dialog} article:has([role="img"][aria-label])`
      await wait(control, reviewArticle, { text: reviewReply })
      await control.command('scrollIntoView', reviewArticle, { visible: true })
      await wait(control, reviewArticle, { text: reviewReply, visible: true })
      await wait(control, reviewArticle, { text: reviewerName, visible: true })
      await wait(control, `${reviewArticle} [role="img"][aria-label]`, { visible: true })
      await captureScreenshot(control, '12-assigned-independent-issue-assistant-reply.png')

      await click(control, selector('independent-issue-close'))
      await click(control, selector('collaboration-primary-home'))
      await wait(control, selector('personal-home'), { visible: true })
      await click(control, selector('personal-home-tab-stand-in'))
      await click(control, selector('personal-home-assistant-view-toggle'))
      await wait(control, selector(`personal-home-role-${reviewer.id}`), {
        text: revoked.title,
        visible: true,
      })

      // A selected fragment in a middle message retains context, order and explicit scope.
      await click(control, selector('workspace-tab-select-fixed-task'))
      await click(control, selector('runtime-chat-section-new-chat-button'))
      await wait(control, composer, { visible: true })
      await selectE2EModel(control)
      await control.command('fill', composer, { value: selectionStoryPrompt })
      await click(control, `${activePane} ${selector('send-message-button')}`)
      await wait(control, assistant, {
        text: 'End of the original source message.',
        timeoutMs: modelResponseTimeoutMs,
      })
      await waitForWorkbenchDebugState(
        control,
        snapshot => snapshot.pane?.status?.taskExecution?.running === false,
        'The selection source turn must finish',
        uiTimeoutMs
      )
      await control.command('fill', composer, { value: selectionStoryFollowup })
      await click(control, `${activePane} ${selector('send-message-button')}`)
      await wait(control, assistant, {
        text: selectionStoryLast,
        timeoutMs: modelResponseTimeoutMs,
      })
      await waitForWorkbenchDebugState(
        control,
        snapshot => snapshot.pane?.status?.taskExecution?.running === false,
        'The later selection-story turn must finish',
        uiTimeoutMs
      )
      await control.command('markElementWithText', assistant, {
        text: 'End of the original source message.',
        value: 'selection-story-source',
      })
      await control.command(
        'selectText',
        '[data-e2e-anchor-id="selection-story-source"] pre code',
        { value: selectionStoryText }
      )
      await click(control, selector('share-selection-as-issue-button'))
      await wait(control, dialog, { visible: true })
      const partialRow = '[data-testid="task-issue-share-excerpt"][aria-pressed="mixed"]'
      await wait(control, partialRow, { text: 'End of the original source message.' })
      await wait(control, selector('task-issue-share-highlight'), {
        text: selectionStoryText,
        visible: true,
      })
      const selectedBounds = await metrics(selector('task-issue-share-highlight'))
      const listBounds = await metrics(selector('task-issue-share-message-list'))
      assert.ok(
        selectedBounds.top >= listBounds.top && selectedBounds.bottom <= listBounds.bottom,
        'Opening share must reveal the actual highlighted code fragment'
      )
      const previewText = await control.command(
        'getText',
        selector('task-issue-share-message-list')
      )
      assert.ok(
        previewText.indexOf(selectionStoryPrompt) <
          previewText.indexOf('End of the original source message.')
      )
      assert.ok(
        previewText.indexOf('End of the original source message.') <
          previewText.indexOf(selectionStoryLast),
        'The selected middle message must stay before the last message'
      )
      assert.ok(!previewText.includes('.pierre-code-block'))
      assert.ok(!previewText.includes('复制代码'))
      await wait(control, '[data-testid="task-issue-share-excerpt"][aria-pressed="mixed"]', {
        visible: true,
      })
      const partialBounds = await metrics(selector('task-issue-share-excerpt-partial'))
      assert.ok(
        partialBounds.top >= listBounds.top && partialBounds.bottom <= listBounds.bottom,
        'The partial-state indicator must stay inside the message viewport'
      )
      const rangeToggleBounds = await metrics(selector('task-issue-share-whole-message'))
      assert.ok(
        rangeToggleBounds.top >= listBounds.top && rangeToggleBounds.bottom <= listBounds.bottom,
        'The range toggle must stay visible beside a long selected message'
      )
      await captureScreenshot(control, '13-selection-story-partial.png')
      await click(control, selector('task-issue-share-whole-message'))
      await wait(control, '[data-testid="task-issue-share-excerpt"][aria-pressed="true"]', {
        text: 'End of the original source message.',
      })
      await control.command('markElementWithText', selector('task-issue-share-excerpt'), {
        text: 'End of the original source message.',
        value: 'selection-story-preview',
      })
      const sourcePreview = '[data-e2e-anchor-id="selection-story-preview"]'
      await click(control, sourcePreview)
      await wait(control, `${sourcePreview}[aria-pressed="false"]`)
      await click(control, sourcePreview)
      await wait(control, `${sourcePreview}[aria-pressed="mixed"]`)
      await control.command('markElementWithText', selector('task-issue-share-excerpt'), {
        text: selectionStoryLast,
        value: 'selection-story-last-message',
      })
      await click(control, '[data-e2e-anchor-id="selection-story-last-message"]')
      await control.command('fill', title, { value: 'Middle-message fragment with later context' })
      await click(control, save)
      await wait(control, selector('independent-issue-actions'), { visible: true })
      const storyIssue = (
        await request('/v1/personal-issues?scope=created', { token: colleagueToken })
      ).items.find(row => row.title === 'Middle-message fragment with later context')
      assert.ok(storyIssue)
      const storyDetail = await request(`/v1/personal-issues/${storyIssue.id}`, {
        token: colleagueToken,
      })
      assert.ok(storyDetail.description.includes(selectionStoryText))
      assert.ok(storyDetail.description.includes(selectionStoryLast))
      assert.ok(
        storyDetail.description.indexOf(selectionStoryText) <
          storyDetail.description.indexOf(selectionStoryLast)
      )
      assert.ok(!storyDetail.description.includes('/Users/example/'))
      assert.ok(!storyDetail.description.includes('Context paragraph'))
      await captureScreenshot(control, '14-selection-story-saved.png')
      await click(control, selector('independent-issue-close'))
      await selectWorkbenchTheme(control, { mode: 'dark' })
      await wait(control, assistant, { text: selectionStoryLast })
      const userFragment = 'SELECTION_SHARE_FOLLOWUP'
      await control.command('selectText', `${activePane} [data-testid="message-user"]`, {
        value: userFragment,
      })
      await click(control, selector('share-selection-as-issue-button'))
      await wait(control, selector('task-issue-share-highlight'), {
        text: userFragment,
        visible: true,
      })
      await wait(control, '[data-testid="task-issue-share-excerpt"][aria-pressed="mixed"]', {
        visible: true,
      })
      await captureScreenshot(control, '15-selection-story-dark.png')
      await control.command('fill', title, { value: 'User fragment in dark mode' })
      await click(control, save)
      await wait(control, selector('independent-issue-actions'), { visible: true })
      const userIssue = (
        await request('/v1/personal-issues?scope=created', { token: colleagueToken })
      ).items.find(row => row.title === 'User fragment in dark mode')
      assert.ok(userIssue)
      const userDetail = await request(`/v1/personal-issues/${userIssue.id}`, {
        token: colleagueToken,
      })
      assert.match(userDetail.description, /^(?:你|You) · SELECTION_SHARE_FOLLOWUP$/)
      await captureScreenshot(control, '16-user-selection-saved-dark.png')
      await click(control, selector('independent-issue-close'))

      const localNames = ['Share source A', 'Share source B']
      for (const name of localNames) {
        const path = join(workspacePath, name)
        await mkdir(path, { recursive: true })
        await control.command('seedLocalProject', 'body', { value: JSON.stringify({ name, path }) })
      }
      await reloadMainWindow(control)
      const openNewProjectTaskShare = async (name, expectedTarget) => {
        const { projectId } = await waitForSingleProjectByTitle(control, name, name, uiTimeoutMs)
        const row = selector(`project-row-${projectId}`)
        await control.command('hover', row)
        await click(control, `${row} ${selector('project-new-conversation-button')}`)
        await selectE2EModel(control)
        await control.command('fill', composer, { value: reviewPrompt })
        await click(control, `${activePane} ${selector('send-message-button')}`)
        await wait(control, assistant, { text: reviewReply, timeoutMs: modelResponseTimeoutMs })
        await click(control, share)
        await wait(control, dialog, { visible: true })
        await wait(control, selector('issue-project-loading'), { visible: false })
        assert.equal(
          Number(await control.command('getElementCount', selector('issue-project-retry'))),
          0
        )
        await wait(
          control,
          `${selector('independent-issue-project')}:enabled[data-value="${expectedTarget}"]`
        )
      }
      await openNewProjectTaskShare(localNames[0], '')
      await selectProject(control, project)
      await click(control, selector('independent-issue-close'))
      await click(control, selector('independent-issue-discard-confirm'))
      await openNewProjectTaskShare(localNames[1], '')
      await click(control, selector('independent-issue-close'))
      await reloadMainWindow(control)
      await openNewProjectTaskShare(localNames[0], project.id)
      await click(control, selector('independent-issue-close'))
      await wait(control, dialog, { visible: false })
    },
  }
}
