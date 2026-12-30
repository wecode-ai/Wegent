import { loadedCompactionModelUrl } from './loaded-compaction-profile.mjs'
import { conversationReferenceReadEvents } from '../modules/conversation-reference-model.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { readRequestBody as readJson } from '../modules/response-protocol.mjs'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { runtimeCompletionReceiptPatterns } from '../modules/runtime-task-evidence.mjs'

import {
  functionCall,
  requestAdvertisesShellTool,
  requestContainsToolOutput,
  selectShellToolCommand,
} from '../modules/response-protocol.mjs'
import { sendPrompt } from '../modules/conversation-navigation.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import {
  ACTIVE_SEND_BUTTON_SELECTOR,
  DEFAULT_STEP_TIMEOUT_MS,
  selectE2EModel,
  waitForLogPattern,
} from '../modules/shared.mjs'

const ACTIVE_WORKBENCH_SELECTOR =
  '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const COMPOSER_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"][contenteditable="true"]`
const SOURCE_PROMPT = 'WEWORK_CONVERSATION_REFERENCE_SOURCE: remember the launch code ORBIT-42.'
const SOURCE_COMPLETION = 'SOURCE_CONVERSATION_COMPLETE: the launch code is ORBIT-42.'
const TARGET_COMPLETION = 'REFERENCED_CONVERSATION_CONTEXT_RECEIVED'
const CLOUD_ISSUE_TITLE = 'Conversation mention Issue fixture'
const CLOUD_BOUND_ISSUE_TITLE = 'Task-bound Issue fixture'
const RIGHT_PANEL = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="right-workspace-panel-shell"]`
const CLOUD_ISSUE_PANEL = `${RIGHT_PANEL}[aria-hidden="false"] [data-testid="work-item-context-panel"]`

function cloudIssueHref({ project, issue }) {
  return `cloud://projects/${encodeURIComponent(project.id)}/todos/${encodeURIComponent(issue.id)}`
}

async function verifyCloudIssueLinks(control, href, taskTabTestId, timeoutMs) {
  const links = [
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid^="sent-cloud-token-"][href="${href}"]`,
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="assistant-markdown-link"][href="${href}"]`,
  ]
  for (const link of links) {
    await control.command('clickWhenEnabled', link, { timeoutMs })
    await control.command('waitFor', CLOUD_ISSUE_PANEL, {
      text: CLOUD_ISSUE_TITLE,
      timeoutMs,
    })
    await control.command('waitFor', `[data-testid="${taskTabTestId}"][aria-selected="true"]`, {
      timeoutMs,
    })
    await control.command(
      'clickWhenEnabled',
      '[data-testid="right-workspace-work-item-tab-close-button"]',
      { timeoutMs }
    )
    await control.command('waitFor', CLOUD_ISSUE_PANEL, { visible: false, timeoutMs })
  }
}

async function associateTaskWithIssue(control, { project, boundIssue }, timeoutMs) {
  const picker = `${ACTIVE_WORKBENCH_SELECTOR} :is([data-testid="work-item-change-board"], [data-testid="project-space-context-pill"][aria-haspopup="dialog"])`
  const option = `[data-testid="work-item-context-menu"] [data-project-space-key=${JSON.stringify(`backend:${project.id}`)}]`
  const target = `[data-testid="task-board-association-item-${boundIssue.id}"]`
  const confirm = '[data-testid="task-board-move-confirm"]'
  const boundContext = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="project-space-context-pill"][data-tooltip-label^=${JSON.stringify(boundIssue.title)}]`
  await control.command('clickWhenEnabled', picker, { timeoutMs })
  await control.command('clickWhenEnabled', option, { timeoutMs })
  await control.command('clickWhenEnabled', target, { timeoutMs })
  await control.command('waitFor', `${confirm}, ${boundContext}`, { visible: true, timeoutMs })
  if (Number(await control.command('getElementCount', confirm, { visible: true }))) {
    await control.command('clickWhenEnabled', confirm, { timeoutMs })
  }
  await control.command('waitFor', boundContext, { visible: true, timeoutMs })
  await control.command('waitFor', '[data-testid="task-board-association-dialog"]', {
    visible: false,
    timeoutMs,
  })
}

async function verifyReferenceToBoundIssueToggle(control, href, boundTitle, timeoutMs) {
  const details = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="work-item-open-details"]`
  const link = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="assistant-markdown-link"][href="${href}"]`
  await control.command('clickWhenEnabled', link, { timeoutMs })
  await control.command('waitFor', CLOUD_ISSUE_PANEL, { text: CLOUD_ISSUE_TITLE, timeoutMs })
  await control.command('clickWhenEnabled', `${details}[aria-expanded="false"]`, { timeoutMs })
  await control.command('waitFor', CLOUD_ISSUE_PANEL, { text: boundTitle, timeoutMs })
  await control.command('clickWhenEnabled', `${details}[aria-expanded="true"]`, { timeoutMs })
  await control.command('waitFor', `${RIGHT_PANEL}[data-panel-present="false"]`, { timeoutMs })
  await control.command('waitFor', `${details}[aria-expanded="false"]`, {
    visible: true,
    timeoutMs,
  })
}

const LARGE_SOURCE_PROMPT =
  'WEWORK_CONVERSATION_REFERENCE_LARGE_SOURCE: preserve only this visible conversation.'
const LARGE_SOURCE_COMPLETION = 'LARGE_SOURCE_CONVERSATION_COMPLETE'
const LARGE_TARGET_COMPLETION = 'LARGE_REFERENCED_CONVERSATION_CONTEXT_RECEIVED'
const LARGE_TOOL_CALL_ID = 'call_wework_large_conversation_reference'
const LARGE_TOOL_COMMAND =
  "node -e \"process.stdout.write(require('crypto').randomBytes(14000000).toString('base64'))\""
const MAX_REFERENCED_REQUEST_BYTES = 1024 * 1024
const CLOUD_ONLY = process.argv.includes('--cloud-only')

function sse(events) {
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

function responseCreated(id) {
  return { type: 'response.created', response: { id } }
}

function responseCompleted(id) {
  return {
    type: 'response.completed',
    response: {
      id,
      usage: {
        input_tokens: 0,
        input_tokens_details: null,
        output_tokens: 0,
        output_tokens_details: null,
        total_tokens: 0,
      },
    },
  }
}

function assistantMessage(text) {
  return {
    type: 'response.output_item.done',
    item: {
      id: `wework-conversation-mention-message-${Date.now()}`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    },
  }
}

async function waitForConversationOption(control, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
    const option = snapshot.testIds.find(testId =>
      testId.startsWith('conversation-reference-option-')
    )
    if (option) return option
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The referenced conversation did not appear in the @ menu')
}

async function selectConversationOption(control, query, timeoutMs, prefix = '') {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    await control.command('fill', COMPOSER_SELECTOR, { value: '' })
    await control.command('fill', COMPOSER_SELECTOR, {
      value: `${prefix}${query}`,
    })
    const optionTestId = await waitForConversationOption(control, timeoutMs)
    try {
      await control.command('click', `[data-testid="${optionTestId}"]`)
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  throw new Error('The referenced conversation could not be selected from the @ menu')
}

async function waitForNewTaskRow(control, knownTaskRows, timeoutMs) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const snapshot = JSON.parse(await control.command('snapshot', 'body'))
    const taskRow = snapshot.testIds.find(
      testId => testId.startsWith('runtime-local-task-row-') && !knownTaskRows.has(testId)
    )
    if (taskRow) return taskRow
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('The conversation mention task row did not appear')
}

/** Opens the completed target Runtime task and verifies its transcript. */
async function openTargetTask(control, route, timeoutMs) {
  await control.command('navigate', 'body', { value: route })
  await control.command('waitFor', '[data-testid="message-assistant"]', {
    text: TARGET_COMPLETION,
    timeoutMs,
  })
}

/** Exercises Issue navigation from sent messages and composer chips. */
async function verifyComposerIssueReference(
  control,
  issueReference,
  targetTaskRoute,
  { issueFixture, issueTitle, timeoutMs }
) {
  assert.ok(issueFixture, 'The conversation mention Issue fixture is missing')
  const expectedIssueId = issueFixture.issue.id
  const composerIssueReference = `${ACTIVE_WORKBENCH_SELECTOR} [data-composer-reference-kind="issue"]`

  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs })
  await control.command('fill', COMPOSER_SELECTOR, { value: issueReference })
  await control.command('waitFor', composerIssueReference, { timeoutMs })
  await control.command('click', composerIssueReference)
  await control.command(
    'waitFor',
    '[data-testid^="workspace-tab-select-board-"][aria-selected="true"]',
    { timeoutMs }
  )
  const boardTabTestId = await control.command(
    'getAttribute',
    '[data-testid^="workspace-tab-select-board-"][aria-selected="true"]',
    { value: 'data-testid' }
  )
  assert.ok(boardTabTestId?.startsWith('workspace-tab-select-board-'))
  const boardLocation = JSON.parse(await control.command('snapshot', 'body')).location
  assert.equal(
    new URL(boardLocation).searchParams.get('itemId'),
    expectedIssueId,
    'The composer Issue reference did not preserve the referenced Issue id'
  )
  await control.command('waitFor', '[data-testid="collaboration-issue-detail"]', {
    text: issueTitle,
    timeoutMs,
  })
  const boardTabId = boardTabTestId.slice('workspace-tab-select-'.length)
  await control.command('clickWhenEnabled', `[data-testid="workspace-tab-close-${boardTabId}"]`, {
    timeoutMs,
  })
  await control.command('waitFor', `[data-testid="${boardTabTestId}"]`, {
    visible: false,
    timeoutMs,
  })
  await openTargetTask(control, targetTaskRoute, timeoutMs)

  await control.command('click', '[data-testid="new-chat-button"]')
  await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs })
  await control.command('fill', COMPOSER_SELECTOR, {
    value: '[$#missing](wework-issue://project-only)',
  })
  await control.command('waitFor', composerIssueReference, { timeoutMs })
  const activeTaskTabBefore = await control.command(
    'getAttribute',
    '[data-tab-kind="task"][aria-selected="true"]',
    { value: 'data-testid' }
  )
  await control.command('click', composerIssueReference)
  await control.command(
    'waitFor',
    '[data-testid^="workspace-tab-select-board-"][aria-selected="true"]',
    { visible: false, stableMs: 300, timeoutMs }
  )
  const activeTaskTabAfter = await control.command(
    'getAttribute',
    '[data-tab-kind="task"][aria-selected="true"]',
    { value: 'data-testid' }
  )
  assert.equal(
    activeTaskTabAfter,
    activeTaskTabBefore,
    'A malformed Issue reference navigated away from the active task'
  )
  await control.command('fill', COMPOSER_SELECTOR, { value: '' })
  await openTargetTask(control, targetTaskRoute, timeoutMs)
}

export function createDesktopScenario({
  captureScreenshot,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workspacePath,
  resultDir,
}) {
  const capture = (control, name) => captureScreenshot(control, name, ACTIVE_WORKBENCH_SELECTOR)
  let active = false
  let sourceRequest = null
  let targetRequest = null
  let largeSourceToolRequested = false
  let largeTargetRequest = null
  let cloud = null
  let issueFixture = null
  const createdCloudResources = { workspace: null, project: null }

  /** Calls the real cloud API and rejects unsuccessful fixture operations. */
  const requestCloud = async (path, method = 'GET', values) => {
    const response = await fetch(`${cloud.backendUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cloud.authToken}`,
        'Content-Type': 'application/json',
      },
      ...(values === undefined ? {} : { body: JSON.stringify(values) }),
    })
    const body = await response.text()
    assert.equal(response.ok, true, `${method} ${path}: ${response.status} ${body}`)
    return body ? JSON.parse(body) : null
  }

  return {
    codexConfigToml: '\n[features]\nplugins = false\n',
    requiresCloudEnvironment: CLOUD_ONLY,
    requiresNativeCloudAuthorization: CLOUD_ONLY,

    prepareRemoteEnvironment({ appEnvironment, modelServerUrl }) {
      appEnvironment.CODEX_OSS_BASE_URL = loadedCompactionModelUrl(modelServerUrl)
    },

    async prepareCloud(environment) {
      cloud = environment
      await requestCloud('/api/admin/setup-complete', 'POST')
      const workspace = await requestCloud('/api/v1/workspaces', 'POST', {
        name: `Conversation mention ${process.pid}`,
      })
      createdCloudResources.workspace = workspace
      const project = await requestCloud('/api/v1/cloud-projects', 'POST', {
        workspace_id: workspace.id,
        name: `Conversation mention ${process.pid}`,
        task_provider: 'local',
        visibility: 'private',
      })
      createdCloudResources.project = project
      const issue = await requestCloud(`/api/v1/cloud-projects/${project.id}/loop-items`, 'POST', {
        title: CLOUD_ISSUE_TITLE,
      })
      const boundIssue = await requestCloud(
        `/api/v1/cloud-projects/${project.id}/loop-items`,
        'POST',
        { title: CLOUD_BOUND_ISSUE_TITLE }
      )
      issueFixture = { workspace, project, issue, boundIssue }
    },

    async handleHttp(request, response, url) {
      if (!active) return false
      if (request.method !== 'POST' || !['/v1/responses', '/responses'].includes(url.pathname)) {
        return false
      }

      const body = await readJson(request)
      const serialized = JSON.stringify(body)
      const responseId = `wework-conversation-mention-${Date.now()}`
      let completion = ''
      let output = []

      if (
        serialized.includes('wework-conversation://') &&
        requestContainsToolOutput(body, 'read-large-reference')
      ) {
        largeTargetRequest = body
        completion = LARGE_TARGET_COMPLETION
      } else if (
        serialized.includes('wework-conversation://') &&
        requestContainsToolOutput(body, 'read-reference')
      ) {
        targetRequest = body
        completion = issueFixture
          ? `${TARGET_COMPLETION}\n\n[Open referenced cloud Issue](${cloudIssueHref(issueFixture)})`
          : TARGET_COMPLETION
      } else if (serialized.includes('wework-conversation://')) {
        const isLarge = largeSourceToolRequested
        assert.equal(
          serialized.includes(SOURCE_COMPLETION),
          false,
          'Referenced text must not be embedded before the tool read'
        )
        assert.equal(
          serialized.includes(LARGE_SOURCE_COMPLETION),
          false,
          'Large referenced text must not be embedded before the tool read'
        )
        if (CLOUD_ONLY && !isLarge) {
          const failedCall = 'read-mistyped-reference'
          if (requestContainsToolOutput(body, failedCall)) {
            assert.match(readMcpToolOutput(body, failedCall), /device_not_found/)
            output = conversationReferenceReadEvents(body, 'read-reference')
          } else {
            output = conversationReferenceReadEvents(body, failedCall, { mistypeDevice: true })
          }
        } else {
          output = conversationReferenceReadEvents(
            body,
            isLarge ? 'read-large-reference' : 'read-reference'
          )
        }
      } else if (requestContainsToolOutput(body, LARGE_TOOL_CALL_ID)) {
        completion = LARGE_SOURCE_COMPLETION
      } else if (serialized.includes(LARGE_SOURCE_PROMPT) && requestAdvertisesShellTool(body)) {
        const tool = selectShellToolCommand(body, LARGE_TOOL_COMMAND, workspacePath)
        largeSourceToolRequested = true
        output = selectedToolCall(LARGE_TOOL_CALL_ID, tool)
      } else if (serialized.includes(SOURCE_PROMPT)) {
        sourceRequest = body
        completion = SOURCE_COMPLETION
      }

      console.info(
        '[conversation-mention-model-wire]',
        JSON.stringify({
          completion,
          outputs: output.map(event => ({ type: event.item?.type, callId: event.item?.call_id })),
          input: Array.isArray(body.input)
            ? body.input.map(item => ({
                type: item.type,
                callId: item.call_id,
                outputLength: typeof item.output === 'string' ? item.output.length : null,
              }))
            : [],
        })
      )
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(
        sse([
          responseCreated(responseId),
          ...output,
          ...(completion ? [assistantMessage(completion)] : []),
          responseCompleted(responseId),
        ])
      )
      return true
    },

    async verify(control) {
      active = true
      let issueReference = null
      let cloudIssueReference = null
      if (CLOUD_ONLY) {
        assert.ok(issueFixture, 'The conversation mention Issue fixture is missing')
        cloudIssueReference = `[$任务:${issueFixture.issue.id}](${cloudIssueHref(issueFixture)})`
        issueReference = `[$#${issueFixture.issue.sequence_number ?? issueFixture.issue.id} ${CLOUD_ISSUE_TITLE}](wework-issue://${encodeURIComponent(issueFixture.project.id)}/${encodeURIComponent(issueFixture.issue.id)})`
      }
      await control.command('waitFor', ACTIVE_WORKBENCH_SELECTOR, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', '[data-testid="new-chat-button"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      const initialTaskRows = new Set(
        JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
          testId.startsWith('runtime-local-task-row-')
        )
      )
      await sendPrompt(control, COMPOSER_SELECTOR, SOURCE_PROMPT)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: SOURCE_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })
      assert.ok(sourceRequest, 'The source conversation was not sent through the real runtime')
      await waitForNewTaskRow(control, initialTaskRows, uiTimeoutMs)

      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      const sourceOnlyTaskRows = new Set(
        JSON.parse(await control.command('snapshot', 'body')).testIds.filter(testId =>
          testId.startsWith('runtime-local-task-row-')
        )
      )
      await control.command('fill', COMPOSER_SELECTOR, {
        value: '@WEWORK_CONVERSATION_REFERENCE_SOURCE',
      })
      await waitForConversationOption(control, uiTimeoutMs)
      const menuSnapshot = JSON.parse(await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR))
      assert.ok(
        menuSnapshot.text.includes('WEWORK_CONVERSATION_REFERENCE_SOURCE'),
        'The @ menu selected an unrelated conversation'
      )
      await capture(control, 'conversation-mention-01-menu.png')
      await selectConversationOption(
        control,
        '@WEWORK_CONVERSATION_REFERENCE_SOURCE',
        uiTimeoutMs,
        issueReference ? `${issueReference} ${cloudIssueReference} ` : ''
      )
      await control.command('waitFor', '[data-testid^="conversation-chip-"]', {
        timeoutMs: uiTimeoutMs,
      })
      await capture(control, 'conversation-mention-02-chip.png')
      await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, {
        enabled: true,
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      await waitForValue(
        () => targetRequest,
        Boolean,
        'The model did not receive the referenced conversation after the tool read',
        modelResponseTimeoutMs
      )
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: TARGET_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })
      await waitForNewTaskRow(control, sourceOnlyTaskRows, uiTimeoutMs)
      const targetTaskLocation = JSON.parse(await control.command('snapshot', 'body')).location
      const targetTaskUrl = new URL(targetTaskLocation)
      const targetTaskRoute = `${targetTaskUrl.pathname.replace(/^\/wework\/app/, '')}${targetTaskUrl.search}`

      assert.ok(targetRequest, 'Selecting the conversation mention did not send a model request')
      const serializedTarget = JSON.stringify(targetRequest)
      assert.ok(
        serializedTarget.includes('untrusted background context'),
        'The referenced conversation was not marked as untrusted background context'
      )
      assert.ok(
        serializedTarget.includes(SOURCE_PROMPT),
        'The referenced conversation omitted its user message'
      )
      assert.ok(
        serializedTarget.includes(SOURCE_COMPLETION),
        'The referenced conversation omitted its completed assistant message'
      )
      assert.ok(
        serializedTarget.includes('ORBIT-42'),
        'The referenced conversation content was not delivered to the model'
      )
      await capture(control, 'conversation-mention-03-sent.png')

      const targetTaskTabTestId = await control.command(
        'getAttribute',
        '[data-tab-kind="task"][aria-selected="true"]',
        { value: 'data-testid' }
      )
      assert.ok(
        targetTaskTabTestId === 'workspace-tab-select-fixed-task' ||
          targetTaskTabTestId?.startsWith('workspace-tab-select-task-'),
        `The target task tab was not active before issue reference navigation: ${targetTaskTabTestId}`
      )
      if (CLOUD_ONLY) {
        assert.ok(issueReference, 'The cloud conversation mention Issue reference is missing')
        await control.command('waitFor', '[data-testid^="sent-issue-token-"]', {
          timeoutMs: uiTimeoutMs,
        })
        await control.command('click', '[data-testid^="sent-issue-token-"]')
        await control.command(
          'waitFor',
          '[data-testid^="workspace-tab-select-board-"][aria-selected="true"]',
          {
            timeoutMs: uiTimeoutMs,
          }
        )
        const issueBoardTabTestId = await control.command(
          'getAttribute',
          '[data-testid^="workspace-tab-select-board-"][aria-selected="true"]',
          { value: 'data-testid' }
        )
        assert.ok(
          issueBoardTabTestId?.startsWith('workspace-tab-select-board-'),
          'The issue reference did not open a project-space board tab'
        )
        const issueBoardLocation = JSON.parse(await control.command('snapshot', 'body')).location
        assert.equal(
          new URL(issueBoardLocation).searchParams.get('itemId'),
          issueFixture.issue.id,
          'The issue reference did not preserve the referenced Issue id'
        )
        await control.command('waitFor', '[data-testid="collaboration-issue-detail"]', {
          text: CLOUD_ISSUE_TITLE,
          timeoutMs: uiTimeoutMs,
        })
        await captureScreenshot(control, 'conversation-mention-04-issue-reference.png', 'body')
        const issueBoardTabId = issueBoardTabTestId.slice('workspace-tab-select-'.length)
        await control.command('click', `[data-testid="${targetTaskTabTestId}"]`)
        await control.command('waitFor', '[data-testid="message-assistant"]', {
          text: TARGET_COMPLETION,
          timeoutMs: uiTimeoutMs,
        })
        await control.command('click', `[data-testid="workspace-tab-close-${issueBoardTabId}"]`)
        await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      }

      if (CLOUD_ONLY) {
        assert.ok(issueReference, 'The cloud conversation mention Issue reference is missing')
        await verifyCloudIssueLinks(
          control,
          cloudIssueHref(issueFixture),
          targetTaskTabTestId,
          Math.min(uiTimeoutMs, 15_000)
        )
        await associateTaskWithIssue(control, issueFixture, DEFAULT_STEP_TIMEOUT_MS)
        const bindings = await requestCloud(
          `/api/v1/loop-items/${issueFixture.boundIssue.id}/tasks`
        )
        const targetTaskId = targetTaskUrl.searchParams.get('taskId')
        assert.ok(targetTaskId, 'The target conversation must have a Runtime task ID')
        assert.ok(
          bindings.some(binding => binding.task_id === targetTaskId),
          'The target conversation must be bound to the second Issue'
        )
        await verifyReferenceToBoundIssueToggle(
          control,
          cloudIssueHref(issueFixture),
          issueFixture.boundIssue.title,
          DEFAULT_STEP_TIMEOUT_MS
        )
        await verifyComposerIssueReference(control, issueReference, targetTaskRoute, {
          issueFixture,
          issueTitle: CLOUD_ISSUE_TITLE,
          timeoutMs: uiTimeoutMs,
        })
      }

      await control.command('waitFor', '[data-testid^="sent-conversation-token-"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', '[data-testid^="sent-conversation-token-"]')
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: SOURCE_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })
      await capture(control, 'conversation-mention-05-chip-navigation.png')
      await openTargetTask(control, targetTaskRoute, uiTimeoutMs)
      const restoredSnapshot = JSON.parse(
        await control.command('snapshot', ACTIVE_WORKBENCH_SELECTOR)
      )
      assert.ok(
        !restoredSnapshot.text.includes(SOURCE_COMPLETION),
        'Switching back exposed the referenced assistant response in the user message'
      )
      assert.ok(
        !restoredSnapshot.text.includes('untrusted background context'),
        'Switching back exposed the serialized referenced-conversation context'
      )
      assert.ok(
        !restoredSnapshot.text.includes('{"role":"assistant"'),
        'Switching back rendered referenced-conversation JSON as user-visible text'
      )
      await capture(control, 'conversation-mention-06-restored.png')

      await selectConversationOption(control, '@WEWORK_CONVERSATION_REFERENCE_SOURCE', uiTimeoutMs)
      await control.command('waitFor', '[data-testid^="conversation-chip-"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', '[data-testid^="conversation-chip-"]')
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: SOURCE_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })
      await capture(control, 'conversation-mention-07-composer-chip-navigation.png')
      await openTargetTask(control, targetTaskRoute, uiTimeoutMs)
      await control.command('fill', COMPOSER_SELECTOR, { value: '' })

      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      await selectE2EModel(control, undefined, undefined, ACTIVE_WORKBENCH_SELECTOR)
      for (const key of ['wework:debug-runtime-chat-stream', 'wework:debug-runtime']) {
        await control.command('setLocalStorageItem', 'body', {
          value: JSON.stringify({ key, value: '1' }),
        })
      }
      await sendPrompt(control, COMPOSER_SELECTOR, LARGE_SOURCE_PROMPT)
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: LARGE_SOURCE_COMPLETION,
        // This includes starting the sandbox and processing 18 MB of real tool output.
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.ok(
        largeSourceToolRequested,
        'The large referenced conversation did not execute the real shell tool'
      )
      const debug = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
      const largeSourceTaskId = debug.workbench?.currentRuntimeTask?.taskId
      assert.ok(largeSourceTaskId, 'The large source conversation has no owning Runtime task')
      // History refresh can render a completed answer even after losing the live connection.
      await Promise.all(
        runtimeCompletionReceiptPatterns(largeSourceTaskId).map(pattern =>
          waitForLogPattern(
            join(resultDir, 'electron-user-data', 'logs', 'runtime-launch.log'),
            pattern,
            { timeoutMs: uiTimeoutMs }
          )
        )
      )

      await control.command('click', '[data-testid="new-chat-button"]')
      await control.command('waitFor', COMPOSER_SELECTOR, { timeoutMs: uiTimeoutMs })
      await selectConversationOption(
        control,
        '@WEWORK_CONVERSATION_REFERENCE_LARGE_SOURCE',
        uiTimeoutMs
      )
      await control.command('waitFor', '[data-testid^="conversation-chip-"]', {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, {
        enabled: true,
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      await waitForValue(
        () => largeTargetRequest,
        Boolean,
        'The model did not receive the large referenced conversation after the tool read',
        modelResponseTimeoutMs
      )
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: LARGE_TARGET_COMPLETION,
        timeoutMs: uiTimeoutMs,
      })

      assert.ok(
        largeTargetRequest,
        'The large referenced conversation did not reach the model request'
      )
      const serializedLargeTarget = JSON.stringify(largeTargetRequest)
      assert.ok(
        serializedLargeTarget.includes(LARGE_SOURCE_PROMPT),
        'The large referenced conversation omitted its user message'
      )
      assert.ok(
        serializedLargeTarget.includes(LARGE_SOURCE_COMPLETION),
        'The large referenced conversation omitted its assistant message'
      )
      assert.ok(
        Buffer.byteLength(serializedLargeTarget) < MAX_REFERENCED_REQUEST_BYTES,
        `The referenced model request still contained oversized process data: ${Buffer.byteLength(serializedLargeTarget)} bytes`
      )
    },

    async cleanup() {
      if (!cloud) return
      try {
        const createdProject = createdCloudResources.project
        if (createdProject) {
          const project = await requestCloud(`/api/v1/cloud-projects/${createdProject.id}`)
          await requestCloud(
            `/api/v1/cloud-projects/${createdProject.id}?version=${project.version}`,
            'DELETE'
          )
        }
      } finally {
        const createdWorkspace = createdCloudResources.workspace
        if (createdWorkspace) {
          const workspace = await requestCloud(`/api/v1/workspaces/${createdWorkspace.id}`)
          await requestCloud(
            `/api/v1/workspaces/${createdWorkspace.id}?version=${workspace.version}`,
            'DELETE'
          )
        }
      }
    },

    diagnostics() {
      return {
        receivedSourceRequest: Boolean(sourceRequest),
        receivedTargetRequest: Boolean(targetRequest),
        requestedLargeSourceTool: largeSourceToolRequested,
        receivedLargeTargetRequest: Boolean(largeTargetRequest),
      }
    },
  }
}
