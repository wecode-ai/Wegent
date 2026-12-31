/**
 * Agent conversation regression tests for CI.
 *
 * These tests use the real frontend, backend, Socket.IO, Chat Shell, and
 * backend execution routing. CI uses:
 * - mock-model-server for Chat Shell, ClaudeCode, and Codex model requests
 * - real executor-manager plus a real coding executor image for ClaudeCode and Codex HTTP tasks
 * - real local executors registered as Wework app and traditional devices for WebSocket tasks
 */

import {
  APIRequestContext,
  Page,
  expect,
  test,
  type Route,
  type WebSocketRoute,
} from '@playwright/test'
import { spawnSync } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createAuthenticatedSocketClient } from '../../../../packages/chat-core/src/socket/authenticatedSocketClient'
import {
  sharedCapability,
  botMcpReceipt,
  coordinateAuditPath,
  verifyCoordinateAudit,
  sharedBotGrants,
  sharedCodexProbe,
} from '../../utils/standalone-bot-capabilities'
import {
  deleteBotCapabilityFixtures,
  createGroupBotCapability,
  createClaudeCoordinateTeam,
  groupBotProbe,
  verifyGroupBotProbe,
} from '../../utils/group-bot-capabilities'
import { modelToolDefinitions } from '../../utils/model-tool-discovery'
import {
  checkRoutingEdits,
  checkDeniedRouting,
  seedRouting,
  cleanupRouting,
  createRoutingTeam,
} from '../../utils/bot-routing'
import { ADMIN_USER, REGULAR_USER } from '../../config/test-users'
import { createApiClient } from '../../utils/api-client'
import { startLocalCodexDevice } from '../../utils/artifact-device-fixture'
import { createGitHttpFixture } from '../../utils/device-git-http-fixture'
import {
  assertCodexPhaseTransition,
  type PhaseRegressionStep,
} from '../../utils/codex-phase-regression'
import {
  cleanupFixtureStages,
  forEachTaskFixtureBatch,
  settleMentionTasks,
} from '../../utils/mention-task-fixtures'
import {
  inspectExecutorSessionProof,
  prepareIsolatedDatabaseState,
  removeExecutorSessionProof,
  runIsolatedDatabasePython,
} from '../../utils/isolated-database-state'

const API_BASE_URL = process.env.E2E_API_URL || 'http://localhost:8000'
const MOCK_MODEL_SERVER_URL = process.env.MOCK_MODEL_SERVER_URL || 'http://localhost:9999'
const CLAUDE_MODEL_SERVER_URL = process.env.E2E_CLAUDE_MODEL_SERVER_URL || MOCK_MODEL_SERVER_URL
const CODEX_MODEL_SERVER_URL = process.env.E2E_CODEX_MODEL_SERVER_URL || MOCK_MODEL_SERVER_URL
const LOCAL_CLAUDE_MODEL_SERVER_URL =
  process.env.E2E_LOCAL_CLAUDE_MODEL_SERVER_URL || MOCK_MODEL_SERVER_URL
const DEVICE_ID = process.env.E2E_DEVICE_ID || 'e2e-claudecode-device'
const TRADITIONAL_DEVICE_ID =
  process.env.E2E_COMPACTION_DEVICE_ID || 'e2e-claudecode-compaction-device'
const TEST_PREFIX = `e2e-agent-reg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const CHAT_MODEL_NAME = `${TEST_PREFIX}-chat-model`
const CLAUDE_MODEL_NAME = `${TEST_PREFIX}-claude-model`
const CODEX_MODEL_NAME = `${TEST_PREFIX}-codex-model`
const DEVICE_CLAUDE_MODEL_NAME = `${TEST_PREFIX}-device-claude-model`
const CLAUDE_SHELL_NAME = `${TEST_PREFIX}-claude-shell`
const CODEX_SHELL_NAME = `${TEST_PREFIX}-codex-shell`
const CODING_EXECUTOR_IMAGE =
  process.env.E2E_CLAUDE_EXECUTOR_IMAGE || 'wegent/e2e-claudecode-executor:latest'
const RESPONSE_TIMEOUT_MS = 120_000
// Mock control requests can race with Node closing an idle keep-alive socket.
// Playwright retries only ECONNRESET here and still surfaces HTTP failures.
const MOCK_MODEL_CONTROL_REQUEST_OPTIONS = { maxRetries: 3 } as const

type CreatedTeam = {
  name: string
  id: number
  botName: string
}

type CodingRuntime = 'ClaudeCode' | 'Codex'

type CreatedPipelineTeam = CreatedTeam & {
  stageOneBotName: string
  stageTwoBotName: string
  stageOneMemberPrompt: string
  stageTwoMemberPrompt: string
  stageTwoSystemPrompt: string
}

type RuntimeCheckResponse = {
  task_id: number
  task_status: string
}

type CapturedModelRequest = {
  headers: Record<string, string>
  url: string
  body: unknown
}

type SkillRefMeta = {
  skill_id: number
  namespace: string
  is_public: boolean
  content_hash?: string
}

type InteractiveToolResponse = {
  id: string
  nameIncludes: string
  input: Record<string, unknown>
  text?: string
}

type DeviceResponseObject = {
  id: string
  status: string
  output: Array<{
    type: string
    role?: string
    content?: Array<{ type: string; text?: string }>
  }>
}

type DeviceResponseEvent = {
  type: string
  delta?: string
  response?: DeviceResponseObject
}

// Fail the transport only: no payload is fabricated, and every other request
// in the flow still reaches the real Backend.
async function loseRealResponse(route: Route): Promise<void> {
  await route.abort('failed')
}

function codexProcessExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

function canAcquireHomeLock(lock: string): boolean {
  const probe = spawnSync('flock', ['-n', '-E', '75', lock, 'true'], { timeout: 3_000 })
  if (probe.error) throw probe.error
  expect([0, 75], probe.stderr.toString()).toContain(probe.status)
  return probe.status === 0
}

test.describe.configure({ mode: 'serial', timeout: 180_000 })

test.describe('Agent conversation regression', () => {
  let token = ''
  let chatShellTeam: CreatedTeam
  let inheritedClaudeTeam: CreatedTeam
  let claudeChatTeam: CreatedTeam
  let codeTeam: CreatedTeam
  let codexCodeTeam: CreatedTeam
  let deviceCodexTeam: CreatedTeam
  let deviceTeam: CreatedTeam
  let manualPipelineTeam: CreatedPipelineTeam
  let automaticPipelineTeam: CreatedPipelineTeam
  const createdTaskIds = new Set<number>()
  const createdProjectIds = new Set<number>()
  const createdGitAccountIds = new Set<string>()
  const streamRuleMatchTexts = new Set<string>()
  const toolScenarioMatchTexts = new Set<string>()

  test.beforeAll(async ({ request }) => {
    await test.step('Prepare isolated database dependencies', prepareIsolatedDatabaseState)
    const apiClient = createApiClient(request)
    const loginResponse = await apiClient.login(ADMIN_USER.username, ADMIN_USER.password)
    token = loginResponse.data?.access_token || ''
    expect(token, 'Admin login should return an access token').toBeTruthy()

    await expectServiceHealthy(request, `${MOCK_MODEL_SERVER_URL}/health`, 'mock model server')

    await createTestResources(request)
  })

  test.afterEach(async ({ request }) => {
    await cleanupFixtureStages([
      () => cleanupStreamRules(request),
      () => cleanupToolScenarios(request),
      () => clearMockModelRequests(request),
      () => cleanupCreatedTasks(request),
      () => cleanupCreatedProjects(request),
      () => cleanupCreatedGitAccounts(request),
    ])
  })

  test.afterAll(async ({ request }) => {
    await cleanupFixtureStages([
      () => cleanupCreatedTasks(request),
      () => cleanupCreatedProjects(request),
      () => cleanupCreatedGitAccounts(request),
      () => cleanupTestResources(request),
    ])
  })

  test('normal mode Chat Shell supports dialogue and follow-up', async ({ page, request }) => {
    const contextToken = makeContextToken('chat_shell')
    const firstPrompt = `Remember this context token for the next turn: ${contextToken}`
    const followUpPrompt = 'What context token did I provide in the previous turn?'
    const followUpMarker = `CHAT_SHELL_FOLLOW_UP_OK_${contextToken}`

    await configureStreamRule(request, followUpPrompt, followUpMarker)
    await openTaskPage(page, '/chat', chatShellTeam.id, 'chat')

    await sendMessage(page, firstPrompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await waitForBackendTerminal(request, taskId)

    await sendMessage(page, `${followUpPrompt} Reply with only that token.`)
    await expect(page.getByTestId('messages-container')).toContainText(followUpMarker, {
      timeout: RESPONSE_TIMEOUT_MS,
    })
    await waitForBackendTerminal(request, taskId)

    const secondRequest = await waitForCapturedModelRequest(request, followUpPrompt)
    expect(extractText(secondRequest.body)).toContain(contextToken)
    expect(extractText(secondRequest.body)).toContain(firstPrompt)
  })

  test('inherits an active folder and clears the binding when the source folder is inactive', async ({
    request,
  }) => {
    const title = `${TEST_PREFIX}-fork-folder`
    const project = await seedMentionProject(request, title)
    const sourceId = await seedMentionTask(request, {
      title,
      prompt: 'Start the source conversation',
      projectId: project.id,
    })
    await waitForBackendTerminal(request, sourceId)

    const fork = async (): Promise<number> => {
      const response = await request.post(`${API_BASE_URL}/api/tasks/${sourceId}/fork`, {
        headers: authHeaders(),
        data: { target: { type: 'managed' } },
      })
      expect(response.ok(), await response.text()).toBe(true)
      const { task_id: taskId } = (await response.json()) as { task_id: number }
      createdTaskIds.add(taskId)
      return taskId
    }
    const activeFork = await fork()
    // Keep the source link to exercise an existing task whose folder became unavailable.
    await runIsolatedDatabasePython(
      '-c',
      { project_id: project.id },
      30_000,
      `import json, os
from app.db.session import SessionLocal
from app.models.project import Project
payload = json.loads(os.environ["WEGENT_ISOLATED_DATABASE_REQUEST"])
with SessionLocal() as db:
    project = db.get(Project, payload["project_id"])
    assert project is not None and project.is_active
    project.is_active = False
    db.commit()`
    )
    createdProjectIds.delete(project.id)
    const inactiveFork = await fork()

    const bindings = await runIsolatedDatabasePython(
      '-c',
      { task_ids: [sourceId, activeFork, inactiveFork] },
      30_000,
      `import json, os
from app.db.session import SessionLocal
from app.models.task import TaskResource
payload = json.loads(os.environ["WEGENT_ISOLATED_DATABASE_REQUEST"])
with SessionLocal() as db:
    tasks = [db.get(TaskResource, task_id) for task_id in payload["task_ids"]]
    assert all(task is not None for task in tasks)
    print(json.dumps([
        {"project_id": task.project_id, "label": (task.json.get("metadata", {}).get("labels") or {}).get("projectId")}
        for task in tasks
    ]))`
    )
    expect(JSON.parse(bindings)).toEqual([
      { project_id: project.id, label: String(project.id) },
      { project_id: project.id, label: String(project.id) },
      { project_id: 0, label: null },
    ])
  })

  test('preserves fork history and its scroll anchor across pagination and reconnect', async ({
    page,
    request,
  }) => {
    const title = `${TEST_PREFIX}-history`
    const seedHistory = (taskId: number, segment: string, count: number) =>
      runIsolatedDatabasePython('../backend-rs/tests/e2e/seed_task_history.py', {
        task_id: taskId,
        team_id: chatShellTeam.id,
        title,
        marker_prefix: `${title} ${segment}`,
        count,
      })
    const sourceId = await seedMentionTask(request, { title, prompt: 'Start the conversation' })
    await waitForBackendTerminal(request, sourceId)
    await seedHistory(sourceId, 'source', 52)
    const fork = await request.post(`${API_BASE_URL}/api/tasks/${sourceId}/fork`, {
      headers: authHeaders(),
      data: { target: { type: 'managed' } },
    })
    expect(fork.ok(), await fork.text()).toBe(true)
    const { task_id: taskId } = (await fork.json()) as { task_id: number }
    createdTaskIds.add(taskId)
    await seedHistory(taskId, 'fork', 120)

    let socket: WebSocketRoute | undefined
    const reconnectGate: { offlineHistory?: Promise<string> } = {}
    await page.routeWebSocket(/\/socket\.io\/.*transport=websocket/, async route => {
      // Hold the upstream handshake until the offline writes have committed.
      await reconnectGate.offlineHistory
      route.connectToServer()
      socket = route
    })

    await openTaskPage(page, `/chat?taskId=${taskId}`, chatShellTeam.id, 'chat')
    const messages = page.getByTestId('messages-container').locator('[data-message-type]')
    const loadOlder = page.getByTestId('load-older-task-messages')
    await expect(messages, 'Initial fork history window').toHaveCount(100, { timeout: 15_000 })
    const anchor = messages.filter({ hasText: `${title} fork message 020` })
    await expect(messages.first()).toContainText(`${title} fork message 020`)
    await loadOlder.scrollIntoViewIfNeeded()
    const anchorTop = await anchor.evaluate(element => element.getBoundingClientRect().top)

    const loadHistoryPage = async () => {
      const [response] = await Promise.all([
        page.waitForResponse(
          response => {
            const url = new URL(response.url())
            return (
              url.pathname === '/api/subtasks' &&
              url.searchParams.get('task_id') === String(taskId) &&
              url.searchParams.has('before_subtask_id')
            )
          },
          { timeout: 10_000 }
        ),
        loadOlder.click(),
      ])
      expect(response.ok(), await response.text()).toBe(true)
      return response
    }
    const firstPage = await loadHistoryPage()
    const { items } = (await firstPage.json()) as {
      items: Array<{ id: number; message_id: number; created_at: string; inherited: boolean }>
    }
    expect(items.map(item => item.inherited)).toEqual([
      ...Array<boolean>(30).fill(true),
      ...Array<boolean>(20).fill(false),
    ])
    await expect(messages, 'Loaded page crosses the fork boundary').toHaveCount(150)
    await expect(messages.nth(29)).toContainText(`${title} source message 051`)
    await expect(messages.nth(30)).toContainText(`${title} fork message 000`)
    await expect
      .poll(
        async () =>
          Math.abs(
            (await anchor.evaluate(element => element.getBoundingClientRect().top)) - anchorTop
          ),
        {
          message: 'Prepending a fork history page must preserve the visible anchor',
          timeout: 3_000,
        }
      )
      .toBeLessThanOrEqual(2)

    await expect.poll(() => Boolean(socket), { message: 'Open the real chat socket' }).toBe(true)
    const previousSocket = socket!
    reconnectGate.offlineHistory = previousSocket
      .close({ code: 1012 })
      .then(() => seedHistory(taskId, 'offline', 104))
    await reconnectGate.offlineHistory
    await expect
      .poll(() => socket !== previousSocket, { message: 'Reconnect to the real chat socket' })
      .toBe(true)
    await expect(messages, 'Reconnect fills the gap and retains loaded pages').toHaveCount(254, {
      timeout: 15_000,
    })
    await expect(messages.first()).toContainText(`${title} source message 022`)
    await expect(messages.nth(150)).toContainText(`${title} offline message 000`)
    await expect(messages.last()).toContainText(`${title} offline message 103`)

    const resumedPage = await loadHistoryPage()
    const resumedCursor = new URL(resumedPage.url()).searchParams
    expect(resumedCursor.get('before_subtask_id')).toBe(String(items[0].id))
    expect(resumedCursor.get('before_message_id')).toBe(String(items[0].message_id))
    expect(resumedCursor.get('before_created_at')).toBe(items[0].created_at)
    await expect(messages, 'Complete fork history after reconnect').toHaveCount(278)
    await expect(messages.first()).toContainText('Start the conversation')
    await expect(loadOlder, 'No earlier history remains').toHaveCount(0)
  })

  test('Chat Shell applies guidance sent during the final model call in the same turn', async ({
    page,
    request,
  }) => {
    const prompt = makeContextToken('late_guidance')
    const guidance = `Revise the existing answer using this instruction: ${prompt}.`
    const originalAnswer = `ORIGINAL_ANSWER_${prompt}`
    const revisedAnswer = `REVISED_ANSWER_${prompt}`
    streamRuleMatchTexts.add(prompt)
    const rule = await request.post(`${MOCK_MODEL_SERVER_URL}/stream-rules`, {
      ...MOCK_MODEL_CONTROL_REQUEST_OPTIONS,
      data: { matchText: prompt, responseContent: originalAnswer, holdResponse: true },
    })
    expect(rule.status()).toBe(200)
    await configureStreamRule(request, guidance, revisedAnswer, 0)

    await openTaskPage(page, '/chat', chatShellTeam.id, 'chat')
    await sendMessage(page, prompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await waitForCapturedModelRequest(request, prompt)

    await page.getByTestId('message-input').fill(guidance, { timeout: 5_000 })
    await page.getByTestId('send-button').click({ timeout: 5_000 })
    await page.getByTestId('send-queued-as-guidance-button').click({ timeout: 5_000 })
    const pending = page.getByTestId('pending-guidance-card')
    await expect(pending.getByTestId('edit-guidance-message-button')).toBeVisible({
      timeout: 5_000,
    })

    const release = await request.post(`${MOCK_MODEL_SERVER_URL}/stream-rules/release`, {
      ...MOCK_MODEL_CONTROL_REQUEST_OPTIONS,
      data: { matchText: prompt },
    })
    expect(release.status()).toBe(200)
    expect((await release.json()).released).toBeGreaterThan(0)

    const continuation = await waitForCapturedModelRequest(request, guidance)
    expect(extractText(continuation.body)).toContain(originalAnswer)
    await expect(page.getByTestId('messages-container')).toContainText(revisedAnswer, {
      timeout: 15_000,
    })
    await expect(page.getByTestId('guidance-block')).toHaveCount(1, { timeout: 5_000 })
    await expect(pending).toHaveCount(0, { timeout: 5_000 })
    await waitForBackendTerminal(request, taskId, 15_000)

    const detail = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
      headers: authHeaders(),
    })
    expect(detail.status()).toBe(200)
    const task = (await detail.json()) as { status: string; subtasks: Array<{ role: string }> }
    expect(task.status).toBe('COMPLETED')
    expect(task.subtasks.filter(subtask => subtask.role === 'ASSISTANT')).toHaveLength(1)
  })

  test('Chat Shell persists a malformed model response as failed', async ({ page, request }) => {
    const prompt = `Return a malformed response for ${makeContextToken('malformed_response')}`
    streamRuleMatchTexts.add(prompt)
    const rule = await request.post(`${MOCK_MODEL_SERVER_URL}/stream-rules`, {
      ...MOCK_MODEL_CONTROL_REQUEST_OPTIONS,
      data: { matchText: prompt, finishReason: 'MALFORMED_RESPONSE' },
    })
    expect(rule.status()).toBe(200)

    await openTaskPage(page, '/chat', chatShellTeam.id, 'chat')
    await sendMessage(page, prompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)

    const errorCard = page.getByTestId('error-card')
    await expect(errorCard, 'Chat Shell should report the failed generation').toBeVisible({
      timeout: RESPONSE_TIMEOUT_MS,
    })

    const response = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
      headers: authHeaders(),
    })
    expect(response.status(), await response.text()).toBe(200)
    const task = (await response.json()) as {
      status: string
      subtasks: Array<{ role: string; status: string; error_message?: string }>
    }
    expect(task.status).toBe('FAILED')
    expect(task.subtasks.find(subtask => subtask.role === 'ASSISTANT')).toMatchObject({
      status: 'FAILED',
      error_message: expect.stringContaining('MALFORMED_RESPONSE'),
    })

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(errorCard.getByTestId('error-card-retry')).toBeVisible({
      timeout: RESPONSE_TIMEOUT_MS,
    })
  })

  test('handoff mention injects the referenced task and keeps the bubble clean', async ({
    page,
    request,
  }) => {
    const sourceToken = makeContextToken('handoff_source')
    const continuePrompt = `Continue the referenced handoff task ${sourceToken}`
    const continueMarker = `HANDOFF_CONTINUE_OK_${sourceToken}`

    await configureStreamRule(request, continuePrompt, continueMarker)

    // A real previous task with content the reference must carry forward.
    await openTaskPage(page, '/chat', chatShellTeam.id, 'chat')
    await sendMessage(page, `Remember this handoff token: ${sourceToken}`)
    const sourceTaskId = await waitForTaskId(page)
    createdTaskIds.add(sourceTaskId)
    await waitForBackendTerminal(request, sourceTaskId)

    // A fresh chat references it through the `@` menu.
    await openTaskPage(page, '/chat', chatShellTeam.id, 'chat')
    const input = page.getByTestId('message-input')
    await input.click()
    await input.type('@')

    const menu = page.getByTestId('mention-autocomplete')
    await expect(menu).toBeVisible({ timeout: 10_000 })
    const option = page.getByTestId(`mention-task-option-${sourceTaskId}`)
    await expect(option).toBeVisible({ timeout: 10_000 })
    await option.click()

    // The composer shows a removable reference badge for the selected task.
    const referenceBadge = page.getByTestId(`input-conversation-reference-${sourceTaskId}`)
    await expect(referenceBadge).toBeVisible({ timeout: 10_000 })
    await referenceBadge.getByRole('button').click()
    await expect(referenceBadge).toHaveCount(0)

    // Selecting it again keeps the reference for the send.
    await input.click()
    await input.type('@')
    await expect(page.getByTestId(`mention-task-option-${sourceTaskId}`)).toBeVisible({
      timeout: 10_000,
    })
    await page.getByTestId(`mention-task-option-${sourceTaskId}`).click()

    await input.fill(continuePrompt)
    await page.getByTestId('send-button').click()

    const targetTaskId = await waitForTaskId(page)
    createdTaskIds.add(targetTaskId)
    await waitForBackendTerminal(request, targetTaskId)

    // The reference reaches the model as handoff context for this turn...
    const handoffRequest = await waitForCapturedModelRequest(
      request,
      capture =>
        capture.url.includes('/chat/completions') &&
        extractText(capture.body).includes('<referenced_conversations focus="current">') &&
        extractText(capture.body).includes(sourceToken) &&
        extractText(capture.body).includes(continuePrompt),
      'model request carrying the handoff reference'
    )
    expect(extractText(handoffRequest.body)).toContain(
      'Continue from the final state in the transcript above'
    )

    // ...while the user's own bubble stays free of the transcript.
    const conversation = page.getByTestId('messages-container')
    await expect(conversation).toContainText(continuePrompt, {
      timeout: RESPONSE_TIMEOUT_MS,
    })
    await expect(conversation).toContainText(continueMarker, {
      timeout: RESPONSE_TIMEOUT_MS,
    })
    await expect(conversation).not.toContainText('<referenced_conversations')
  })

  test('handoff mention finds a conversation beyond the first search window', async ({
    page,
    request,
  }) => {
    // The title written by the chat flow is not the raw first message, so the
    // fixture sets the title explicitly after the turn finishes. The task keeps
    // its real conversation and stays outside the sidebar's recent page.
    const historyToken = makeContextToken('history')
    const continuePrompt = `Continue the older handoff task ${historyToken}`
    const continueMarker = `HANDOFF_HISTORY_OK_${historyToken}`

    await configureStreamRule(request, continuePrompt, continueMarker)

    // The referenced conversation is created first, so the filler history
    // pushes it past the first scan window the search used to stop at.
    await openTaskPage(page, '/chat', chatShellTeam.id, 'chat')
    await sendMessage(page, historyToken)
    const sourceTaskId = await waitForTaskId(page)
    createdTaskIds.add(sourceTaskId)
    await waitForBackendTerminal(request, sourceTaskId)
    await touchMentionTask(request, sourceTaskId, historyToken)

    await seedMentionTasks(request, 205, index => `Filler conversation ${index}`)

    await openTaskPage(page, '/chat', chatShellTeam.id, 'chat')
    const input = page.getByTestId('message-input')
    await input.click()
    // The menu opens on the `@` keystroke; typing the whole query in one burst
    // outruns the state commit and the menu never appears.
    await input.type('@')
    await expect(page.getByTestId('mention-autocomplete')).toBeVisible({ timeout: 10_000 })
    await input.type(historyToken)

    const option = page.getByTestId(`mention-task-option-${sourceTaskId}`)
    await expect(option).toBeVisible({ timeout: 30_000 })
    await option.click()
    await expect(page.getByTestId(`input-conversation-reference-${sourceTaskId}`)).toBeVisible({
      timeout: 10_000,
    })

    await input.fill(continuePrompt)
    await page.getByTestId('send-button').click()

    const targetTaskId = await waitForTaskId(page)
    createdTaskIds.add(targetTaskId)
    await waitForBackendTerminal(request, targetTaskId)

    const handoffRequest = await waitForCapturedModelRequest(
      request,
      capture =>
        capture.url.includes('/chat/completions') &&
        extractText(capture.body).includes(historyToken) &&
        extractText(capture.body).includes(continuePrompt),
      'model request carrying the older handoff conversation'
    )
    const handoffText = extractText(handoffRequest.body)
    expect(handoffText).toContain('<referenced_conversations focus="current">')
    expect(handoffText).toContain(`task_id="${sourceTaskId}"`)

    await expect(page.getByTestId('messages-container')).toContainText(continueMarker, {
      timeout: RESPONSE_TIMEOUT_MS,
    })
  })

  test('handoff mention reaches a project conversation from a later project page', async ({
    page,
    request,
  }) => {
    const projectToken = makeContextToken('handoff_project_page')
    const continuePrompt = `Continue the project handoff task ${projectToken}`
    const continueMarker = `HANDOFF_PROJECT_OK_${projectToken}`

    await configureStreamRule(request, continuePrompt, continueMarker)

    const project = await seedMentionProject(request, `${TEST_PREFIX}-mention-pages`)
    // The candidate is created first so it lands on the project's second page,
    // then touched so it sorts first in the mention list. An empty query keeps
    // the remote title search out of the way: only loading page two can
    // surface this candidate.
    const sourceTaskId = await seedMentionTask(request, {
      title: `Project handoff ${projectToken}`,
      prompt: `Seed project conversation ${projectToken}`,
      projectId: project.id,
    })
    const fillerTaskIds = await seedMentionTasks(
      request,
      55,
      index => `Project filler ${index}`,
      project.id
    )
    await touchMentionTask(request, sourceTaskId, `Project handoff ${projectToken}`, {
      id: project.id,
      taskIds: fillerTaskIds,
    })

    const projectTaskRequests: string[] = []
    page.on('request', outgoing => {
      const url = new URL(outgoing.url())
      if (url.pathname === `/api/projects/${project.id}/tasks`) {
        projectTaskRequests.push(outgoing.url())
      }
    })

    await openTaskPage(page, '/chat', chatShellTeam.id, 'chat')
    const input = page.getByTestId('message-input')
    await input.click()
    await input.type('@')

    const option = page.getByTestId(`mention-task-option-${sourceTaskId}`)
    await expect(option).toBeVisible({ timeout: 30_000 })
    await expect
      .poll(() => projectTaskRequests.some(url => new URL(url).searchParams.has('cursor')), {
        message: 'mention candidates should walk project task pages past the first page',
        timeout: 30_000,
      })
      .toBe(true)
    await option.click()

    await input.fill(continuePrompt)
    await page.getByTestId('send-button').click()

    const targetTaskId = await waitForTaskId(page)
    createdTaskIds.add(targetTaskId)
    await waitForBackendTerminal(request, targetTaskId)

    const handoffRequest = await waitForCapturedModelRequest(
      request,
      capture =>
        capture.url.includes('/chat/completions') &&
        extractText(capture.body).includes(projectToken) &&
        extractText(capture.body).includes(continuePrompt),
      'model request carrying the project page handoff conversation'
    )
    const handoffText = extractText(handoffRequest.body)
    expect(handoffText).toContain('<referenced_conversations focus="current">')
    expect(handoffText).toContain(`task_id="${sourceTaskId}"`)

    await expect(page.getByTestId('messages-container')).toContainText(continueMarker, {
      timeout: RESPONSE_TIMEOUT_MS,
    })
  })

  test('mention candidates survive a lost project page and reload when the menu reopens', async ({
    page,
    request,
  }) => {
    const retryToken = makeContextToken('mention_retry')
    const project = await seedMentionProject(request, `${TEST_PREFIX}-mention-retry`)
    // The later-page candidate is created first so it lands past the first
    // page, then touched so it sorts first once page two finally loads.
    const laterPageTaskId = await seedMentionTask(request, {
      title: `Retry page two ${retryToken}`,
      prompt: `Retry page two ${retryToken}`,
      projectId: project.id,
    })
    const firstPageTaskIds = await seedMentionTasks(
      request,
      55,
      index => `Retry page one ${index}`,
      project.id
    )
    const newestFirstPageTaskId = firstPageTaskIds[firstPageTaskIds.length - 1]
    // Completion order can differ from creation order, so pin both visible candidates.
    await touchMentionTask(
      request,
      newestFirstPageTaskId,
      `Retry page one ${firstPageTaskIds.length - 1}`,
      { id: project.id, taskIds: [laterPageTaskId, ...firstPageTaskIds.slice(0, -1)] }
    )
    await touchMentionTask(request, laterPageTaskId, `Retry page two ${retryToken}`, {
      id: project.id,
      taskIds: firstPageTaskIds,
    })

    const isCursorPage = (url: URL) =>
      url.pathname === `/api/projects/${project.id}/tasks` && url.searchParams.has('cursor')
    let lostCursorPage = false
    const loseCursorPage = async (route: Route) => {
      lostCursorPage = true
      await loseRealResponse(route)
    }
    await page.route(isCursorPage, loseCursorPage)

    await openTaskPage(page, '/chat', chatShellTeam.id, 'chat')
    const input = page.getByTestId('message-input')
    await input.click()
    await input.type('@')

    // The first page lands before the later page is lost, so its candidates
    // stay selectable even though the walk stopped.
    const firstPageOption = page.getByTestId(`mention-task-option-${newestFirstPageTaskId}`)
    await expect(firstPageOption).toBeVisible({ timeout: 30_000 })
    await expect
      .poll(() => lostCursorPage, {
        message: 'the later project page should have been requested and lost',
        timeout: 30_000,
      })
      .toBe(true)
    await expect(firstPageOption).toBeVisible()
    await expect(page.getByTestId(`mention-task-option-${laterPageTaskId}`)).toHaveCount(0)

    await page.unroute(isCursorPage, loseCursorPage)

    // Reopening the menu retries the failed page instead of keeping the error.
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('mention-autocomplete')).toHaveCount(0)
    await input.fill('')
    await input.click()
    await input.type('@')
    await expect(page.getByTestId(`mention-task-option-${laterPageTaskId}`)).toBeVisible({
      timeout: 30_000,
    })
  })

  test('saved ClaudeCode agent executes once with inherited base capabilities', async ({
    page,
    request,
  }) => {
    const prompt = `VERIFY_INHERITED_CAPABILITIES_${makeContextToken('inherited_claude')}`

    await openTaskPage(page, '/chat', inheritedClaudeTeam.id, 'chat')
    await sendMessage(page, prompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await waitForBackendTerminal(request, taskId)

    const modelRequest = await waitForCapturedModelRequest(
      request,
      capture => isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(prompt),
      `ClaudeCode model request containing ${prompt}`
    )
    const requestText = extractText(modelRequest.body)
    expect(requestText).toContain('CUSTOM_INHERITED_CLAUDE_IDENTITY')
    expect(requestText).toContain('interactive')
    expect(requestText).toContain('sandbox')
    expect(requestText).not.toContain(
      'You are Wegent, a helpful, harmless, and honest AI assistant.'
    )

    const matchingRequests = (await loadCapturedModelRequests(request)).filter(
      capture => isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(prompt)
    )
    expect(matchingRequests).toHaveLength(1)
  })

  test('normal mode ClaudeCode supports dialogue, follow-up, and session resume', async ({
    page,
    request,
  }) => {
    const contextToken = makeContextToken('claude_chat')
    const firstPrompt = `Remember this context token for the next turn: ${contextToken}`
    const followUpPrompt = 'What context token did I provide in the previous turn?'

    await openTaskPage(page, '/chat', claudeChatTeam.id, 'chat')

    await sendMessage(page, firstPrompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await expect(page.getByTestId('messages-container')).toContainText(
      `Mock model remembered ${contextToken}`,
      { timeout: RESPONSE_TIMEOUT_MS }
    )
    await waitForBackendTerminal(request, taskId)

    await sendMessage(page, `${followUpPrompt} Reply with only that token.`)
    await expect(page.getByTestId('messages-container')).toContainText(
      `Mock model resumed with ${contextToken}`,
      { timeout: RESPONSE_TIMEOUT_MS }
    )
    await waitForBackendTerminal(request, taskId)

    const secondRequest = await waitForCapturedModelRequest(
      request,
      capture =>
        isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(followUpPrompt),
      `ClaudeCode model request containing ${followUpPrompt}`
    )
    expect(extractText(secondRequest.body)).toContain(contextToken)
    expect(extractText(secondRequest.body)).toContain(firstPrompt)
  })

  test('legacy ClaudeCode completion without session proof starts a new session', async ({
    page,
    request,
  }) => {
    const contextToken = makeContextToken('claude_legacy_proof')
    const firstPrompt = `Remember this context token for the next turn: ${contextToken}`
    const followUpPrompt = 'Continue without asking for the previous turn.'

    await openTaskPage(page, '/chat', claudeChatTeam.id, 'chat')

    await sendMessage(page, firstPrompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await waitForBackendTerminal(request, taskId)
    const firstRequest = await waitForCapturedModelRequest(
      request,
      capture =>
        isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(firstPrompt),
      `ClaudeCode model request containing ${firstPrompt}`
    )
    expect(extractText(firstRequest.body)).toContain(contextToken)
    const user = await getCurrentUser(request)
    const before = await inspectExecutorSessionProof({ task_id: taskId, user_id: user.id })
    expect(before.sessions.length).toBeGreaterThan(0)
    const previousSession = before.sessions[0]
    const removal = await removeExecutorSessionProof({ task_id: taskId, user_id: user.id })
    expect(removal.removed).toBeGreaterThan(0)

    // The real Socket.IO continuation, request builder, executor, native Home
    // marker, and model service all run. Removing only the persisted proof
    // reproduces a historical successful completion from before proof saving.
    await sendMessage(page, followUpPrompt)
    await waitForBackendTerminal(request, taskId)
    const after = await inspectExecutorSessionProof({ task_id: taskId, user_id: user.id })
    expect(after.sessions.length).toBeGreaterThan(0)
    // The fixture returns completed subtasks newest first.
    expect(after.sessions[0]).not.toEqual(previousSession)
  })

  test('ClaudeCode clarification submits the selected option to the resumed model turn', async ({
    page,
    request,
  }) => {
    const prompt = `CLARIFICATION_DEFER_${makeContextToken('clarification')}`
    const toolUseId = `tool_${makeContextToken('clarification_tool').toLowerCase()}`
    const questionId = 'implementation_scope'
    const selectedValue = 'complete'

    await configureInteractiveFormRule(request, prompt, {
      id: toolUseId,
      nameIncludes: 'interactive_form_question',
      input: {
        questions: [
          {
            id: questionId,
            question: 'Which implementation scope should be used?',
            input_type: 'choice',
            options: [
              {
                label: 'Minimal',
                value: 'minimal',
                description: 'Make the smallest focused change.',
              },
              {
                label: 'Complete',
                value: selectedValue,
                description: 'Cover the full interaction flow.',
                recommended: true,
              },
            ],
            required: true,
            multi_select: false,
          },
        ],
      },
    })
    await openTaskPage(page, '/chat', claudeChatTeam.id, 'chat')

    await sendMessage(page, prompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)

    const initialRequest = await waitForCapturedModelRequest(
      request,
      capture => isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(prompt),
      `ClaudeCode model request containing ${prompt}`
    )
    expect(requestOffersTool(initialRequest.body, 'interactive_form_question')).toBe(true)

    const form = page.getByTestId('ask-user-form')
    await expect(form).toContainText('Which implementation scope should be used?', {
      timeout: RESPONSE_TIMEOUT_MS,
    })
    await page.getByTestId(`ask-user-option-${questionId}-1`).click()
    await page.getByTestId('ask-user-submit').click()

    const resumedRequest = await waitForCapturedModelRequest(
      request,
      capture => {
        return (
          isAnthropicMessagesRequest(capture) &&
          containsInteractiveFormAnswer(capture.body, toolUseId, questionId, selectedValue)
        )
      },
      `ClaudeCode resumed request containing selected clarification option ${selectedValue}`
    )
    expect(
      containsInteractiveFormAnswer(resumedRequest.body, toolUseId, questionId, selectedValue)
    ).toBe(true)
    await waitForBackendTerminal(request, taskId)

    const captures = await loadCapturedModelRequests(request)
    const clarificationRequests = captures.filter(
      capture => isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(prompt)
    )
    expect(clarificationRequests).toHaveLength(2)
    expect(
      containsInteractiveFormAnswer(
        clarificationRequests.at(-1)?.body,
        toolUseId,
        questionId,
        selectedValue
      )
    ).toBe(true)
  })

  test('ClaudeCode preserves a new clarification after answering the previous form', async ({
    page,
    request,
  }) => {
    const prompt = `CONSECUTIVE_CLARIFICATION_${makeContextToken('consecutive_clarification')}`
    const firstToolUseId = `tool_${makeContextToken('first_clarification').toLowerCase()}`
    const secondToolUseId = `tool_${makeContextToken('second_clarification').toLowerCase()}`
    const firstQuestionId = 'implementation_scope'
    const secondQuestionId = 'verification_scope'

    await configureInteractiveFormRule(request, prompt, [
      {
        id: firstToolUseId,
        nameIncludes: 'interactive_form_question',
        input: {
          questions: [
            {
              id: firstQuestionId,
              question: 'Which implementation scope should be used?',
              input_type: 'choice',
              options: [
                {
                  label: 'Minimal',
                  value: 'minimal',
                  description: 'Make the smallest focused change.',
                },
                {
                  label: 'Complete',
                  value: 'complete',
                  description: 'Cover the full interaction flow.',
                },
              ],
              required: true,
              multi_select: false,
            },
          ],
        },
      },
      {
        id: secondToolUseId,
        nameIncludes: 'interactive_form_question',
        text: 'The implementation scope is clear; one verification decision remains.',
        input: {
          questions: [
            {
              id: secondQuestionId,
              question: 'Which verification scope should be used?',
              input_type: 'choice',
              options: [
                {
                  label: 'Focused',
                  value: 'focused',
                  description: 'Run only the focused regression.',
                },
                {
                  label: 'Full',
                  value: 'full',
                  description: 'Run the complete verification suite.',
                },
              ],
              required: true,
              multi_select: false,
            },
          ],
        },
      },
    ])
    await openTaskPage(page, '/chat', claudeChatTeam.id, 'chat')

    await sendMessage(page, prompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)

    const firstForm = page
      .getByTestId('ask-user-form')
      .filter({ hasText: 'Which implementation scope should be used?' })
    await expect(firstForm).toBeVisible({
      timeout: RESPONSE_TIMEOUT_MS,
    })
    await page.getByTestId(`ask-user-option-${firstQuestionId}-1`).click()
    await firstForm.getByTestId('ask-user-submit').click()

    await waitForCapturedModelRequest(
      request,
      capture =>
        isAnthropicMessagesRequest(capture) &&
        containsInteractiveFormAnswer(capture.body, firstToolUseId, firstQuestionId, 'complete'),
      'ClaudeCode request containing the first clarification answer'
    )

    const secondForm = page
      .getByTestId('ask-user-form')
      .filter({ hasText: 'Which verification scope should be used?' })
    await expect(secondForm).toBeVisible({
      timeout: RESPONSE_TIMEOUT_MS,
    })
    await page.getByTestId(`ask-user-option-${secondQuestionId}-1`).click()
    await secondForm.getByTestId('ask-user-submit').click()

    await waitForCapturedModelRequest(
      request,
      capture =>
        isAnthropicMessagesRequest(capture) &&
        containsInteractiveFormAnswer(capture.body, secondToolUseId, secondQuestionId, 'full'),
      'ClaudeCode request containing the second clarification answer'
    )
    await waitForBackendTerminal(request, taskId)

    const captures = await loadCapturedModelRequests(request)
    const clarificationRequests = captures.filter(
      capture => isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(prompt)
    )
    expect(clarificationRequests).toHaveLength(3)
    expect(
      containsInteractiveFormAnswer(
        clarificationRequests[1]?.body,
        firstToolUseId,
        firstQuestionId,
        'complete'
      )
    ).toBe(true)
    expect(
      containsInteractiveFormAnswer(
        clarificationRequests[2]?.body,
        secondToolUseId,
        secondQuestionId,
        'full'
      )
    ).toBe(true)
  })

  test('coding mode ClaudeCode supports dialogue and follow-up', async ({ page, request }) => {
    await assertCodingConversationAndDiff(page, request, 'ClaudeCode')
  })

  test('coding mode Codex executes through app-server and resumes a follow-up', async ({
    page,
    request,
  }) => {
    await assertCodingConversationAndDiff(page, request, 'Codex')
  })

  for (const rewriteCompletedText of [false, true]) {
    test(
      rewriteCompletedText
        ? 'Codex completed text rewrites replace the same block and survive reload'
        : 'Codex phase changes keep one text block during streaming and after reload',
      async ({ page, request }) => {
        await assertCodexPhaseTransition(
          {
            page,
            configure: (prompt, steps) => configureToolScenario(request, prompt, steps),
            start: async prompt => {
              await openTaskPage(page, '/chat?agent=code', codexCodeTeam.id, 'code')
              await sendMessage(page, prompt)
              const taskId = await waitForTaskId(page)
              createdTaskIds.add(taskId)
              return taskId
            },
            waitForTerminal: taskId => waitForBackendTerminal(request, taskId),
            readTask: async taskId => {
              const response = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
                headers: authHeaders(),
              })
              expect(response.status()).toBe(200)
              return response.json()
            },
          },
          { rewriteCompletedText }
        )
      }
    )
  }

  test('routed bots retain legacy bindings until explicit rebind and enforce fixed cloud identity', async ({
    page,
    request,
  }) => {
    const prefix = 'e2e-routing-' + Date.now()
    const owner = Number((await getCurrentUser(request)).id)
    const headers = authHeaders()
    const resources: { path: string; headers: Record<string, string> }[] = []
    const workerPrompt = prefix + '-worker-policy'
    try {
      const ids: number[] = []
      for (const role of ['leader', 'worker', 'denied']) {
        const botName = prefix + '-' + role
        ids.push(
          await createBot(request, {
            botName,
            shellName: CODEX_SHELL_NAME,
            modelName: CODEX_MODEL_NAME,
            systemPrompt: role === 'worker' ? workerPrompt : prefix + '-original',
          })
        )
        resources.unshift({ path: 'bots/' + botName, headers })
      }
      const [leaderId, workerId, deniedId] = ids
      const policies = await seedRouting(
        request,
        headers,
        owner,
        prefix,
        CODEX_MODEL_SERVER_URL,
        resources
      )
      const teamId = await createRoutingTeam(request, headers, prefix, [leaderId], resources)
      await test.step('Edit a stale binding, reload and explicitly use the saved policy', async () => {
        await checkRoutingEdits(page, prefix, owner, teamId, leaderId, policies.leader)
      })
      await test.step('Reject an inaccessible model even with a same-name personal model', async () => {
        await createRoutingTeam(request, headers, prefix + '-denied', [deniedId], resources)
        await checkDeniedRouting(request, headers, prefix, owner, createdTaskIds)
        expect(
          (await loadCapturedModelRequests(request)).some(c =>
            extractText(c.body).includes(prefix + '-forbidden')
          )
        ).toBe(false)
      })
      await test.step('Send without selecting a model and verify both native model requests', async () => {
        const team = await createRoutingTeam(
          request,
          headers,
          prefix + '-team',
          [leaderId, workerId],
          resources
        )
        const prompt = prefix + '-delegate'
        const assignment = prefix + '-assignment'
        const result = prefix + '-done'
        await configureToolScenario(request, prompt, [
          {
            toolCalls: [
              {
                toolName: 'spawn_agent',
                arguments: {
                  task_name: 'review',
                  agent_type: prefix + '-worker-' + workerId,
                  message: assignment,
                  fork_turns: 'none',
                },
              },
            ],
          },
          { toolCalls: [{ toolName: 'wait_agent', arguments: { timeout_ms: 10000 } }] },
          { responseContent: result },
        ])
        await configureToolScenario(
          request,
          workerPrompt,
          [{ responseContent: prefix + '-reviewed' }],
          {
            'x-openai-subagent': 'collab_spawn',
          }
        )
        await openTaskPage(page, '/chat', team, 'chat')
        await expect(page.getByTestId('message-input')).toHaveAttribute(
          'data-team-id',
          String(team)
        )
        await sendMessage(page, prompt)
        const taskId = await waitForTaskId(page)
        createdTaskIds.add(taskId)
        await expect(page.getByTestId('messages-container')).toContainText(result, {
          timeout: RESPONSE_TIMEOUT_MS,
        })
        await waitForBackendTerminal(request, taskId)
        const captures = (await loadCapturedModelRequests(request)).filter(isOpenAIResponsesRequest)
        const leader = captures.find(c => extractText(c.body).includes(prompt))
        const worker = captures.find(
          c =>
            c.headers['x-openai-subagent'] === 'collab_spawn' &&
            JSON.stringify(c.body).includes(assignment) &&
            JSON.stringify(c.body).includes(workerPrompt)
        )
        expect(leader?.body).toMatchObject({ model: policies.leader.model.model_id })
        expect(worker?.body).toMatchObject({ model: policies.worker.model.model_id })
      })
    } finally {
      await cleanupFixtureStages([
        () => cleanupCreatedTasks(request),
        () => cleanupRouting(request, resources),
      ])
    }
  })

  test('standalone Codex Coordinate delegates to its configured worker Bot', async ({
    page,
    request,
  }, testInfo) => {
    const name = `e2e-coordinate-${Date.now()}`
    const prompt = `Delegate the review for ${name}`
    const workerInstruction = `Review documents using the policy ${name}`
    const assignment = `Inspect the document for ${name}`
    const childResult = `Reviewed by worker ${name}`
    const result = `Review complete ${name}`
    const sharedGrants = await sharedBotGrants(
      await resolveSkillRef(request, sharedCapability.skill),
      CODEX_MODEL_SERVER_URL + coordinateAuditPath(name)
    )
    const cleanup: string[] = []
    try {
      const bots = []
      for (const role of ['leader', 'worker'] as const) {
        const botName = `${name}-${role}`
        const response = await request.post(`${API_BASE_URL}/api/bots`, {
          headers: authHeaders(),
          data: {
            name: botName,
            shell_name: CODEX_SHELL_NAME,
            agent_config: { bind_model: CODEX_MODEL_NAME, bind_model_type: 'user' },
            system_prompt: role === 'worker' ? workerInstruction : 'Delegate the document review.',
            ...sharedGrants,
            namespace: 'default',
            is_active: true,
          },
        })
        expect(response.ok(), await response.text()).toBe(true)
        cleanup.unshift(`bots/${botName}`)
        bots.push({ bot_id: Number((await response.json()).id), role, bot_prompt: '' })
      }
      const created = await request.post(`${API_BASE_URL}/api/teams`, {
        headers: authHeaders(),
        data: {
          name,
          bots,
          workflow: { mode: 'coordinate', leader_bot_id: bots[0].bot_id },
          bind_mode: ['chat'],
          namespace: 'default',
          is_active: true,
          requires_workspace: false,
        },
      })
      expect(created.ok(), await created.text()).toBe(true)
      cleanup.unshift(`teams/${name}`)
      const teamId = Number((await created.json()).id)
      const role = `${name}-worker-${bots[1].bot_id}`
      await configureToolScenario(request, prompt, [
        ...sharedCodexProbe(),
        {
          toolCalls: [
            {
              toolName: 'spawn_agent',
              arguments: {
                task_name: 'review',
                agent_type: role,
                message: assignment,
                fork_turns: 'none',
              },
            },
          ],
        },
        { toolCalls: [{ toolName: 'wait_agent', arguments: { timeout_ms: 10000 } }] },
        { responseContent: result },
      ])
      await configureToolScenario(
        request,
        workerInstruction,
        [...sharedCodexProbe(), { responseContent: childResult }],
        {
          'x-openai-subagent': 'collab_spawn',
        }
      )
      await openTaskPage(page, '/chat', teamId, 'chat')
      const input = page.getByTestId('message-input')
      await expect(input).toHaveAttribute('data-team-id', String(teamId))
      await expect(input).toHaveAttribute('contenteditable', 'true')
      await input.fill(prompt)
      await testInfo.attach('coordinate-codex-entry', {
        body: await page.screenshot(),
        contentType: 'image/png',
      })
      await page.getByTestId('send-button').click()
      const taskId = await waitForTaskId(page)
      createdTaskIds.add(taskId)
      await expect(page.getByTestId('messages-container')).toContainText(result, {
        timeout: RESPONSE_TIMEOUT_MS,
      })
      await waitForBackendTerminal(request, taskId)
      const captures = await loadCapturedModelRequests(request)
      const worker = captures.findIndex(
        capture =>
          isOpenAIResponsesRequest(capture) &&
          capture.headers['x-openai-subagent'] === 'collab_spawn' &&
          JSON.stringify(capture.body).includes(assignment) &&
          JSON.stringify(capture.body).includes(workerInstruction)
      )
      expect(worker).toBeGreaterThanOrEqual(0)
      const childRequests = captures.filter(
        capture =>
          capture.headers['x-openai-subagent'] === 'collab_spawn' &&
          JSON.stringify(capture.body).includes(assignment)
      )
      for (const marker of [sharedCapability.heading, sharedCapability.result])
        expect(
          childRequests.some(capture => toolOutputContains(capture.body, marker)),
          marker
        ).toBe(true)
      const leader = captures
        .slice(0, worker)
        .filter(
          c =>
            isOpenAIResponsesRequest(c) &&
            !c.headers['x-openai-subagent'] &&
            JSON.stringify(c.body).includes(prompt)
        )
      expect(leader.some(c => toolOutputContains(c.body, sharedCapability.heading))).toBe(true)
      const leaderReceipt = botMcpReceipt(
        leader.map(c => c.body),
        sharedCapability.result
      )
      const workerReceipt = botMcpReceipt(
        childRequests.map(c => c.body),
        sharedCapability.result
      )
      expect(workerReceipt).not.toBe(leaderReceipt)
      await testInfo.attach('coordinate-bot-capabilities', {
        body: JSON.stringify({
          teamId,
          taskId,
          leaderBotId: bots[0].bot_id,
          leaderReceipt,
          workerReceipt,
          calls: await verifyCoordinateAudit(
            request,
            MOCK_MODEL_SERVER_URL + coordinateAuditPath(name),
            leaderReceipt,
            workerReceipt
          ),
          workerBotId: bots[1].bot_id,
          nativeRole: role,
          skillHeading: sharedCapability.heading,
          mcpResult: sharedCapability.result,
        }),
        contentType: 'application/json',
      })
      expect(
        captures
          .slice(worker + 1)
          .some(
            capture =>
              isOpenAIResponsesRequest(capture) &&
              !capture.headers['x-openai-subagent'] &&
              JSON.stringify(capture.body).includes(prompt) &&
              JSON.stringify(capture.body).includes(childResult)
          )
      ).toBe(true)
      const detail = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
        headers: authHeaders(),
      })
      expect(detail.ok()).toBe(true)
      const task = await detail.json()
      expect(task.device_id).toBeFalsy()
      expect(task.subtasks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            team_id: teamId,
            role: 'ASSISTANT',
            status: 'COMPLETED',
            executor_name: expect.stringMatching(/^wegent-task-/),
          }),
        ])
      )
      await testInfo.attach('coordinate-codex-delivery', {
        body: await page.screenshot(),
        contentType: 'image/png',
      })
    } finally {
      for (const path of cleanup) {
        const removed = await request.delete(`${API_BASE_URL}/api/v1/namespaces/default/${path}`, {
          headers: authHeaders(),
        })
        expect([200, 204, 404]).toContain(removed.status())
      }
    }
  })

  for (const runtime of ['ClaudeCode', 'Codex'] as const) {
    test(`standalone ${runtime} Pipeline applies each Bot skill and MCP grant`, async ({
      page,
      request,
    }, testInfo) => {
      const apiClient = createApiClient(request, API_BASE_URL, token)
      const name = makeContextToken('capability').toLowerCase().replaceAll('_', '-')
      const codex = runtime === 'Codex'
      const cleanup: string[] = []
      const auditPath = '/mcp-control/probe-calls/' + name
      const skillCleanup: number[] = []
      const bots: {
        bot_id: number
        role: string
        bot_prompt: string
        requireConfirmation: boolean
        contextPassing: string
      }[] = []
      const prompts = ['leader', 'worker'].map(role => name + '-' + role + '-instruction')
      try {
        const grants = [
          await createGroupBotCapability(apiClient, 'leader', name, skillCleanup),
          await createGroupBotCapability(apiClient, 'worker', name, skillCleanup),
        ]
        for (const [i, grant] of grants.entries()) {
          grant.config.mcp_servers[grant.serverId].args.push(
            (codex ? CODEX_MODEL_SERVER_URL : CLAUDE_MODEL_SERVER_URL) + auditPath
          )
          const bot = name + '-' + i
          const created = await request.post(API_BASE_URL + '/api/bots', {
            headers: authHeaders(),
            data: {
              name: bot,
              shell_name: codex ? CODEX_SHELL_NAME : CLAUDE_SHELL_NAME,
              agent_config: {
                bind_model: codex ? CODEX_MODEL_NAME : CLAUDE_MODEL_NAME,
                bind_model_type: 'user',
              },
              system_prompt: prompts[i],
              namespace: 'default',
              is_active: true,
              inherit_base_capabilities: false,
              ...grant.config,
            },
          })
          expect(created.ok(), await created.text()).toBe(true)
          cleanup.unshift('bots/' + bot)
          bots.push({
            bot_id: Number((await created.json()).id),
            role: i === 0 ? 'leader' : 'worker',
            bot_prompt: prompts[i],
            requireConfirmation: false,
            contextPassing: 'none',
          })
          await configureToolScenario(request, prompts[i], [
            ...groupBotProbe(runtime, grant, grants[1 - i]),
            { responseContent: name + '-done-' + i },
          ])
        }
        const team = await request.post(API_BASE_URL + '/api/teams', {
          headers: authHeaders(),
          data: {
            name,
            bots,
            workflow: { mode: 'pipeline', leader_bot_id: bots[0].bot_id },
            bind_mode: ['chat'],
            namespace: 'default',
            is_active: true,
            requires_workspace: false,
          },
        })
        expect(team.ok(), await team.text()).toBe(true)
        cleanup.unshift('teams/' + name)
        const teamId = Number((await team.json()).id)
        await openTaskPage(page, '/chat', teamId, 'chat')
        await testInfo.attach('pipeline-capability-entry', {
          body: await page.screenshot(),
          contentType: 'image/png',
        })
        await sendMessage(page, name)
        const taskId = await waitForTaskId(page)
        createdTaskIds.add(taskId)
        await expect(page.getByTestId('messages-container')).toContainText(name + '-done-1', {
          timeout: RESPONSE_TIMEOUT_MS,
        })
        await waitForBackendTerminal(request, taskId)
        const captures = await loadCapturedModelRequests(request)
        const evidence = grants.map((grant, i) => {
          const turns = captures
            .filter(c => JSON.stringify(c.body).includes(prompts[i]))
            .map(c => c.body as Record<string, unknown>)
          return { botId: bots[i].bot_id, ...verifyGroupBotProbe(turns, grant, grants[1 - i]) }
        })
        expect(evidence[0].receipt).not.toBe(evidence[1].receipt)
        const response = await request.get(API_BASE_URL + '/api/tasks/' + taskId, {
          headers: authHeaders(),
        })
        expect(response.ok()).toBe(true)
        const detail = await response.json()
        expect(detail.device_id).toBeFalsy()
        const executors = detail.subtasks.filter((s: { role: string }) => s.role === 'ASSISTANT')
        expect(executors).toHaveLength(2)
        expect(executors.map((s: { bot_ids: number[] }) => s.bot_ids)).toEqual(
          bots.map(bot => [bot.bot_id])
        )
        for (const subtask of executors)
          expect(subtask).toMatchObject({
            team_id: teamId,
            status: 'COMPLETED',
            executor_name: expect.stringMatching(/^wegent-task-/),
          })
        await testInfo.attach('pipeline-capability-delivery', {
          body: await page.screenshot(),
          contentType: 'image/png',
        })
        await testInfo.attach('pipeline-bot-capabilities', {
          body: JSON.stringify({
            teamId,
            taskId,
            runtime,
            evidence,
            subtasks: executors.map((s: { id: number; executor_name: string }) => ({
              id: s.id,
              executor: s.executor_name,
            })),
          }),
          contentType: 'application/json',
        })
        const observe = async () => {
          const response = await request.get(MOCK_MODEL_SERVER_URL + auditPath)
          expect(response.ok()).toBe(true)
          return response.json()
        }
        const allowed = await observe()
        expect(allowed).toEqual(
          evidence.map((item, i) => ({ tool: grants[i].tool, receipt: item.receipt }))
        )
        const solo = await request.put(API_BASE_URL + '/api/teams/' + teamId, {
          headers: authHeaders(),
          data: { bots: [bots[0]], workflow: { mode: 'solo', leader_bot_id: bots[0].bot_id } },
        })
        expect(solo.ok(), await solo.text()).toBe(true)
        const soloPrompt = name + '-verify-solo-capability'
        await configureToolScenario(request, soloPrompt, [
          ...groupBotProbe(runtime, grants[0], grants[1]),
          { responseContent: soloPrompt + '-delivered' },
        ])
        await openTaskPage(page, '/chat', teamId, 'chat')
        await sendMessage(page, soloPrompt)
        const soloTask = await waitForTaskId(page)
        createdTaskIds.add(soloTask)
        await expect(page.getByTestId('messages-container')).toContainText(
          soloPrompt + '-delivered',
          { timeout: RESPONSE_TIMEOUT_MS }
        )
        await waitForBackendTerminal(request, soloTask)
        const soloResponse = await request.get(API_BASE_URL + '/api/tasks/' + soloTask, {
          headers: authHeaders(),
        })
        expect(soloResponse.ok()).toBe(true)
        const soloDetail = await soloResponse.json()
        expect(soloDetail.device_id).toBeFalsy()
        expect(soloDetail.subtasks.filter((s: { role: string }) => s.role === 'ASSISTANT')).toEqual(
          [
            expect.objectContaining({
              team_id: teamId,
              bot_ids: [bots[0].bot_id],
              status: 'COMPLETED',
              executor_name: expect.stringMatching(/^wegent-task-/),
            }),
          ]
        )
        const soloEvidence = verifyGroupBotProbe(
          (await loadCapturedModelRequests(request))
            .filter(c => JSON.stringify(c.body).includes(soloPrompt))
            .map(c => c.body as Record<string, unknown>),
          grants[0],
          grants[1]
        )
        await testInfo.attach('solo-bot-capabilities', {
          body: JSON.stringify({
            teamId,
            taskId: soloTask,
            botId: bots[0].bot_id,
            ...soloEvidence,
          }),
          contentType: 'application/json',
        })
        await testInfo.attach('solo-capability-delivery', {
          body: await page.screenshot(),
          contentType: 'image/png',
        })
        const beforeRefusal = await observe()
        expect(beforeRefusal).toEqual([
          ...allowed,
          { tool: grants[0].tool, receipt: soloEvidence.receipt },
        ])
        // The dedicated Codex Coordinate scenario below covers native delegation and shared MCPs.
        if (!codex) {
          const changed = await request.put(API_BASE_URL + '/api/teams/' + teamId, {
            headers: authHeaders(),
            data: { bots, workflow: { mode: 'coordinate', leader_bot_id: bots[0].bot_id } },
          })
          expect(changed.ok(), await changed.text()).toBe(true)
          await openTaskPage(page, '/chat', teamId, 'chat')
          const coordinatePrompt = name + '-verify-coordinated-bot-mcp-and-skill'
          const childResult = name + '-native-member-completed'
          const parentResult = name + '-coordinate-completed'
          const workBrief = 'Execute the delegated verification ' + name
          const worker = grants[1]
          await configureToolScenario(request, prompts[1], [
            {
              toolCalls: [
                {
                  toolName: `mcp__${worker.serverId}__${worker.tool}`,
                  arguments: { code: '6 * 14' },
                },
              ],
            },
            { responseContent: childResult },
          ])
          await configureToolScenario(request, coordinatePrompt, [
            {
              toolCalls: [
                {
                  toolName: 'Agent',
                  arguments: {
                    description: 'Run the configured worker',
                    subagent_type: `${name}-1-${bots[1].bot_id}`,
                    prompt: workBrief,
                    run_in_background: false,
                  },
                },
              ],
            },
            { responseContent: parentResult },
          ])
          await sendMessage(page, coordinatePrompt)
          const coordinateTask = await waitForTaskId(page)
          createdTaskIds.add(coordinateTask)
          await expect(page.getByTestId('messages-container')).toContainText(parentResult, {
            timeout: RESPONSE_TIMEOUT_MS,
          })
          await waitForBackendTerminal(request, coordinateTask)
          const observed = await request.get(API_BASE_URL + '/api/tasks/' + coordinateTask, {
            headers: authHeaders(),
          })
          expect(observed.ok(), await observed.text()).toBe(true)
          const task = await observed.json()
          expect(task.status).toBe('COMPLETED')
          const assistants = task.subtasks.filter((s: { role: string }) => s.role === 'ASSISTANT')
          expect(assistants).toEqual([
            expect.objectContaining({
              status: 'COMPLETED',
              executor_name: expect.stringMatching(/^wegent-task-/),
            }),
          ])
          const requests = (await loadCapturedModelRequests(request)).map(c => c.body)
          expect(
            requests.some(body => {
              const text = JSON.stringify(body)
              return text.includes(coordinatePrompt) && text.includes(childResult)
            })
          ).toBe(true)
          expect(
            requests.some(body => {
              const text = JSON.stringify(body)
              return (
                text.includes(workBrief) &&
                text.includes(prompts[1]) &&
                text.includes(worker.marker) &&
                text.includes(worker.result) &&
                !text.includes(coordinatePrompt)
              )
            })
          ).toBe(true)
          expect(await observe()).toEqual([
            ...beforeRefusal,
            { tool: worker.tool, receipt: expect.stringMatching(/^MCP_RECEIPT:/) },
          ])
        }
      } finally {
        await deleteBotCapabilityFixtures(apiClient, cleanup, skillCleanup)
        expect((await request.delete(MOCK_MODEL_SERVER_URL + auditPath)).ok()).toBe(true)
      }
    })
  }

  test('Codex Coordinate shares different MCPs and uses each Bot’s own Skill', async ({
    page,
    request,
  }) => {
    const api = createApiClient(request, API_BASE_URL, token)
    const name = makeContextToken('codex-team-grants').toLowerCase().replaceAll('_', '-')
    const cleanup: string[] = []
    const skillCleanup: number[] = []
    const auditPath = coordinateAuditPath(name)
    const prompt = `Coordinate the plan for ${name}`
    const assignment = `Write the plan for ${name}`
    const completed = `Plan and result delivered for ${name}`
    try {
      const grants = [
        await createGroupBotCapability(api, 'leader', name, skillCleanup),
        await createGroupBotCapability(api, 'worker', name, skillCleanup),
      ]
      const bots = []
      for (const [index, role] of (['leader', 'worker'] as const).entries()) {
        const grant = grants[index]
        grant.config.mcp_servers[grant.serverId].args.push(CODEX_MODEL_SERVER_URL + auditPath)
        const botName = `${name}-${role}`
        const response = await request.post(`${API_BASE_URL}/api/bots`, {
          headers: authHeaders(),
          data: {
            name: botName,
            shell_name: CODEX_SHELL_NAME,
            agent_config: { bind_model: CODEX_MODEL_NAME, bind_model_type: 'user' },
            system_prompt: `Coordinate as ${botName}`,
            namespace: 'default',
            is_active: true,
            inherit_base_capabilities: false,
            ...grant.config,
          },
        })
        expect(response.ok(), await response.text()).toBe(true)
        cleanup.unshift(`bots/${botName}`)
        bots.push({ bot_id: Number((await response.json()).id), role, bot_prompt: '' })
      }
      const created = await request.post(`${API_BASE_URL}/api/teams`, {
        headers: authHeaders(),
        data: {
          name,
          bots,
          workflow: { mode: 'coordinate', leader_bot_id: bots[0].bot_id },
          bind_mode: ['chat'],
          namespace: 'default',
          is_active: true,
          requires_workspace: false,
        },
      })
      expect(created.ok(), await created.text()).toBe(true)
      cleanup.unshift(`teams/${name}`)
      const teamId = Number((await created.json()).id)
      const [leader, worker] = grants
      const [leaderSkill, leaderMcp] = groupBotProbe('Codex', leader, worker)
      const [, workerMcp] = groupBotProbe('Codex', worker, leader)
      await configureToolScenario(request, prompt, [
        leaderSkill,
        leaderMcp,
        {
          toolCalls: [
            {
              toolName: 'spawn_agent',
              arguments: {
                task_name: 'plan',
                agent_type: `${name}-worker-${bots[1].bot_id}`,
                message: assignment,
                fork_turns: 'none',
              },
            },
          ],
        },
        { toolCalls: [{ toolName: 'wait_agent', arguments: { timeout_ms: 10000 } }] },
        { responseContent: completed },
      ])
      await configureToolScenario(
        request,
        `For the configured Skill ${worker.name}, read and follow `,
        [
          {
            toolCalls: [
              {
                toolName: 'exec_command',
                arguments: {
                  cmd: `$scenario.read_configured_skill:${worker.name}`,
                },
              },
            ],
          },
          workerMcp,
          leaderMcp,
          { responseContent: `Worker finished ${name}` },
        ],
        { 'x-openai-subagent': 'collab_spawn' }
      )
      await openTaskPage(page, '/chat', teamId, 'chat')
      await sendMessage(page, prompt)
      const taskId = await waitForTaskId(page)
      createdTaskIds.add(taskId)
      await expect(page.getByTestId('messages-container')).toContainText(completed, {
        timeout: RESPONSE_TIMEOUT_MS,
      })
      await waitForBackendTerminal(request, taskId)
      const captures = await loadCapturedModelRequests(request)
      const root = captures.filter(
        capture =>
          !capture.headers['x-openai-subagent'] && JSON.stringify(capture.body).includes(prompt)
      )
      const child = captures.filter(
        capture =>
          capture.headers['x-openai-subagent'] === 'collab_spawn' &&
          JSON.stringify(capture.body).includes(assignment)
      )
      for (const marker of [leader.marker, leader.result])
        expect(
          root.some(capture => toolOutputContains(capture.body, marker)),
          marker
        ).toBe(true)
      for (const marker of [worker.marker, worker.result, leader.result])
        expect(
          child.some(capture => toolOutputContains(capture.body, marker)),
          marker
        ).toBe(true)
    } finally {
      await deleteBotCapabilityFixtures(api, cleanup, skillCleanup)
      await request.delete(MOCK_MODEL_SERVER_URL + auditPath)
    }
  })

  test('Codex Coordinate delivers the native report of unfinished members by default', async ({
    page,
    request,
  }) => {
    const name = `e2e-coordinate-completion-${Date.now()}`
    const cleanup: string[] = []
    try {
      const bots = []
      for (const role of ['leader', 'worker'] as const) {
        const botName = `${name}-${role}`
        const response = await request.post(`${API_BASE_URL}/api/bots`, {
          headers: authHeaders(),
          data: {
            name: botName,
            shell_name: CODEX_SHELL_NAME,
            agent_config: { bind_model: CODEX_MODEL_NAME, bind_model_type: 'user' },
            system_prompt: role === 'worker' ? 'Review the document.' : 'Coordinate the work.',
            namespace: 'default',
            is_active: true,
            inherit_base_capabilities: false,
          },
        })
        expect(response.ok(), await response.text()).toBe(true)
        cleanup.unshift(`bots/${botName}`)
        bots.push({ bot_id: Number((await response.json()).id), role, bot_prompt: '' })
      }
      const created = await request.post(`${API_BASE_URL}/api/teams`, {
        headers: authHeaders(),
        data: {
          name,
          bots,
          workflow: { mode: 'coordinate', leader_bot_id: bots[0].bot_id },
          bind_mode: ['chat'],
          namespace: 'default',
          is_active: true,
          requires_workspace: false,
        },
      })
      expect(created.ok(), await created.text()).toBe(true)
      cleanup.unshift(`teams/${name}`)
      const teamId = Number((await created.json()).id)
      const role = `${name}-worker-${bots[1].bot_id}`
      const prompt = `Coordinate the document review for ${name}`
      const report = `Unfinished: ${role} has not returned a review. The document is ready.`
      await configureToolScenario(request, prompt, [{ responseContent: report }])
      await openTaskPage(page, '/chat', teamId, 'chat')
      await sendMessage(page, prompt)
      const taskId = await waitForTaskId(page)
      createdTaskIds.add(taskId)
      await expect(page.getByTestId('messages-container')).toContainText(report, {
        timeout: RESPONSE_TIMEOUT_MS,
      })
      await waitForBackendTerminal(request, taskId)
      const detail = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
        headers: authHeaders(),
      })
      expect(detail.ok(), await detail.text()).toBe(true)
      expect((await detail.json()).status).toBe('COMPLETED')
      expect(
        (await loadCapturedModelRequests(request)).some(capture => {
          const text = JSON.stringify(capture.body)
          return (
            text.includes(prompt) &&
            text.includes(`Team roles: ${role}`) &&
            text.includes('reason in a progress update') &&
            text.includes('In the final answer, report every member still unfinished')
          )
        })
      ).toBe(true)
    } finally {
      for (const path of cleanup) {
        const removed = await request.delete(`${API_BASE_URL}/api/v1/namespaces/default/${path}`, {
          headers: authHeaders(),
        })
        expect(removed.ok(), await removed.text()).toBe(true)
      }
    }
  })

  test('coding mode Codex uses configured Skill and MCP', async ({ page, request }) => {
    const prompt = `CODEX_SKILL_MCP_E2E_${makeContextToken('capability')}`
    const successMarker = 'CODEX_SKILL_MCP_EFFECTIVE'
    await resetMockMcp(request)
    await configureToolScenario(request, prompt, [
      {
        toolCalls: [
          {
            toolName: 'exec_command',
            arguments: {
              cmd: "test -f .codex/skills/interactive/SKILL.md && printf 'CODEX_SKILL_DEPLOYED'",
            },
          },
        ],
      },
      {
        toolCalls: [
          {
            toolName: 'get_document_info',
            arguments: { nodeId: 'doc-d1' },
          },
        ],
      },
      { responseContent: successMarker },
    ])

    await openTaskPage(page, '/chat?agent=code', codexCodeTeam.id, 'code')
    await sendMessage(page, prompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await expect(page.getByTestId('messages-container')).toContainText(successMarker, {
      timeout: RESPONSE_TIMEOUT_MS,
    })
    await waitForBackendTerminal(request, taskId)

    const calls = await getMockMcpCalls(request)
    expect(calls).toContainEqual(
      expect.objectContaining({
        name: 'get_document_info',
        arguments: expect.objectContaining({ nodeId: 'doc-d1' }),
        isError: false,
      })
    )
    const captures = await loadCapturedModelRequests(request)
    expect(
      captures.some(capture => JSON.stringify(capture.body).includes('CODEX_SKILL_DEPLOYED'))
    ).toBe(true)
  })

  test('ordinary device task stays on the web and offers device management', async ({
    page,
    request,
  }, testInfo) => {
    await waitForWeworkDeviceOnline(request)
    const prompt = makeContextToken('device_web_task')
    await configureTaskPagePreferences(page, deviceTeam.id, 'task')
    await page.goto('/devices', { waitUntil: 'domcontentloaded' })
    await page.getByTestId(`start-device-chat-${DEVICE_ID}`).click()
    await dismissOnboardingTour(page)
    await ensureMessageInputReady(page)
    await selectModel(page, DEVICE_CLAUDE_MODEL_NAME)
    await sendMessage(page, prompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await waitForBackendTerminal(request, taskId)
    await expect(page).toHaveURL(
      url => url.pathname === '/devices/chat' && url.searchParams.get('taskId') === String(taskId)
    )
    await expect(page.getByTestId('task-copy-web-link')).toBeVisible()
    await page.getByTestId('device-overview').click()
    await expect(page.getByTestId('device-overview-manage')).toHaveAttribute('href', '/devices')
    await page.keyboard.press('Escape')
    await expect(page.locator('a[href^="wework://platform-tasks/"]')).toHaveCount(0)
    await testInfo.attach('ordinary-device-task-web', {
      body: await page.screenshot(),
      contentType: 'image/png',
    })
  })

  test('folder cleanup handles a confirmed online session and an offline device together', async ({
    page,
    request,
  }) => {
    await waitForWeworkDeviceOnline(request)
    const prompt = makeContextToken('folder_cleanup_device')
    const project = await seedMentionProject(request, prompt)
    await configureTaskPagePreferences(page, deviceTeam.id, 'task')
    await page.goto('/devices', { waitUntil: 'domcontentloaded' })
    await page.getByTestId(`start-device-chat-${DEVICE_ID}`).click()
    await dismissOnboardingTour(page)
    await ensureMessageInputReady(page)
    await selectModel(page, DEVICE_CLAUDE_MODEL_NAME)
    await sendMessage(page, prompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await waitForBackendTerminal(request, taskId)

    const linked = await request.post(`${API_BASE_URL}/api/projects/${project.id}/tasks`, {
      headers: authHeaders(),
      data: { task_id: taskId },
    })
    expect(linked.status(), await linked.text()).toBe(201)
    const offlineTaskId = await seedMentionTask(request, {
      title: `${prompt}-offline`,
      prompt: 'Create a history entry for the offline device',
      projectId: project.id,
    })
    await waitForBackendTerminal(request, offlineTaskId)
    await runIsolatedDatabasePython(
      '-c',
      { task_id: offlineTaskId, online_task_id: taskId },
      30_000,
      `import asyncio, json, os, uuid
from app.db.session import SessionLocal
from app.services.adapters.task_kinds.operations import INPROCESS_CHAT_EXECUTOR
from app.services.execution.device_socketio import ProjectDeviceRoutes
from app.stores.tasks import subtask_store, task_store
payload = json.loads(os.environ["WEGENT_ISOLATED_DATABASE_REQUEST"])
with SessionLocal() as db:
    online_task = task_store.get_by_id(db, task_id=payload["online_task_id"])
    online_refs, _ = subtask_store.project_deletion_runtime_refs(
        db, task_id=online_task.id, owner_user_id=online_task.user_id,
        chat_executor=INPROCESS_CHAT_EXECUTOR,
    )
    (route,) = {name.removeprefix("device-") for _, name in online_refs if name.startswith("device-")}
    owner = online_task.user_id
    task = task_store.get_by_id(db, task_id=payload["task_id"])
    messages = subtask_store.list_by_task_unfiltered(db, task_id=task.id, owner_user_id=task.user_id)
    assert messages
    offline_device = "device-e2e-offline-" + uuid.uuid4().hex
    for message in messages:
        message.executor_name = offline_device
        message.executor_deleted_at = False
    db.commit()
info = asyncio.run(ProjectDeviceRoutes().online(owner, route))
assert info and info["runtime_features"]["projectTaskClose"] is True`
    )
    const deleted = await request.delete(`${API_BASE_URL}/api/tasks/bulk`, {
      headers: authHeaders(),
      data: { project_id: project.id, task_ids: [String(taskId), String(offlineTaskId)] },
    })
    expect(deleted.status(), await deleted.text()).toBe(200)
    expect(await deleted.json()).toMatchObject({
      deleted_task_ids: [String(taskId), String(offlineTaskId)],
      failed_task_ids: [],
      busy_task_ids: [],
      queued_task_ids: [],
    })
    createdTaskIds.delete(taskId)
    createdTaskIds.delete(offlineTaskId)
  })

  test('Wework app device supports ClaudeCode dialogue and follow-up', async ({
    page,
    request,
  }) => {
    const contextToken = makeContextToken('device')
    const firstPrompt = `Remember this device context token: ${contextToken}`
    const followUpPrompt = 'What context token did I provide in the previous device turn?'

    await waitForWeworkDeviceOnline(request)
    const deviceResponse = await request.get(`${API_BASE_URL}/api/devices`, {
      headers: authHeaders(),
    })
    expect(deviceResponse.status()).toBe(200)
    const deviceBody = await deviceResponse.json()
    const targetId = deviceBody.items.find(
      (device: { device_id: string }) => device.device_id === DEVICE_ID
    )?.execution_target_id
    expect(targetId).toMatch(/^app-record-\d+$/)
    await configureTaskPagePreferences(page, deviceTeam.id, 'task')
    const [loadedDevices] = await Promise.all([
      page.waitForResponse(
        response =>
          new URL(response.url()).pathname === '/api/devices' &&
          response.request().method() === 'GET'
      ),
      page.goto('/devices', { waitUntil: 'domcontentloaded' }),
    ])
    expect(loadedDevices.status()).toBe(200)
    await expect(page.getByTestId('device-section-local')).toContainText('E2E ClaudeCode Device')
    const startChatButton = page.getByTestId(`start-device-chat-${DEVICE_ID}`)
    await expect(startChatButton).toBeEnabled()
    await startChatButton.click()
    await expect(page).toHaveURL(url => {
      return url.pathname === '/devices/chat' && url.searchParams.get('deviceId') === targetId
    })
    await dismissOnboardingTour(page)
    await ensureMessageInputReady(page)
    const deviceSelector = page.getByTestId('device-chat-target-select')
    await expect(deviceSelector).toHaveValue(targetId)
    await expect(page.getByTestId(`device-chat-option-${targetId}`)).toContainText(
      'E2E ClaudeCode Device'
    )
    await selectModel(page, DEVICE_CLAUDE_MODEL_NAME)

    await sendMessage(page, firstPrompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await expect(page).toHaveURL(url => {
      return url.pathname === '/devices/chat' && url.searchParams.get('taskId') === String(taskId)
    })
    await expect(deviceSelector).toHaveValue(targetId)
    await expect(deviceSelector).toBeDisabled()
    await expect(page.getByTestId('messages-container')).toContainText(
      `Mock model remembered ${contextToken}`,
      { timeout: RESPONSE_TIMEOUT_MS }
    )
    await waitForBackendTerminal(request, taskId)

    await sendMessage(page, `${followUpPrompt} Reply with only that token.`)
    await expect(page.getByTestId('messages-container')).toContainText(
      `Mock model resumed with ${contextToken}`,
      { timeout: RESPONSE_TIMEOUT_MS }
    )
    await waitForBackendTerminal(request, taskId)

    const secondRequest = await waitForCapturedModelRequest(
      request,
      capture =>
        isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(followUpPrompt),
      `local ClaudeCode model request containing ${followUpPrompt}`
    )
    expect(extractText(secondRequest.body)).toContain(contextToken)
    expect(extractText(secondRequest.body)).toContain(firstPrompt)

    // Exercise the same task through its public message API without rendering
    // the oversized response in the browser.
    await page.goto('about:blank')
    await assertOversizedDeviceCompletionFailure(request, taskId)
  })

  test('device ClaudeCode preserves streamed text order after completion and reload', async ({
    page,
    request,
  }) => {
    const prompt = `Return the ordered device response for ${makeContextToken('device_order')}`
    // Each model delta spans several of the real Executor's 256-character
    // frames. Distinct text in every frame exposes even a single swap.
    const reply = ['first', 'second', 'third', 'last']
      .map((label, index) =>
        [0, 1, 2].map(part => `${label}-${part}-${String(index * 3 + part).repeat(245)}`).join('')
      )
      .join(' ')

    await waitForWeworkDeviceOnline(request)
    await configureStreamRule(request, prompt, reply)
    const sent = await request.post(`${API_BASE_URL}/api/device-chat/tasks`, {
      headers: authHeaders(),
      data: {
        teamId: deviceTeam.id,
        deviceId: DEVICE_ID,
        message: prompt,
        taskType: 'task',
        clientOrigin: 'frontend',
      },
    })
    expect(sent.status()).toBe(200)
    const { taskId, assistantSubtaskId, deviceId, aiTriggered } = (await sent.json()) as {
      taskId: number
      assistantSubtaskId: number
      deviceId: string
      aiTriggered: boolean
    }
    expect(taskId).toBeGreaterThan(0)
    createdTaskIds.add(taskId)
    expect(assistantSubtaskId).toBeGreaterThan(0)
    expect(deviceId).toBeTruthy()
    expect(aiTriggered).toBe(true)
    await waitForBackendTerminal(request, taskId)

    const detail = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
      headers: authHeaders(),
    })
    expect(detail.status()).toBe(200)
    const { subtasks } = (await detail.json()) as {
      subtasks: Array<{
        id: number
        status: string
        result?: { value?: string; blocks?: Array<{ type: string; content?: string }> }
      }>
    }
    const assistant = subtasks.find(subtask => subtask.id === assistantSubtaskId)
    expect(assistant?.status).toBe('COMPLETED')
    expect(assistant?.result?.value).toBe(reply)
    const textBlocks = assistant?.result?.blocks?.filter(block => block.type === 'text') ?? []
    expect(textBlocks.map(block => block.content).join('')).toBe(reply)

    await configureTaskPagePreferences(page, deviceTeam.id, 'task')
    await page.goto(`/devices/chat?${new URLSearchParams({ deviceId, taskId: String(taskId) })}`)
    await expect(page.getByTestId('messages-container')).toContainText(reply)
    await page.reload()
    await expect(page.getByTestId('messages-container')).toContainText(reply)
  })

  test('device Codex preserves the native question across a reload and accepts an answer', async ({
    page,
    request,
  }) => {
    const prompt = makeContextToken('device_codex_form')
    const questionId = 'device_codex_choice'
    const question = 'Continue this device conversation?'
    const reply = `Codex resumed device turn ${prompt}`
    await configureToolScenario(request, prompt, [
      {
        toolCalls: [
          {
            toolName: 'request_user_input',
            arguments: {
              questions: [
                {
                  id: questionId,
                  header: 'Device turn',
                  question,
                  options: [
                    { label: 'Continue', description: 'Resume the current turn.' },
                    { label: 'Stop', description: 'Finish without resuming.' },
                  ],
                },
              ],
            },
          },
        ],
      },
      { responseContent: reply },
    ])
    await openTaskPage(
      page,
      `/devices/chat?deviceId=${TRADITIONAL_DEVICE_ID}`,
      deviceCodexTeam.id,
      'task'
    )
    await expect(page.getByTestId('device-chat-target-select')).toHaveValue(TRADITIONAL_DEVICE_ID)
    await sendMessage(page, prompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    const form = page.getByTestId('ask-user-form')
    await expect(form).toContainText(question, { timeout: 30_000 })
    await waitForBackendTerminal(request, taskId)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(form).toContainText(question, { timeout: 10_000 })
    await page.getByTestId(`ask-user-option-${questionId}-0`).click()
    await form.getByTestId('ask-user-submit').click()
    await expect(page.getByTestId('messages-container')).toContainText(reply, { timeout: 30_000 })
    await waitForBackendTerminal(request, taskId)
  })

  test('device Codex expires an unanswered native question and releases its Home', async ({
    page,
    request,
  }, testInfo) => {
    const timeoutMs = 20_000
    const device = await startLocalCodexDevice(request, token, testInfo, timeoutMs)
    const client = createAuthenticatedSocketClient({
      socketBaseUrl: () => API_BASE_URL,
      getToken: () => token,
      namespace: '/chat',
    })
    const entry = `/devices/chat?deviceId=${device.targetId}`
    const prompt = makeContextToken('device_codex_expiry')
    const questionId = 'lease_choice'
    const question = 'Should this device turn continue?'
    const nextPrompt = makeContextToken('device_codex_after_expiry')
    const nextReply = `Same Home resumed work ${nextPrompt}`
    const agentsRoot = join(device.workbenchHome, 'agents')
    const readHomeLocks = async () =>
      (await readdir(agentsRoot, { recursive: true })).filter(
        name => basename(name) === '.execution.lock'
      )
    const readTask = async (id: number) => {
      const response = await request.get(`${API_BASE_URL}/api/tasks/${id}`, {
        headers: authHeaders(),
        timeout: 5_000,
      })
      expect(response.status()).toBe(200)
      return (await response.json()) as {
        subtasks: Array<{
          id: number
          result?: {
            blocks?: Array<{ tool_name?: string; tool_use_id?: string; tool_output?: unknown }>
          }
        }>
      }
    }
    try {
      await configureToolScenario(request, prompt, [
        {
          toolCalls: [
            {
              toolName: 'request_user_input',
              arguments: {
                questions: [
                  {
                    id: questionId,
                    header: 'Device turn',
                    question,
                    options: [
                      { label: 'Continue', description: 'Resume the original turn.' },
                      { label: 'Stop', description: 'Leave the turn unanswered.' },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ])
      await configureStreamRule(request, nextPrompt, nextReply, 0)
      await openTaskPage(page, entry, deviceCodexTeam.id, 'task')
      await expect(page.getByTestId('device-chat-target-select')).toHaveValue(device.targetId)
      await sendMessage(page, prompt)
      const taskId = await waitForTaskId(page)
      createdTaskIds.add(taskId)
      const form = page.getByTestId('ask-user-form')
      await expect(form).toContainText(question, { timeout: 30_000 })
      const submit = form.getByTestId('ask-user-submit')
      await expect(submit).toBeVisible({ timeout: 5_000 })
      await waitForBackendTerminal(request, taskId, 8_000)
      const pending = await readTask(taskId)
      const assistant = pending.subtasks.at(-1)!
      const block = assistant.result?.blocks?.find(
        item => item.tool_name === 'interactive_form_question'
      )
      const toolUseId = block?.tool_use_id
      expect(toolUseId).toBeTruthy()
      const output = (
        typeof block?.tool_output === 'string' ? JSON.parse(block.tool_output) : block?.tool_output
      ) as { expires_at_unix_ms?: number } | undefined
      expect(output?.expires_at_unix_ms).toBeGreaterThan(Date.now())
      expect(output?.expires_at_unix_ms).toBeLessThanOrEqual(Date.now() + timeoutMs)
      const log = await readFile(device.logPath, 'utf8')
      const started = log
        .split('\n')
        .find(
          line =>
            line.includes('codex app-server started') &&
            line.includes(`subtask_id=${assistant.id} `)
        )
      const pid = Number(started?.match(/\bprocess_id=(\d+)/)?.[1])
      expect(pid, 'The suspended turn must have a real Codex app-server PID').toBeGreaterThan(0)
      expect(codexProcessExists(pid), 'Codex must be alive while the form is pending').toBe(true)
      const locks = await readHomeLocks()
      expect(locks, 'This isolated executor must have exactly one Agent Home').toHaveLength(1)
      const lock = join(agentsRoot, locks[0])
      const originalInode = (await stat(lock)).ino
      expect(canAcquireHomeLock(lock), 'The pending turn must hold its Home lock').toBe(false)

      await test.step('Expire the form and release the Codex process and Home lock', async () => {
        await expect(form).toContainText('This question has expired', {
          timeout: timeoutMs + 5_000,
        })
        await expect(submit).toHaveCount(0)
        await expect
          .poll(() => codexProcessExists(pid), {
            timeout: 5_000,
            message: 'The exact Codex app-server process must exit after expiration',
          })
          .toBe(false)
        expect((await stat(lock)).ino).toBe(originalInode)
        expect(canAcquireHomeLock(lock), 'The original Home lock must be available').toBe(true)
      })

      await test.step('Complete a new task on the same device and Agent Home', async () => {
        await openTaskPage(page, entry, deviceCodexTeam.id, 'task')
        await sendMessage(page, nextPrompt)
        const nextTaskId = await waitForTaskId(page)
        createdTaskIds.add(nextTaskId)
        expect(nextTaskId).not.toBe(taskId)
        await expect(page.getByTestId('messages-container')).toContainText(nextReply, {
          timeout: 30_000,
        })
        await waitForBackendTerminal(request, nextTaskId, 10_000)
        expect(await readHomeLocks()).toEqual(locks)
        expect((await stat(lock)).ino).toBe(originalInode)
      })

      await test.step('Reject an answer to the expired form without creating a turn', async () => {
        await client.ensureConnected()
        const ack = await client
          .getRawSocket()!
          .timeout(5_000)
          .emitWithAck('chat:send', {
            task_id: taskId,
            team_id: deviceCodexTeam.id,
            device_id: device.targetId,
            task_type: 'task',
            message: 'Continue',
            interactive_form_answer: {
              type: 'interactive_form_question',
              success: true,
              status: 'answered',
              tool_use_id: toolUseId,
              task_id: taskId,
              subtask_id: assistant.id,
              answers: { [questionId]: 'Continue' },
              message: 'Continue',
            },
          })
        expect(ack).toMatchObject({ error: 'interactive_form_not_pending' })
        expect((await readTask(taskId)).subtasks.map(item => item.id)).toEqual(
          pending.subtasks.map(item => item.id)
        )
      })
    } finally {
      client.dispose()
      await device.close()
    }
  })

  for (const target of ['managed', 'local'] as const) {
    test(`${target} ClaudeCode subscription uses each Bot's MCP and preload`, async ({
      request,
    }) => {
      const api = createApiClient(request, API_BASE_URL, token)
      const name = makeContextToken(target).toLowerCase().replaceAll('_', '-')
      const cleanup: string[] = []
      const skills: number[] = []
      const audit = coordinateAuditPath(name)
      const deviceId = target === 'local' ? TRADITIONAL_DEVICE_ID : undefined
      let subscriptionId: number | undefined
      let completedExecutionId: number | undefined
      let taskId: number | undefined
      try {
        const { teamId, leader, worker, follower } = await createClaudeCoordinateTeam(
          api,
          name,
          CLAUDE_SHELL_NAME,
          deviceId ? DEVICE_CLAUDE_MODEL_NAME : CLAUDE_MODEL_NAME,
          (deviceId ? LOCAL_CLAUDE_MODEL_SERVER_URL : CLAUDE_MODEL_SERVER_URL) + audit,
          cleanup,
          skills
        )
        const prompt = 'Delegate the verification for ' + name
        const assignment = 'Verify the calculation for ' + name
        const child = 'Verified by worker ' + name
        const followerAssignment = 'Review the verification plan for ' + name
        const followerReply = 'Reviewed by device-following Bot ' + name
        const final = 'Subscription verification complete ' + name
        const leaderTool = 'mcp__' + leader.serverId + '__' + leader.tool
        const workerTool = 'mcp__' + worker.serverId + '__' + worker.tool
        await configureToolScenario(request, worker.prompt, [
          { toolCalls: [{ toolName: workerTool, arguments: { code: '6 * 14' } }] },
          { responseContent: child },
        ])
        await configureToolScenario(request, follower.prompt, [{ responseContent: followerReply }])
        await configureToolScenario(request, prompt, [
          {
            toolCalls: [
              {
                toolName: 'Bash',
                arguments: { command: `cat "$CLAUDE_CONFIG_DIR/skills/${leader.name}/SKILL.md"` },
              },
            ],
          },
          {
            toolCalls: [
              {
                toolName: leaderTool,
                arguments: { owner: 'group', repo: 'release', issue_number: 84 },
              },
            ],
          },
          {
            toolCalls: [
              {
                toolName: 'Agent',
                arguments: {
                  description: 'Verify with the worker',
                  subagent_type: worker.agent,
                  prompt: assignment,
                  run_in_background: false,
                },
              },
            ],
          },
          {
            toolCalls: [
              {
                toolName: 'Agent',
                arguments: {
                  description: 'Review with the device-following Bot',
                  subagent_type: follower.agent,
                  prompt: followerAssignment,
                  run_in_background: false,
                },
              },
            ],
          },
          {
            toolCalls: [{ toolName: 'StructuredOutput', arguments: { final_report: final } }],
          },
          { responseContent: 'Structured report submitted.' },
        ])
        const created = await api.post<{ id: number }>('/api/subscriptions', {
          display_name: name,
          team_id: teamId,
          trigger_type: 'cron',
          trigger_config: { expression: '0 9 * * *', timezone: 'UTC' },
          prompt_template: prompt,
          execution_target: { type: target, device_id: deviceId },
          enabled: false,
        })
        expect(created.status, JSON.stringify(created.data)).toBe(201)
        subscriptionId = created.data!.id
        const started = await request.post(
          `${API_BASE_URL}/api/subscriptions/${subscriptionId}/trigger`,
          {
            headers: authHeaders(),
          }
        )
        expect(started.ok(), await started.text()).toBe(true)
        const { id: executionId } = (await started.json()) as { id: number }
        await expect
          .poll(
            async () => {
              const run = await request.get(
                `${API_BASE_URL}/api/subscriptions/executions/${executionId}`,
                {
                  headers: authHeaders(),
                }
              )
              expect(run.ok(), await run.text()).toBe(true)
              taskId = (await run.json()).task_id
              return taskId ?? 0
            },
            {
              timeout: 20_000,
              message: 'The subscription trigger creates a task for the chosen target',
            }
          )
          .toBeGreaterThan(0)
        await waitForBackendTerminal(request, taskId!, 45_000)
        await expect
          .poll(
            async () => {
              const run = await api.get<{ status: string }>(
                `/api/subscriptions/executions/${executionId}`
              )
              expect(run.status).toBe(200)
              return run.data?.status
            },
            { timeout: 10_000, message: 'The scheduler records the completed subscription run' }
          )
          .toBe('COMPLETED')
        completedExecutionId = executionId
        const detail = await api.get<{
          subtasks: Array<{ role: string; result?: { value?: string } }>
        }>('/api/tasks/' + taskId)
        expect(detail.data).toMatchObject({
          status: 'COMPLETED',
          subtasks: expect.arrayContaining([
            expect.objectContaining({
              role: 'ASSISTANT',
              executor_name: deviceId
                ? 'device-' + deviceId
                : expect.stringMatching(/^wegent-task-/),
              status: 'COMPLETED',
              result: expect.objectContaining({
                final_report: final,
                value: expect.stringContaining(final),
              }),
            }),
          ]),
        })
        const reply = detail.data?.subtasks.find(subtask => subtask.role === 'ASSISTANT')?.result
          ?.value
        expect(reply).not.toMatch(/capability_mode|different Bot capability modes/)
        const bodies = (await loadCapturedModelRequests(request)).map(c => c.body)
        const parent = bodies.filter(body => JSON.stringify(body).includes(prompt))
        const member = bodies.filter(body => {
          const text = JSON.stringify(body)
          return text.includes(assignment) && text.includes(worker.prompt) && !text.includes(prompt)
        })
        const followerRequests = bodies.filter(body => {
          const text = JSON.stringify(body)
          return (
            text.includes(followerAssignment) &&
            text.includes(follower.prompt) &&
            !text.includes(prompt)
          )
        })
        expect(JSON.stringify(parent)).toContain(child)
        expect(JSON.stringify(parent)).toContain(followerReply)
        expect(followerRequests.length).toBeGreaterThan(0)
        expect(
          followerRequests
            .flatMap(modelToolDefinitions)
            .some(tool => [leader.serverId, worker.serverId].some(id => tool.name.includes(id)))
        ).toBe(false)
        expect(JSON.stringify(parent)).toContain(leader.marker)
        expect(JSON.stringify(member)).toContain(worker.marker)
        expect(JSON.stringify(member)).not.toContain(leader.marker)
        expect(
          parent.flatMap(modelToolDefinitions).some(tool => tool.name.includes(worker.serverId))
        ).toBe(false)
        expect(
          member.flatMap(modelToolDefinitions).some(tool => tool.name.includes(leader.serverId))
        ).toBe(false)
        const leaderReceipt = botMcpReceipt(parent, leader.result)
        const workerReceipt = botMcpReceipt(member, worker.result)
        const calls = await request.get(MOCK_MODEL_SERVER_URL + audit)
        expect(await calls.json()).toEqual([
          { tool: leader.tool, receipt: 'MCP_RECEIPT:' + leaderReceipt },
          { tool: worker.tool, receipt: 'MCP_RECEIPT:' + workerReceipt },
        ])
      } finally {
        if (completedExecutionId) {
          // Subscription tasks are outside the normal conversation deletion API.
          const removed = await api.delete('/api/subscriptions/executions/' + completedExecutionId)
          expect.soft(removed.status).toBe(204)
        }
        if (subscriptionId) {
          const removed = await api.delete('/api/subscriptions/' + subscriptionId)
          expect.soft([204, 404]).toContain(removed.status)
        }
        await deleteBotCapabilityFixtures(api, cleanup, skills)
        expect((await request.delete(MOCK_MODEL_SERVER_URL + audit)).ok()).toBe(true)
      }
    })
  }

  test('traditional executor Responses stream completes and inherits its device', async ({
    request,
  }) => {
    await expect
      .poll(
        async () => {
          const response = await request.get(`${API_BASE_URL}/api/devices`, {
            headers: authHeaders(),
            timeout: 5_000,
          })
          expect(response.status()).toBe(200)
          const { items } = (await response.json()) as {
            items: Array<{ device_id: string; device_type: string; status: string }>
          }
          const device = items.find(item => item.device_id === TRADITIONAL_DEVICE_ID)
          return device && `${device.status}:${device.device_type}`
        },
        { timeout: 30_000, message: 'The existing traditional executor must be online' }
      )
      .toBe('online:local')

    const contextToken = makeContextToken('responses_device')
    const firstPrompt = `Return the first traditional device reply for ${contextToken}`
    const followUpPrompt = `Return the follow-up traditional device reply for ${contextToken}`
    const firstReply = `设备首轮 ${contextToken}`
    const followUpReply = `设备续聊 ${contextToken}`
    await configureStreamRule(request, firstPrompt, firstReply, 0)
    await configureStreamRule(request, followUpPrompt, followUpReply, 0)

    const first = await test.step(
      'Complete the first traditional executor SSE reply',
      () =>
        createTraditionalDeviceStream(request, {
          input: firstPrompt,
          execution: { type: 'wegent', device_id: TRADITIONAL_DEVICE_ID },
        }),
      { timeout: 35_000 }
    )
    expect(deviceResponseText(first)).toBe(firstReply)
    const firstRetrieved = await readDeviceResponse(request, first.id)
    expect(firstRetrieved.status).toBe('completed')
    expect(deviceResponseText(firstRetrieved)).toBe(deviceResponseText(first))

    // No execution selection is sent: the persisted Task supplies its device.
    const followUp = await test.step(
      'Complete the inherited-device follow-up SSE reply',
      () =>
        createTraditionalDeviceStream(request, {
          input: followUpPrompt,
          previous_response_id: first.id,
        }),
      { timeout: 35_000 }
    )
    expect(followUp.id).toBe(first.id)
    expect(deviceResponseText(followUp)).toBe(followUpReply)
    const retrieved = await readDeviceResponse(request, first.id)
    expect(retrieved.status).toBe('completed')
    expect(deviceResponseText(retrieved)).toBe(firstReply + followUpReply)

    const detail = await request.get(`${API_BASE_URL}/api/tasks/${first.id.slice(5)}`, {
      headers: authHeaders(),
      timeout: 10_000,
    })
    expect(detail.status()).toBe(200)
    const task = (await detail.json()) as {
      device_id: string
      subtasks: Array<{
        role: string
        status: string
        executor_name: string
        result?: { value?: string }
      }>
    }
    expect(task.device_id).toBe(TRADITIONAL_DEVICE_ID)
    expect(task.subtasks.filter(subtask => subtask.role === 'ASSISTANT')).toEqual([
      expect.objectContaining({
        status: 'COMPLETED',
        executor_name: `device-${TRADITIONAL_DEVICE_ID}`,
        result: expect.objectContaining({ value: firstReply }),
      }),
      expect.objectContaining({
        status: 'COMPLETED',
        executor_name: `device-${TRADITIONAL_DEVICE_ID}`,
        result: expect.objectContaining({ value: deviceResponseText(followUp) }),
      }),
    ])
    const resumed = (await loadCapturedModelRequests(request)).find(
      capture =>
        isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(followUpPrompt)
    )
    expect(
      resumed,
      'The completed inherited-device turn must have a real model request'
    ).toBeDefined()
    if (!resumed) throw new Error('The inherited-device model request was not captured')
    expect(extractText(resumed.body)).toContain(firstPrompt)

    const outsider = createApiClient(request)
    const login = await outsider.login(REGULAR_USER.username, REGULAR_USER.password, 1)
    expect(login.status).toBe(200)
    const outsiderToken = login.data?.access_token
    expect(outsiderToken).toBeTruthy()
    if (!outsiderToken) throw new Error('Regular user login did not return an access token')
    const me = await request.get(`${API_BASE_URL}/api/users/me`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
      timeout: 10_000,
    })
    expect(me.status()).toBe(200)
    const outsiderId = ((await me.json()) as { id: number }).id
    const memberPath = `${API_BASE_URL}/api/share/Team/${deviceTeam.id}/members`
    const member = await request.post(memberPath, {
      headers: authHeaders(),
      data: { user_id: outsiderId, role: 'Reporter' },
      timeout: 10_000,
    })
    expect(member.status()).toBe(200)
    const memberId = ((await member.json()) as { id: number }).id
    try {
      const rejectionPrompt = `Reject a forbidden device without dispatch ${contextToken}`
      for (const selection of [
        { token, deviceId: `${TEST_PREFIX}-missing-device` },
        { token: outsiderToken, deviceId: TRADITIONAL_DEVICE_ID },
      ]) {
        const rejected = await request.post(`${API_BASE_URL}/api/v1/responses`, {
          headers: { Authorization: `Bearer ${selection.token}` },
          timeout: 10_000,
          data: {
            model: `default#${deviceTeam.name}`,
            input: rejectionPrompt,
            stream: true,
            background: false,
            execution: { type: 'wegent', device_id: selection.deviceId },
          },
        })
        expect(rejected.status(), await rejected.text()).toBe(404)
        expect(await rejected.json()).toMatchObject({
          detail: 'Device not found or not accessible',
        })
      }
      const captures = await loadCapturedModelRequests(request)
      expect(captures.some(capture => extractText(capture.body).includes(rejectionPrompt))).toBe(
        false
      )
    } finally {
      const removed = await request.delete(`${memberPath}/${memberId}`, {
        headers: authHeaders(),
        timeout: 10_000,
      })
      expect(removed.status()).toBe(200)
    }
  })

  test('Responses rejects a missing or invalid code workspace before creating a task', async ({
    request,
  }) => {
    const user = await getCurrentUser(request)
    const latestResource = () =>
      runIsolatedDatabasePython(
        '-c',
        { user_id: user.id },
        15_000,
        `import json, os
from app.db.session import SessionLocal
from app.models.task import TaskResource
payload = json.loads(os.environ["WEGENT_ISOLATED_DATABASE_REQUEST"])
with SessionLocal() as db:
    latest = (db.query(TaskResource.id)
              .filter(TaskResource.user_id == payload["user_id"],
                      TaskResource.kind.in_(["Task", "Workspace"]))
              .order_by(TaskResource.id.desc()).first())
    print(latest[0] if latest else 0)`
      )
    const before = await latestResource()
    for (const [tool, status] of [
      [{ type: 'wegent_code_bot' }, 400],
      [
        {
          type: 'wegent_code_bot',
          workspace: { git_url: 'https://example.test/repo.git', branch: ' ' },
        },
        422,
      ],
    ] as const) {
      const rejected = await request.post(`${API_BASE_URL}/api/v1/responses`, {
        headers: authHeaders(),
        data: {
          model: `default#${deviceTeam.name}`,
          input: 'Reject invalid workspace',
          tools: [tool],
        },
        timeout: 10_000,
      })
      expect(rejected.status(), await rejected.text()).toBe(status)
    }
    expect(await latestResource()).toBe(before)
  })

  for (const stream of [true, false]) {
    test(`Responses code bot checks out develop and reuses it on follow-up (stream=${stream})`, async ({
      request,
    }) => {
      const git = await createGitHttpFixture({ withDevelop: true })
      const marker = makeContextToken('responses_checkout')
      const stateFile = '.wegent-e2e-checkout'
      const turn = async (previous?: string) => {
        const input = `Verify ${previous ? 'the resumed' : 'initial'} checkout for ${marker}`
        const reply = `Verified ${input}`
        const outputs = await configureCodingGitTurn(
          request,
          'ClaudeCode',
          input,
          [
            `test "$(git remote get-url origin)" = '${git.url}'`,
            'test "$(git branch --show-current)" = develop',
            'grep -Fx "# Device Git E2E on develop" README.md',
            previous
              ? `test "$(cat '${stateFile}')" = '${marker}:'"$(pwd -P)"`
              : `echo '${marker}:'"$(pwd -P)" > '${stateFile}'`,
          ],
          reply
        )
        const data = previous
          ? { input, previous_response_id: previous }
          : {
              input,
              execution: { type: 'wegent', device_id: TRADITIONAL_DEVICE_ID },
              tools: [
                { type: 'wegent_code_bot', workspace: { git_url: git.url, branch: 'develop' } },
              ],
            }
        const response = stream
          ? await createTraditionalDeviceStream(request, data)
          : await queueCodeResponse(request, data)
        if (previous) expect(response.id).toBe(previous)
        if (stream) expect(deviceResponseText(response)).toBe(reply)
        await assertCodingCommandOutputs(request, 'ClaudeCode', outputs)
        await waitForBackendTerminal(request, Number(response.id.slice(5)), 30_000)
        const persisted = await readDeviceResponse(request, response.id)
        expect(persisted.status).toBe('completed')
        expect(deviceResponseText(persisted)).toContain(reply)
        return response.id
      }
      try {
        const id = await test.step('Check initial clone and answer', () => turn(), {
          timeout: 60_000,
        })
        const taskId = id.slice(5)
        // Standalone tasks use a managed checkout. Explicit paths use the plain event.
        const log = await readFile(
          join(__dirname, '../../../../executor/compaction-executor.log'),
          'utf8'
        )
        expect(
          log.includes(`git clone finished task_id=${taskId} `),
          'Executor cloned the task repository'
        ).toBe(true)
        expect(
          ['git workspace prepared', 'git managed workspace prepared'].some(event =>
            log.includes(`${event} task_id=${taskId} `)
          ),
          'Executor prepared the task workspace'
        ).toBe(true)
        await test.step(
          'Reuse the checkout without sending tools or execution again',
          () => turn(id),
          { timeout: 60_000 }
        )
        const detail = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
          headers: authHeaders(),
          timeout: 10_000,
        })
        expect(detail.status()).toBe(200)
        expect(await detail.json()).toMatchObject({
          git_url: git.url,
          branch_name: 'develop',
          device_id: TRADITIONAL_DEVICE_ID,
        })
      } finally {
        await git.close()
      }
    })
  }

  async function queueCodeResponse(
    request: APIRequestContext,
    data: Record<string, unknown>
  ): Promise<DeviceResponseObject> {
    const response = await request.post(`${API_BASE_URL}/api/v1/responses`, {
      headers: authHeaders(),
      data: { model: `default#${deviceTeam.name}`, stream: false, background: false, ...data },
      timeout: 15_000,
    })
    expect(response.status(), await response.text()).toBe(200)
    const queued = (await response.json()) as DeviceResponseObject
    expect(queued.id).toMatch(/^resp_\d+$/)
    createdTaskIds.add(Number(queued.id.slice(5)))
    expect(queued.status).toBe('queued')
    return queued
  }

  test('device Git project runs without server AES keys on the executor', async ({ request }) => {
    const gitFixture = await createGitHttpFixture()
    const gitAccountId = `${TEST_PREFIX}-device-git-account`
    const projectName = `${TEST_PREFIX}-device-git-project`
    const contextToken = makeContextToken('device_git')
    const prompt = `Remember this device Git context token: ${contextToken}`
    const changedPath = 'backend-rs/large-device-diff.txt'
    const reply = `Mock model remembered ${contextToken}`

    try {
      await waitForWeworkDeviceOnline(request)
      const commandMarkers = await configureCodingGitTurn(
        request,
        'ClaudeCode',
        prompt,
        [
          'git config diff.noprefix true',
          'git config diff.external echo',
          'git config color.diff always',
          "mkdir -p 'backend-rs'",
          // Each line is almost entirely JSON-escaped bytes. A single 512 KiB
          // inline patch exceeds the device packet limit after JSON encoding.
          `awk 'BEGIN { for (i = 0; i < 9000; i++) { for (j = 0; j < 100; j++) printf "%c%c", 34, 92; printf "%c", 10 } }' > '${changedPath}'`,
          `git add -- '${changedPath}'`,
          "git -c user.name='Wegent E2E' -c user.email='wegent-e2e@example.test' commit -m 'test: large device callback diff'",
        ],
        reply
      )

      const gitAccountResponse = await request.put(`${API_BASE_URL}/api/users/me`, {
        headers: authHeaders(),
        data: {
          git_info: [
            {
              id: gitAccountId,
              git_domain: gitFixture.domain,
              git_token: 'device-git-e2e-token',
              type: 'gitea',
            },
          ],
        },
      })
      expect(gitAccountResponse.status()).toBe(200)
      createdGitAccountIds.add(gitAccountId)

      const projectResponse = await request.post(`${API_BASE_URL}/api/projects`, {
        headers: authHeaders(),
        data: {
          name: projectName,
          description: 'E2E project for device-local Git credential transport',
          client_origin: 'frontend',
          config: {
            mode: 'workspace',
            execution: {
              targetType: 'local',
              deviceId: DEVICE_ID,
            },
            workspace: {
              source: 'git',
              checkoutPath: projectName,
            },
            git: {
              url: gitFixture.url,
              repo: 'repository',
              domain: gitFixture.domain,
              branch: 'main',
            },
          },
        },
      })
      expect(projectResponse.status()).toBe(201)
      const project = (await projectResponse.json()) as { id?: number }
      expect(project.id).toBeTruthy()
      createdProjectIds.add(project.id!)

      const taskResponse = await request.post(`${API_BASE_URL}/api/device-chat/tasks`, {
        headers: authHeaders(),
        data: {
          teamId: deviceTeam.id,
          message: prompt,
          deviceId: DEVICE_ID,
          projectId: project.id,
          taskType: 'task',
          clientOrigin: 'frontend',
        },
      })
      expect(taskResponse.status()).toBe(200)
      const task = (await taskResponse.json()) as {
        taskId?: number
        assistantSubtaskId?: number
        deviceId?: string
      }
      expect(task.taskId).toBeTruthy()
      expect(task.assistantSubtaskId).toBeTruthy()
      expect(task.deviceId).toBeTruthy()
      createdTaskIds.add(task.taskId!)

      await waitForBackendTerminal(request, task.taskId!)
      await assertCodingCommandOutputs(request, 'ClaudeCode', commandMarkers)
      const modelRequest = await waitForCapturedModelRequest(
        request,
        capture =>
          isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(prompt),
        `device Git model request containing ${contextToken}`
      )
      expect(extractText(modelRequest.body)).toContain(contextToken)

      type Snapshot = {
        status: string
        files: Array<{ path: string; additions: number }>
        diff: string
        diff_truncated: boolean
        artifact_id?: string | null
      }
      const detailResponse = await request.get(`${API_BASE_URL}/api/tasks/${task.taskId}`, {
        headers: authHeaders(),
      })
      expect(detailResponse.status()).toBe(200)
      const detail = (await detailResponse.json()) as {
        status: string
        device_id: string
        subtasks: Array<{
          id: number
          status: string
          executor_name: string
          result: { value: string; file_changes: Snapshot; task_file_changes: Snapshot }
        }>
      }
      expect(detail.status).toBe('COMPLETED')
      expect(detail.device_id).toBe(task.deviceId)
      const completed = detail.subtasks.find(item => item.id === task.assistantSubtaskId)
      expect(completed).toBeDefined()
      expect(completed!.status).toBe('COMPLETED')
      expect(completed!.executor_name).toBe(`device-${task.deviceId}`)
      expect(completed!.result.value).toBe(reply)
      for (const snapshot of [
        completed!.result.file_changes,
        completed!.result.task_file_changes,
      ]) {
        expect(snapshot.status).toBe('active')
        expect(snapshot.files).toEqual([
          expect.objectContaining({ path: changedPath, additions: 9000 }),
        ])
        expect(snapshot.diff_truncated).toBe(true)
      }
      expect(completed!.result.file_changes.artifact_id).toMatch(/^turn-file-changes\//)
      const taskDiff = completed!.result.task_file_changes.diff
      expect(taskDiff).toContain(`diff --git a/${changedPath} b/${changedPath}`)
      expect(taskDiff).toContain(`+${'"\\'.repeat(100)}`)
      expect(taskDiff).not.toContain('\u001b[')
      // The capture cap alone is 512 KiB. A smaller persisted patch proves that
      // the completed device packet also applied its JSON-encoded byte budget.
      expect(Buffer.byteLength(taskDiff, 'utf8')).toBeLessThan(512 * 1024)
      expect(Buffer.byteLength(JSON.stringify({ diff: taskDiff }), 'utf8')).toBeLessThan(1_000_000)

      await assertOversizedDeviceCompletionFailure(request, task.taskId!, [
        `printf '%s\\n' 'oversized-diff-${contextToken}' >> '${changedPath}'`,
        `git add -- '${changedPath}'`,
        "git -c user.name='Wegent E2E' -c user.email='wegent-e2e@example.test' commit -m 'test: oversized completion with file changes'",
      ])
    } finally {
      await gitFixture.close()
    }
  })

  test('preserves a draft until the explicitly requested agent is ready', async ({
    page,
    request,
  }) => {
    const prompt = `AGENT_READINESS_${makeContextToken('agent_readiness')}`
    const reply = `AGENT_READINESS_OK_${makeContextToken('agent_readiness_reply')}`
    await configureStreamRule(request, prompt, reply)

    const isRequestedTeam = (url: URL) => url.pathname === `/api/teams/${claudeChatTeam.id}`
    let release!: () => void
    let requested = false
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const holdTeam = async (route: Route) => {
      requested = true
      await gate
      // Delay transport only; the real Backend resolves the requested agent.
      await route.continue()
    }
    await page.route(isRequestedTeam, holdTeam)

    try {
      await openTaskPage(page, '/chat', claudeChatTeam.id, 'chat')
      await expect.poll(() => requested, { timeout: 10_000 }).toBe(true)
      const input = page.getByTestId('message-input')
      await input.fill(prompt)
      await expect(page.getByTestId('send-button')).toBeDisabled()
      await input.press('Enter')
      await expect(input).toContainText(prompt)
      expect(new URL(page.url()).searchParams.get('taskId')).toBeNull()

      const response = page.waitForResponse(response => isRequestedTeam(new URL(response.url())))
      release()
      expect((await response).status()).toBe(200)
      await sendMessage(page, prompt)
      const taskId = await waitForTaskId(page)
      createdTaskIds.add(taskId)
      await expect(page.getByTestId('messages-container')).toContainText(reply, {
        timeout: RESPONSE_TIMEOUT_MS,
      })
      await waitForBackendTerminal(request, taskId)
      const taskResponse = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
        headers: authHeaders(),
      })
      expect(taskResponse.status()).toBe(200)
      const task = (await taskResponse.json()) as { team: { id: number } }
      expect(task.team.id).toBe(claudeChatTeam.id)
    } finally {
      release()
      await page.unroute(isRequestedTeam, holdTeam)
    }
  })

  test('manual pipeline next step sends handoff user message and next bot prompt to the second model', async ({
    page,
    request,
  }) => {
    const firstPrompt = `MANUAL_PIPELINE_USER_MESSAGE_${makeContextToken('manual_pipeline')}`
    const stageOneOutput = `MANUAL_PIPELINE_STAGE_ONE_OUTPUT_${makeContextToken('manual_stage')}`
    const expectedHandoff = `Previous stage output:\n${stageOneOutput}`

    await configureStreamRule(request, firstPrompt, stageOneOutput)
    await openTaskPage(page, '/chat', manualPipelineTeam.id, 'chat')

    await sendMessage(page, firstPrompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await expect(page.getByTestId('messages-container')).toContainText(stageOneOutput, {
      timeout: RESPONSE_TIMEOUT_MS,
    })

    const nextStepButton = page.getByTestId('pipeline-next-step-button')
    await expect(nextStepButton).toBeVisible({ timeout: RESPONSE_TIMEOUT_MS })
    await expect(nextStepButton).toBeEnabled({ timeout: RESPONSE_TIMEOUT_MS })
    await nextStepButton.click()

    await expect(page.getByTestId('pipeline-next-step-message')).toBeVisible({
      timeout: 10_000,
    })
    await expect(page.getByTestId('pipeline-next-step-confirm-button')).toBeDisabled()
    await page.locator('[data-testid^="pipeline-next-step-text-checkbox-ai_response:"]').click()
    await expect(page.getByTestId('pipeline-next-step-confirm-button')).toBeEnabled()
    await page.getByTestId('pipeline-next-step-confirm-button').click()

    const secondStageRequest = await waitForCapturedModelRequest(
      request,
      capture =>
        isAnthropicMessagesRequest(capture) &&
        requestContainsAll(capture, [
          expectedHandoff,
          manualPipelineTeam.stageTwoMemberPrompt,
          manualPipelineTeam.stageTwoSystemPrompt,
        ]),
      'manual pipeline second-stage model request with handoff and bot prompt'
    )
    const secondStageText = extractText(secondStageRequest.body)
    expect(secondStageText).toContain(expectedHandoff)
    expect(secondStageText).not.toContain('Previous pipeline context')
    expect(secondStageText).toContain(manualPipelineTeam.stageTwoMemberPrompt)
    expect(secondStageText).toContain(manualPipelineTeam.stageTwoSystemPrompt)
    await waitForBackendTerminal(request, taskId)
  })

  test('automatic pipeline next step sends configured user message and next bot prompt to the second model', async ({
    page,
    request,
  }) => {
    const firstPrompt = `AUTO_PIPELINE_USER_MESSAGE_${makeContextToken('auto_pipeline')}`
    const stageOneOutput = `AUTO_PIPELINE_STAGE_ONE_OUTPUT_${makeContextToken('auto_stage')}`
    const expectedHandoff = [
      'Original user request:',
      firstPrompt,
      '',
      'Previous stage output:',
      stageOneOutput,
    ].join('\n')

    await configureStreamRule(request, firstPrompt, stageOneOutput)
    await openTaskPage(page, '/chat', automaticPipelineTeam.id, 'chat')

    await sendMessage(page, firstPrompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)

    const secondStageRequest = await waitForCapturedModelRequest(
      request,
      capture =>
        isAnthropicMessagesRequest(capture) &&
        requestContainsAll(capture, [
          expectedHandoff,
          automaticPipelineTeam.stageTwoMemberPrompt,
          automaticPipelineTeam.stageTwoSystemPrompt,
        ]),
      'automatic pipeline second-stage model request with configured handoff and bot prompt'
    )
    const secondStageText = extractText(secondStageRequest.body)
    expect(secondStageText).toContain(expectedHandoff)
    expect(secondStageText).toContain(automaticPipelineTeam.stageTwoMemberPrompt)
    expect(secondStageText).toContain(automaticPipelineTeam.stageTwoSystemPrompt)
    await waitForBackendTerminal(request, taskId)
  })

  test('Socket.IO binds a Git checkout on the first turn and reuses it on follow-up', async ({
    request,
  }) => {
    const git = await createGitHttpFixture()
    const client = createAuthenticatedSocketClient({
      socketBaseUrl: () => API_BASE_URL,
      getToken: () => token,
      namespace: '/chat',
    })
    const stateFile = '.wegent-e2e-workspace-path'
    const checkCheckout = [
      `test "$(git remote get-url origin)" = '${git.url}'`,
      'test "$(git branch --show-current)" = main',
      'test "$(git rev-parse --show-toplevel)" = "$(pwd -P)"',
    ]
    type SendAck = { task_id: number; subtask_id: number; error?: string }
    const configureCheckoutTurn = (
      prompt: string,
      reply: string,
      marker: string,
      checks: string[]
    ) =>
      configureToolScenario(request, prompt, [
        {
          toolCalls: [
            {
              toolName: 'Bash',
              arguments: {
                command: [
                  'set -eu',
                  ...checkCheckout,
                  ...checks,
                  `printf '%s\\n' '${marker}'`,
                ].join('\n'),
              },
            },
          ],
        },
        { responseContent: reply },
      ])

    try {
      await client.ensureConnected()
      const socket = client.getRawSocket()!
      const firstPrompt = `Verify the initial Git checkout for ${TEST_PREFIX}`
      const firstReply = `Initial checkout verified for ${TEST_PREFIX}`
      const firstMarker = makeContextToken('first_checkout')
      await configureCheckoutTurn(firstPrompt, firstReply, firstMarker, [
        'grep -Fx "# Device Git E2E" README.md',
        `pwd -P > '${stateFile}'`,
      ])
      const first = (await socket.timeout(10_000).emitWithAck('chat:send', {
        team_id: codeTeam.id,
        task_type: 'code',
        message: firstPrompt,
        git_url: git.url,
        git_repo: 'repository',
        git_domain: git.domain,
        branch_name: 'main',
      })) as SendAck
      expect(first.error).toBeUndefined()
      expect(first.task_id).toBeGreaterThan(0)
      createdTaskIds.add(first.task_id)
      expect(first.subtask_id).toBeGreaterThan(0)
      await waitForBackendTerminal(request, first.task_id)
      await assertCodingCommandOutputs(request, 'ClaudeCode', [firstMarker])

      const followUpPrompt = `Verify that the follow-up reuses the same Git checkout for ${TEST_PREFIX}`
      const followUpReply = `Checkout reused for ${TEST_PREFIX}`
      const followUpMarker = makeContextToken('reused_checkout')
      await configureCheckoutTurn(followUpPrompt, followUpReply, followUpMarker, [
        `test "$(cat '${stateFile}')" = "$(pwd -P)"`,
      ])
      // The continuation omits Git metadata. Backend must
      // resolve the persisted repository and Executor must reuse the checkout.
      const followUp = (await socket.timeout(10_000).emitWithAck('chat:send', {
        task_id: first.task_id,
        team_id: codeTeam.id,
        task_type: 'code',
        message: followUpPrompt,
      })) as SendAck
      expect(followUp.error).toBeUndefined()
      expect(followUp.task_id).toBe(first.task_id)
      expect(followUp.subtask_id).toBeGreaterThan(first.subtask_id)
      await assertCodingCommandOutputs(request, 'ClaudeCode', [followUpMarker])
      await waitForBackendTerminal(request, first.task_id)

      const response = await request.get(`${API_BASE_URL}/api/tasks/${first.task_id}`, {
        headers: authHeaders(),
      })
      expect(response.status(), await response.text()).toBe(200)
      const task = (await response.json()) as {
        git_url: string
        branch_name: string
        subtasks: Array<{ role: string; status: string; result?: { value?: string } }>
      }
      expect(task.git_url).toBe(git.url)
      expect(task.branch_name).toBe('main')
      expect(task.subtasks.filter(subtask => subtask.role === 'ASSISTANT')).toEqual([
        expect.objectContaining({
          status: 'COMPLETED',
          result: expect.objectContaining({ value: firstReply }),
        }),
        expect.objectContaining({
          status: 'COMPLETED',
          result: expect.objectContaining({ value: followUpReply }),
        }),
      ])
    } finally {
      client.dispose()
      await git.close()
    }
  })

  test('Socket.IO rejects a whitespace-only Git URL before dispatch', async ({ request }) => {
    const client = createAuthenticatedSocketClient({
      socketBaseUrl: () => API_BASE_URL,
      getToken: () => token,
      namespace: '/chat',
    })
    const prompt = `Verify rejection of a blank Git URL for ${TEST_PREFIX}`

    try {
      await client.ensureConnected()
      const ack = (await client.getRawSocket()!.timeout(10_000).emitWithAck('chat:send', {
        team_id: codeTeam.id,
        task_type: 'code',
        message: prompt,
        git_url: ' ',
      })) as { task_id: number; error?: string }
      expect(ack.error).toBeUndefined()
      expect(ack.task_id).toBeGreaterThan(0)
      createdTaskIds.add(ack.task_id)

      await expect
        .poll(
          async () => {
            const response = await request.get(`${API_BASE_URL}/api/tasks/${ack.task_id}`, {
              headers: authHeaders(),
            })
            expect(response.status(), await response.text()).toBe(200)
            const task = (await response.json()) as {
              subtasks: Array<{ role: string; status: string; error_message?: string }>
            }
            const assistant = task.subtasks.find(subtask => subtask.role === 'ASSISTANT')
            return assistant && ['FAILED', 'COMPLETED', 'CANCELLED'].includes(assistant.status)
              ? assistant
              : undefined
          },
          { timeout: RESPONSE_TIMEOUT_MS }
        )
        .toMatchObject({
          status: 'FAILED',
          error_message: 'Git workspace is missing a repository URL',
        })
      const captures = await loadCapturedModelRequests(request)
      expect(captures.some(capture => extractText(capture.body).includes(prompt))).toBe(false)
    } finally {
      client.dispose()
    }
  })

  async function createTestResources(request: APIRequestContext): Promise<void> {
    const chatModelResponse = await request.post(
      `${API_BASE_URL}/api/v1/namespaces/default/models`,
      {
        headers: authHeaders(),
        data: {
          apiVersion: 'agent.wecode.io/v1',
          kind: 'Model',
          metadata: {
            name: CHAT_MODEL_NAME,
            namespace: 'default',
          },
          spec: {
            modelConfig: {
              env: {
                model: 'openai',
                model_id: 'mock-model',
                api_key: 'mock-api-key',
                base_url: `${MOCK_MODEL_SERVER_URL}/v1`,
              },
            },
          },
        },
      }
    )
    expect([200, 201]).toContain(chatModelResponse.status())

    const claudeModelResponse = await request.post(
      `${API_BASE_URL}/api/v1/namespaces/default/models`,
      {
        headers: authHeaders(),
        data: {
          apiVersion: 'agent.wecode.io/v1',
          kind: 'Model',
          metadata: {
            name: CLAUDE_MODEL_NAME,
            namespace: 'default',
          },
          spec: {
            modelConfig: {
              env: {
                model: 'claude',
                model_id: 'claude-3-5-sonnet-20241022',
                small_model: 'claude-3-5-haiku-20241022',
                api_key: 'mock-api-key',
                ANTHROPIC_API_KEY: 'mock-api-key',
                base_url: `${CLAUDE_MODEL_SERVER_URL}/v1`,
              },
            },
          },
        },
      }
    )
    expect([200, 201]).toContain(claudeModelResponse.status())

    const codexModelResponse = await request.post(
      `${API_BASE_URL}/api/v1/namespaces/default/models`,
      {
        headers: authHeaders(),
        data: {
          apiVersion: 'agent.wecode.io/v1',
          kind: 'Model',
          metadata: {
            name: CODEX_MODEL_NAME,
            namespace: 'default',
          },
          spec: {
            protocol: 'openai-responses',
            apiFormat: 'responses',
            modelConfig: {
              env: {
                model: 'openai',
                model_id: 'gpt-5.1-codex',
                api_key: 'mock-api-key',
                OPENAI_API_KEY: 'mock-api-key',
                base_url: `${CODEX_MODEL_SERVER_URL}/v1`,
              },
            },
          },
        },
      }
    )
    expect([200, 201]).toContain(codexModelResponse.status())

    const deviceClaudeModelResponse = await request.post(
      `${API_BASE_URL}/api/v1/namespaces/default/models`,
      {
        headers: authHeaders(),
        data: {
          apiVersion: 'agent.wecode.io/v1',
          kind: 'Model',
          metadata: {
            name: DEVICE_CLAUDE_MODEL_NAME,
            namespace: 'default',
          },
          spec: {
            modelConfig: {
              env: {
                model: 'claude',
                model_id: 'claude-3-5-sonnet-20241022',
                small_model: 'claude-3-5-haiku-20241022',
                api_key: 'mock-api-key',
                ANTHROPIC_API_KEY: 'mock-api-key',
                base_url: `${LOCAL_CLAUDE_MODEL_SERVER_URL}/v1`,
              },
            },
          },
        },
      }
    )
    expect([200, 201]).toContain(deviceClaudeModelResponse.status())

    await createCodingShells(request)

    const interactiveSkillRef = await resolveSkillRef(request, 'interactive')
    chatShellTeam = await createTeam(request, {
      teamName: `${TEST_PREFIX}-chat-shell-team`,
      botName: `${TEST_PREFIX}-chat-shell-bot`,
      shellName: 'Chat',
      bindMode: ['chat'],
      modelName: CHAT_MODEL_NAME,
    })
    inheritedClaudeTeam = await createTeam(request, {
      teamName: `${TEST_PREFIX}-inherited-claude-team`,
      botName: `${TEST_PREFIX}-inherited-claude-bot`,
      shellName: CLAUDE_SHELL_NAME,
      bindMode: ['chat'],
      modelName: CLAUDE_MODEL_NAME,
      systemPrompt: 'CUSTOM_INHERITED_CLAUDE_IDENTITY',
      inheritBaseCapabilities: true,
    })
    claudeChatTeam = await createTeam(request, {
      teamName: `${TEST_PREFIX}-claude-chat-team`,
      botName: `${TEST_PREFIX}-claude-chat-bot`,
      shellName: CLAUDE_SHELL_NAME,
      bindMode: ['chat'],
      modelName: CLAUDE_MODEL_NAME,
      skills: ['interactive'],
      skillRefs: { interactive: interactiveSkillRef },
      preloadSkills: ['interactive'],
      preloadSkillRefs: { interactive: interactiveSkillRef },
    })
    codeTeam = await createTeam(request, {
      teamName: `${TEST_PREFIX}-code-team`,
      botName: `${TEST_PREFIX}-code-bot`,
      shellName: CLAUDE_SHELL_NAME,
      bindMode: ['code'],
      modelName: CLAUDE_MODEL_NAME,
    })
    codexCodeTeam = await createTeam(request, {
      teamName: `${TEST_PREFIX}-codex-code-team`,
      botName: `${TEST_PREFIX}-codex-code-bot`,
      shellName: CODEX_SHELL_NAME,
      bindMode: ['code'],
      modelName: CODEX_MODEL_NAME,
      skills: ['interactive'],
      skillRefs: { interactive: interactiveSkillRef },
      preloadSkills: ['interactive'],
      preloadSkillRefs: { interactive: interactiveSkillRef },
      mcpServers: {
        'e2e-docs': {
          type: 'streamable-http',
          url: `${CODEX_MODEL_SERVER_URL}/mcp?service=docs`,
        },
      },
    })
    deviceTeam = await createTeam(request, {
      teamName: `${TEST_PREFIX}-device-team`,
      botName: `${TEST_PREFIX}-device-bot`,
      shellName: CLAUDE_SHELL_NAME,
      bindMode: ['task'],
      modelName: DEVICE_CLAUDE_MODEL_NAME,
    })
    deviceCodexTeam = await createTeam(request, {
      teamName: `${TEST_PREFIX}-device-codex-team`,
      botName: `${TEST_PREFIX}-device-codex-bot`,
      shellName: CODEX_SHELL_NAME,
      bindMode: ['task'],
      modelName: CODEX_MODEL_NAME,
    })
    manualPipelineTeam = await createPipelineTeam(request, {
      teamName: `${TEST_PREFIX}-manual-pipeline-team`,
      stageOneBotName: `${TEST_PREFIX}-manual-stage-one-bot`,
      stageTwoBotName: `${TEST_PREFIX}-manual-stage-two-bot`,
      firstStageRequireConfirmation: true,
      firstStageContextPassing: 'none',
      stageOneSystemPrompt: 'MANUAL_PIPELINE_STAGE_ONE_SYSTEM_PROMPT',
      stageOneMemberPrompt: 'MANUAL_PIPELINE_STAGE_ONE_MEMBER_PROMPT',
      stageTwoSystemPrompt: 'MANUAL_PIPELINE_STAGE_TWO_SYSTEM_PROMPT',
      stageTwoMemberPrompt: 'MANUAL_PIPELINE_STAGE_TWO_MEMBER_PROMPT',
    })
    automaticPipelineTeam = await createPipelineTeam(request, {
      teamName: `${TEST_PREFIX}-automatic-pipeline-team`,
      stageOneBotName: `${TEST_PREFIX}-automatic-stage-one-bot`,
      stageTwoBotName: `${TEST_PREFIX}-automatic-stage-two-bot`,
      firstStageRequireConfirmation: false,
      firstStageContextPassing: 'original_and_previous',
      stageOneSystemPrompt: 'AUTOMATIC_PIPELINE_STAGE_ONE_SYSTEM_PROMPT',
      stageOneMemberPrompt: 'AUTOMATIC_PIPELINE_STAGE_ONE_MEMBER_PROMPT',
      stageTwoSystemPrompt: 'AUTOMATIC_PIPELINE_STAGE_TWO_SYSTEM_PROMPT',
      stageTwoMemberPrompt: 'AUTOMATIC_PIPELINE_STAGE_TWO_MEMBER_PROMPT',
    })
  }

  async function createCodingShells(request: APIRequestContext): Promise<void> {
    for (const shell of [
      {
        name: CLAUDE_SHELL_NAME,
        displayName: 'E2E ClaudeCode Executor',
        baseShellRef: 'ClaudeCode',
      },
      {
        name: CODEX_SHELL_NAME,
        displayName: 'E2E Codex Executor',
        baseShellRef: 'Codex',
      },
    ]) {
      const response = await request.post(`${API_BASE_URL}/api/shells`, {
        headers: authHeaders(),
        data: {
          ...shell,
          baseImage: CODING_EXECUTOR_IMAGE,
        },
      })
      expect([200, 201]).toContain(response.status())
    }
  }

  async function createTeam(
    request: APIRequestContext,
    options: {
      teamName: string
      botName: string
      shellName: string
      bindMode: string[]
      modelName: string
      skills?: string[]
      skillRefs?: Record<string, SkillRefMeta>
      preloadSkills?: string[]
      preloadSkillRefs?: Record<string, SkillRefMeta>
      mcpServers?: Record<string, unknown>
      systemPrompt?: string
      inheritBaseCapabilities?: boolean
    }
  ): Promise<CreatedTeam> {
    const botResponse = await request.post(`${API_BASE_URL}/api/bots`, {
      headers: authHeaders(),
      data: {
        name: options.botName,
        shell_name: options.shellName,
        agent_config: {
          bind_model: options.modelName,
          bind_model_type: 'user',
        },
        system_prompt: options.systemPrompt || 'You are a deterministic E2E regression assistant.',
        inherit_base_capabilities: options.inheritBaseCapabilities,
        skills: options.skills,
        skill_refs: options.skillRefs,
        preload_skills: options.preloadSkills,
        preload_skill_refs: options.preloadSkillRefs,
        mcp_servers: options.mcpServers,
        namespace: 'default',
        is_active: true,
      },
    })
    expect([200, 201]).toContain(botResponse.status())
    const botBody = (await botResponse.json()) as { id?: number }
    expect(botBody.id).toBeTruthy()

    const teamResponse = await request.post(`${API_BASE_URL}/api/teams`, {
      headers: authHeaders(),
      data: {
        name: options.teamName,
        description: 'E2E team for agent conversation regression tests',
        bots: [
          {
            bot_id: botBody.id,
            bot_prompt: 'Return concise deterministic answers.',
            role: 'worker',
          },
        ],
        bind_mode: options.bindMode,
        namespace: 'default',
        is_active: true,
        requires_workspace: false,
      },
    })
    expect([200, 201]).toContain(teamResponse.status())
    const teamBody = (await teamResponse.json()) as { id?: number }
    expect(teamBody.id).toBeTruthy()

    return {
      name: options.teamName,
      id: teamBody.id!,
      botName: options.botName,
    }
  }

  async function resolveSkillRef(
    request: APIRequestContext,
    skillName: string
  ): Promise<SkillRefMeta> {
    const response = await request.get(
      `${API_BASE_URL}/api/v1/kinds/skills?name=${encodeURIComponent(skillName)}&namespace=default&exact_match=false`,
      { headers: authHeaders() }
    )
    expect(response.status()).toBe(200)

    const body = (await response.json()) as {
      items?: Array<{
        metadata?: {
          namespace?: string
          labels?: Record<string, string>
        }
        status?: {
          fileHash?: string
        }
      }>
    }
    const skill = body.items?.[0]
    const skillId = Number(skill?.metadata?.labels?.id)
    expect(
      skillId,
      `Skill ${skillName} should expose a numeric metadata.labels.id`
    ).toBeGreaterThan(0)

    const fileHash = skill?.status?.fileHash
    return {
      skill_id: skillId,
      namespace: skill?.metadata?.namespace || 'default',
      is_public: skill?.metadata?.labels?.user_id === '0',
      content_hash: fileHash ? `sha256:${fileHash}` : undefined,
    }
  }

  async function createPipelineTeam(
    request: APIRequestContext,
    options: {
      teamName: string
      stageOneBotName: string
      stageTwoBotName: string
      firstStageRequireConfirmation: boolean
      firstStageContextPassing: 'none' | 'previous_bot' | 'original_user' | 'original_and_previous'
      stageOneSystemPrompt: string
      stageOneMemberPrompt: string
      stageTwoSystemPrompt: string
      stageTwoMemberPrompt: string
    }
  ): Promise<CreatedPipelineTeam> {
    const stageOneBotId = await createBot(request, {
      botName: options.stageOneBotName,
      shellName: CLAUDE_SHELL_NAME,
      modelName: CLAUDE_MODEL_NAME,
      systemPrompt: options.stageOneSystemPrompt,
    })
    const stageTwoBotId = await createBot(request, {
      botName: options.stageTwoBotName,
      shellName: CLAUDE_SHELL_NAME,
      modelName: CLAUDE_MODEL_NAME,
      systemPrompt: options.stageTwoSystemPrompt,
    })

    const teamResponse = await request.post(`${API_BASE_URL}/api/teams`, {
      headers: authHeaders(),
      data: {
        name: options.teamName,
        description: 'E2E team for pipeline handoff request regression tests',
        bots: [
          {
            bot_id: stageOneBotId,
            bot_prompt: options.stageOneMemberPrompt,
            role: 'leader',
            requireConfirmation: options.firstStageRequireConfirmation,
            contextPassing: options.firstStageContextPassing,
          },
          {
            bot_id: stageTwoBotId,
            bot_prompt: options.stageTwoMemberPrompt,
            role: 'worker',
            requireConfirmation: false,
            contextPassing: 'none',
          },
        ],
        bind_mode: ['chat'],
        namespace: 'default',
        is_active: true,
        requires_workspace: false,
        workflow: {
          mode: 'pipeline',
          leader_bot_id: stageOneBotId,
        },
      },
    })
    expect([200, 201]).toContain(teamResponse.status())
    const teamBody = (await teamResponse.json()) as { id?: number }
    expect(teamBody.id).toBeTruthy()

    return {
      name: options.teamName,
      id: teamBody.id!,
      botName: options.stageOneBotName,
      stageOneBotName: options.stageOneBotName,
      stageTwoBotName: options.stageTwoBotName,
      stageOneMemberPrompt: options.stageOneMemberPrompt,
      stageTwoMemberPrompt: options.stageTwoMemberPrompt,
      stageTwoSystemPrompt: options.stageTwoSystemPrompt,
    }
  }

  async function createBot(
    request: APIRequestContext,
    options: {
      botName: string
      shellName: string
      modelName: string
      systemPrompt: string
    }
  ): Promise<number> {
    const response = await request.post(`${API_BASE_URL}/api/bots`, {
      headers: authHeaders(),
      data: {
        name: options.botName,
        shell_name: options.shellName,
        agent_config: {
          bind_model: options.modelName,
          bind_model_type: 'user',
        },
        system_prompt: options.systemPrompt,
        namespace: 'default',
        is_active: true,
      },
    })
    expect([200, 201]).toContain(response.status())
    const body = (await response.json()) as { id?: number }
    expect(body.id).toBeTruthy()
    return body.id!
  }

  async function cleanupTestResources(request: APIRequestContext): Promise<void> {
    for (const team of [
      automaticPipelineTeam,
      manualPipelineTeam,
      deviceTeam,
      deviceCodexTeam,
      codexCodeTeam,
      codeTeam,
      claudeChatTeam,
      inheritedClaudeTeam,
      chatShellTeam,
    ]) {
      if (!team) continue
      await request
        .delete(`${API_BASE_URL}/api/v1/namespaces/default/teams/${team.name}`, {
          headers: authHeaders(),
        })
        .catch(() => null)
      const botNames = isPipelineTeam(team)
        ? [team.stageOneBotName, team.stageTwoBotName]
        : [team.botName]
      for (const botName of botNames) {
        await request
          .delete(`${API_BASE_URL}/api/v1/namespaces/default/bots/${botName}`, {
            headers: authHeaders(),
          })
          .catch(() => null)
      }
    }

    for (const modelName of [
      DEVICE_CLAUDE_MODEL_NAME,
      CODEX_MODEL_NAME,
      CLAUDE_MODEL_NAME,
      CHAT_MODEL_NAME,
    ]) {
      await request
        .delete(`${API_BASE_URL}/api/v1/namespaces/default/models/${modelName}`, {
          headers: authHeaders(),
        })
        .catch(() => null)
    }

    for (const shellName of [CODEX_SHELL_NAME, CLAUDE_SHELL_NAME]) {
      await request
        .delete(`${API_BASE_URL}/api/shells/${shellName}`, {
          headers: authHeaders(),
        })
        .catch(() => null)
    }
  }

  async function cleanupCreatedTasks(request: APIRequestContext): Promise<void> {
    // Paginated mention fixtures can create hundreds of tasks. Their cleanup
    // must settle without exhausting the Backend pool before the next case.
    await forEachTaskFixtureBatch([...createdTaskIds], async taskId => {
      const response = await request.delete(`${API_BASE_URL}/api/tasks/${taskId}`, {
        headers: authHeaders(),
      })
      expect(response.status(), await response.text()).toBe(200)
      createdTaskIds.delete(taskId)
    })
  }

  async function cleanupCreatedProjects(request: APIRequestContext): Promise<void> {
    const projectIds = [...createdProjectIds]
    createdProjectIds.clear()
    for (const projectId of projectIds) {
      const response = await request.delete(`${API_BASE_URL}/api/projects/${projectId}`, {
        headers: authHeaders(),
      })
      expect(response.status()).toBe(204)
    }
  }

  async function cleanupCreatedGitAccounts(request: APIRequestContext): Promise<void> {
    const accountIds = [...createdGitAccountIds]
    createdGitAccountIds.clear()
    for (const accountId of accountIds) {
      const response = await request.delete(
        `${API_BASE_URL}/api/users/me/git-token/e2e?git_info_id=${encodeURIComponent(accountId)}`,
        { headers: authHeaders() }
      )
      expect(response.status()).toBe(200)
    }
  }

  async function configureStreamRule(
    request: APIRequestContext,
    matchText: string,
    responseContent: string,
    chunkDelayMs = 20
  ): Promise<void> {
    streamRuleMatchTexts.add(matchText)
    const response = await request.post(`${MOCK_MODEL_SERVER_URL}/stream-rules`, {
      ...MOCK_MODEL_CONTROL_REQUEST_OPTIONS,
      data: {
        matchText,
        responseContent,
        chunkDelayMs,
      },
    })
    expect(response.status()).toBe(200)
  }

  async function configureInteractiveFormRule(
    request: APIRequestContext,
    matchText: string,
    responseTool: InteractiveToolResponse | InteractiveToolResponse[]
  ): Promise<void> {
    streamRuleMatchTexts.add(matchText)
    const response = await request.post(`${MOCK_MODEL_SERVER_URL}/stream-rules`, {
      ...MOCK_MODEL_CONTROL_REQUEST_OPTIONS,
      data: {
        matchText,
        ...(Array.isArray(responseTool) ? { responseTools: responseTool } : { responseTool }),
      },
    })
    expect(response.status()).toBe(200)
  }

  async function configureToolScenario(
    request: APIRequestContext,
    matchText: string,
    steps: PhaseRegressionStep[],
    matchHeaders?: Record<string, string>
  ): Promise<void> {
    toolScenarioMatchTexts.add(matchText)
    const response = await request.post(`${MOCK_MODEL_SERVER_URL}/tool-scenarios`, {
      ...MOCK_MODEL_CONTROL_REQUEST_OPTIONS,
      data: { matchText, steps, matchHeaders },
    })
    expect(response.status()).toBe(200)
  }

  async function cleanupToolScenarios(request: APIRequestContext): Promise<void> {
    const matchTexts = [...toolScenarioMatchTexts]
    toolScenarioMatchTexts.clear()
    await Promise.all(
      matchTexts.map(matchText =>
        request
          .delete(
            `${MOCK_MODEL_SERVER_URL}/tool-scenarios?matchText=${encodeURIComponent(matchText)}`,
            MOCK_MODEL_CONTROL_REQUEST_OPTIONS
          )
          .catch(() => null)
      )
    )
  }

  async function resetMockMcp(request: APIRequestContext): Promise<void> {
    const response = await request.post(
      `${MOCK_MODEL_SERVER_URL}/mcp-control/reset`,
      MOCK_MODEL_CONTROL_REQUEST_OPTIONS
    )
    expect(response.status()).toBe(200)
  }

  async function getMockMcpCalls(request: APIRequestContext): Promise<
    Array<{
      name: string
      arguments: Record<string, unknown>
      isError: boolean
    }>
  > {
    const response = await request.get(
      `${MOCK_MODEL_SERVER_URL}/mcp-control/calls`,
      MOCK_MODEL_CONTROL_REQUEST_OPTIONS
    )
    expect(response.status()).toBe(200)
    return response.json()
  }

  function containsInteractiveFormAnswer(
    value: unknown,
    toolUseId: string,
    questionId: string,
    selectedValue: string
  ): boolean {
    if (Array.isArray(value)) {
      return value.some(item =>
        containsInteractiveFormAnswer(item, toolUseId, questionId, selectedValue)
      )
    }
    if (!value || typeof value !== 'object') {
      return false
    }

    const record = value as Record<string, unknown>
    if (
      record.type === 'tool_result' &&
      record.tool_use_id === toolUseId &&
      answerPayloadContainsSelection(record.content, questionId, selectedValue)
    ) {
      return true
    }
    return Object.values(record).some(item =>
      containsInteractiveFormAnswer(item, toolUseId, questionId, selectedValue)
    )
  }

  function requestOffersTool(value: unknown, nameIncludes: string): boolean {
    if (!value || typeof value !== 'object') {
      return false
    }
    const tools = (value as { tools?: unknown }).tools
    if (!Array.isArray(tools)) {
      return false
    }
    return tools.some(tool => {
      if (!tool || typeof tool !== 'object') {
        return false
      }
      const name = (tool as { name?: unknown }).name
      return typeof name === 'string' && name.includes(nameIncludes)
    })
  }

  function answerPayloadContainsSelection(
    value: unknown,
    questionId: string,
    selectedValue: string
  ): boolean {
    if (typeof value === 'string') {
      try {
        return answerPayloadContainsSelection(JSON.parse(value), questionId, selectedValue)
      } catch {
        return false
      }
    }
    if (Array.isArray(value)) {
      return value.some(item => answerPayloadContainsSelection(item, questionId, selectedValue))
    }
    if (!value || typeof value !== 'object') {
      return false
    }

    const record = value as Record<string, unknown>
    if (record[questionId] === selectedValue) {
      return true
    }
    return Object.values(record).some(item =>
      answerPayloadContainsSelection(item, questionId, selectedValue)
    )
  }

  async function cleanupStreamRules(request: APIRequestContext): Promise<void> {
    const rules = [...streamRuleMatchTexts]
    streamRuleMatchTexts.clear()
    await Promise.all(
      rules.map(matchText =>
        request
          .delete(
            `${MOCK_MODEL_SERVER_URL}/stream-rules?matchText=${encodeURIComponent(matchText)}`,
            MOCK_MODEL_CONTROL_REQUEST_OPTIONS
          )
          .catch(() => null)
      )
    )
  }

  // Seeds a real project through the product API so mention pagination runs
  // against the Backend, not a fixture.
  async function seedMentionProject(
    request: APIRequestContext,
    name: string
  ): Promise<{ id: number }> {
    const response = await request.post(`${API_BASE_URL}/api/projects`, {
      headers: authHeaders(),
      data: {
        name,
        description: 'E2E project for handoff mention pagination',
        client_origin: 'frontend',
      },
    })
    const body = await response.text()
    expect(response.status(), body).toBe(201)
    const project = JSON.parse(body) as { id?: number }
    expect(project.id, 'Project creation should return an id').toBeTruthy()
    createdProjectIds.add(project.id!)
    return { id: project.id! }
  }

  // The real create API also dispatches the first model turn. Project fixtures
  // must settle those executions before touching their mention sort order.
  async function seedMentionTask(
    request: APIRequestContext,
    input: { title: string; prompt: string; projectId?: number }
  ): Promise<number> {
    const response = await request.post(`${API_BASE_URL}/api/tasks/create`, {
      headers: authHeaders(),
      data: {
        title: input.title,
        prompt: input.prompt,
        team_id: chatShellTeam.id,
        task_type: 'chat',
        client_origin: 'frontend',
        ...(input.projectId ? { project_id: input.projectId } : {}),
      },
    })
    const body = await response.text()
    expect(response.status(), body).toBe(201)
    const task = JSON.parse(body) as { id?: number }
    expect(task.id, 'Seeded task should have an id').toBeTruthy()
    createdTaskIds.add(task.id!)
    return task.id!
  }

  // Creates the history sequentially so creation order stays predictable.
  async function seedMentionTasks(
    request: APIRequestContext,
    count: number,
    titleFor: (index: number) => string,
    projectId?: number
  ): Promise<number[]> {
    const taskIds: number[] = []
    for (let index = 0; index < count; index += 1) {
      const title = titleFor(index)
      taskIds.push(await seedMentionTask(request, { title, prompt: title, projectId }))
    }
    return taskIds
  }

  // Pins the title and makes project fixtures newest without changing their task page.
  async function touchMentionTask(
    request: APIRequestContext,
    taskId: number,
    title: string,
    project?: { id: number; taskIds: number[] }
  ): Promise<void> {
    let latestUpdatedSecond = 0
    if (project) {
      await settleMentionTasks([taskId, ...project.taskIds], fixtureId =>
        waitForBackendTerminal(request, fixtureId)
      )
      const response = await request.get(
        `${API_BASE_URL}/api/projects/${project.id}/tasks?limit=100`,
        { headers: authHeaders() }
      )
      const body = await response.text()
      expect(response.status(), body).toBe(200)
      const page = JSON.parse(body) as {
        items: { task_id: number; updated_at: string }[]
        has_more: boolean
      }
      expect(page.has_more, 'The fixture snapshot should contain every project task').toBe(false)
      expect(new Set(page.items.map(task => task.task_id))).toEqual(
        new Set([taskId, ...project.taskIds])
      )
      latestUpdatedSecond = Math.max(
        ...page.items.map(task => Math.floor(Date.parse(task.updated_at) / 1_000))
      )
      expect(Number.isFinite(latestUpdatedSecond), 'Project tasks need valid updated_at').toBe(true)
    }

    // Completion updates must settle first, and MySQL timestamps have second precision.
    await expect
      .poll(
        async () => {
          const response = await request.put(`${API_BASE_URL}/api/tasks/${taskId}`, {
            headers: authHeaders(),
            data: { title },
          })
          const body = await response.text()
          expect(response.status(), body).toBe(200)
          const task = JSON.parse(body) as { updated_at: string }
          return Math.floor(Date.parse(task.updated_at) / 1_000)
        },
        {
          message: 'Touched task should sort after all completed mention fixtures',
          timeout: 5_000,
        }
      )
      .toBeGreaterThan(latestUpdatedSecond)
  }

  async function assertCodingConversationAndDiff(
    page: Page,
    request: APIRequestContext,
    runtime: CodingRuntime
  ): Promise<void> {
    const contextToken = makeContextToken(runtime.toLowerCase())
    const firstPrompt = `Remember this ${runtime} context token: ${contextToken}`
    const followUpPrompt = `What context token did I provide in the previous ${runtime} turn?`
    const filePath = 'dir b/file.txt'
    const secondPath = 'nested folder/second file.txt'
    const before = `before-${contextToken}`
    const after = `after-${contextToken}`
    const secondBefore = `second-before-${contextToken}`
    const secondAfter = `second-after-${contextToken}`
    const finalAfter = `second-final-${contextToken}`
    const questionId = 'diff_scope'
    const question = `Continue the diff changes for ${contextToken}?`
    const commit = "git -c user.name='Wegent E2E' -c user.email='wegent-e2e@example.test' commit"
    const setupCommands = await configureCodingGitTurn(
      request,
      runtime,
      firstPrompt,
      [
        'git init --initial-branch=main',
        'git config diff.noprefix true',
        ...(runtime === 'ClaudeCode'
          ? ['git config diff.external echo']
          : [
              "git config diff.wegent-e2e.textconv 'echo TEXTCONV_ACTIVE'",
              "printf '%s\\n' '*.txt diff=wegent-e2e' > .git/info/attributes",
            ]),
        'git config diff.mnemonicPrefix true',
        'git config diff.srcPrefix before/',
        'git config diff.dstPrefix after/',
        'git config color.diff always',
        "mkdir -p 'dir b' 'nested folder'",
        `printf '%s\\n' '${before}' > '${filePath}'`,
        `printf '%s\\n' '${secondBefore}' > '${secondPath}'`,
        `git add -- '${filePath}' '${secondPath}'`,
        `${commit} -m 'test: seed coding diff baseline'`,
      ],
      `Mock model remembered ${contextToken}`
    )
    const team = runtime === 'ClaudeCode' ? codeTeam : codexCodeTeam
    await openTaskPage(page, '/chat?agent=code', team.id, 'code')
    await sendMessage(page, firstPrompt)
    const taskId = await waitForTaskId(page)
    createdTaskIds.add(taskId)
    await expect(page.getByTestId('messages-container')).toContainText(
      `Mock model remembered ${contextToken}`,
      { timeout: RESPONSE_TIMEOUT_MS }
    )
    await waitForBackendTerminal(request, taskId)
    await assertCloudCodingRequest(request, taskId, runtime, firstPrompt)
    await assertCodingCommandOutputs(request, runtime, setupCommands)

    // Establish a Git baseline, then preserve it across branches, user input and turns.
    const beforeAnswerCommands = [
      `git switch -c diff-${contextToken.toLowerCase()}`,
      `printf '%s\\n' '${after}' > '${filePath}'`,
      `git add -- '${filePath}'`,
      `${commit} -m 'test: change first coding diff fixture'`,
    ]
    const afterAnswerCommands = [
      `printf '%s\\n' '${secondAfter}' > '${secondPath}'`,
      `git add -- '${secondPath}'`,
      `${commit} -m 'test: change second coding diff fixture'`,
    ]
    const resumedCommands = await configureCodingGitTurn(
      request,
      runtime,
      firstPrompt,
      runtime === 'Codex' ? afterAnswerCommands : [...beforeAnswerCommands, ...afterAnswerCommands],
      `Mock model resumed with ${contextToken}`,
      runtime === 'Codex' ? { beforeAnswerCommands, questionId, question } : undefined
    )
    await sendMessage(page, `${followUpPrompt} Reply with only that token.`)
    if (runtime === 'Codex') {
      const form = page.getByTestId('ask-user-form')
      await expect(form).toContainText(question, { timeout: RESPONSE_TIMEOUT_MS })
      await expect
        .poll(
          async () => {
            const response = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
              headers: authHeaders(),
            })
            expect(response.status()).toBe(200)
            const { subtasks } = (await response.json()) as {
              subtasks: Array<{
                result?: { blocks?: Array<{ tool_name?: string; tool_output?: unknown }> }
              }>
            }
            const output = subtasks
              .at(-1)
              ?.result?.blocks?.find(
                block => block.tool_name === 'interactive_form_question'
              )?.tool_output
            const result = typeof output === 'string' ? JSON.parse(output) : output
            return (result?.expires_at_unix_ms ?? 0) - Date.now()
          },
          { timeout: 8000, message: 'The Codex form must keep its deadline in task history' }
        )
        .toBeGreaterThan(0)
      await page.getByTestId(`ask-user-option-${questionId}-0`).click()
      await page.getByTestId('ask-user-submit').click()
    }
    await expect(page.getByTestId('messages-container')).toContainText(
      `Mock model resumed with ${contextToken}`,
      { timeout: RESPONSE_TIMEOUT_MS }
    )
    await waitForBackendTerminal(request, taskId)
    const resumed = await assertCloudCodingRequest(request, taskId, runtime, followUpPrompt)
    await assertCodingCommandOutputs(request, runtime, resumedCommands)
    expect(extractText(resumed.body)).toContain(firstPrompt)
    expect(extractText(resumed.body)).toContain(contextToken)
    await assertWorkbenchDiff(page, filePath, before, after)
    await assertWorkbenchDiff(page, secondPath, secondBefore, secondAfter)

    // A later turn touching only the second file must retain the first file's net change.
    const accumulatedCommands = await configureCodingGitTurn(
      request,
      runtime,
      firstPrompt,
      [
        `printf '%s\\n' '${finalAfter}' > '${secondPath}'`,
        `git add -- '${secondPath}'`,
        `${commit} -m 'test: update only the second coding diff fixture'`,
      ],
      `Mock model accumulated ${contextToken}`
    )
    await sendMessage(page, `Update only the second fixture for ${contextToken}.`)
    await expect(page.getByTestId('messages-container')).toContainText(
      `Mock model accumulated ${contextToken}`,
      { timeout: RESPONSE_TIMEOUT_MS }
    )
    await waitForBackendTerminal(request, taskId)
    await assertCodingCommandOutputs(request, runtime, accumulatedCommands)
    await assertWorkbenchDiff(page, filePath, before, after)
    await assertWorkbenchDiff(page, secondPath, secondBefore, finalAfter)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await assertWorkbenchDiff(page, filePath, before, after)
    await assertWorkbenchDiff(page, secondPath, secondBefore, finalAfter)

    const restoredCommands = await configureCodingGitTurn(
      request,
      runtime,
      firstPrompt,
      [
        `printf '%s\\n' '${before}' > '${filePath}'`,
        `printf '%s\\n' '${secondBefore}' > '${secondPath}'`,
        `git add -- '${filePath}' '${secondPath}'`,
        `${commit} -m 'test: restore the coding diff baseline'`,
      ],
      `Mock model restored ${contextToken}`
    )
    await sendMessage(page, `Restore both fixtures for ${contextToken}.`)
    await expect(page.getByTestId('messages-container')).toContainText(
      `Mock model restored ${contextToken}`,
      { timeout: RESPONSE_TIMEOUT_MS }
    )
    await waitForBackendTerminal(request, taskId)
    await assertCodingCommandOutputs(request, runtime, restoredCommands)
    await assertEmptyWorkbenchDiff(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await assertEmptyWorkbenchDiff(page)
  }

  async function configureCodingGitTurn(
    request: APIRequestContext,
    runtime: CodingRuntime,
    matchText: string,
    commands: string[],
    responseContent: string,
    clarification?: { beforeAnswerCommands: string[]; questionId: string; question: string }
  ): Promise<string[]> {
    const markers: string[] = []
    const commandStep = (items: string[]): PhaseRegressionStep => {
      const marker = makeContextToken(`git_success_${crypto.randomUUID()}`)
      markers.push(marker)
      const command = ['set -eu', ...items, `printf '%s\\n' '${marker}'`].join('\n')
      return {
        toolCalls: [
          {
            toolName: runtime === 'ClaudeCode' ? 'Bash' : 'exec_command',
            arguments: runtime === 'ClaudeCode' ? { command } : { cmd: command },
          },
        ],
      }
    }
    const steps: PhaseRegressionStep[] = []
    if (clarification) {
      steps.push(commandStep(clarification.beforeAnswerCommands), {
        toolCalls: [
          {
            toolName: 'request_user_input',
            arguments: {
              questions: [
                {
                  id: clarification.questionId,
                  header: 'Diff changes',
                  question: clarification.question,
                  options: [
                    { label: 'Continue', description: 'Change the second fixture.' },
                    { label: 'Stop', description: 'Keep the current fixture.' },
                  ],
                },
              ],
            },
          },
        ],
      })
    }
    await configureToolScenario(request, matchText, [
      ...steps,
      commandStep(commands),
      { responseContent },
    ])
    return markers
  }

  async function assertCodingCommandOutputs(
    request: APIRequestContext,
    runtime: CodingRuntime,
    markers: string[]
  ): Promise<void> {
    for (const marker of markers) {
      await waitForCapturedModelRequest(
        request,
        capture =>
          (runtime === 'ClaudeCode'
            ? isAnthropicMessagesRequest(capture)
            : isOpenAIResponsesRequest(capture)) && toolOutputContains(capture.body, marker),
        `${runtime} successful Git command output ${marker}`
      )
    }
  }

  async function assertOversizedDeviceCompletionFailure(
    request: APIRequestContext,
    taskId: number,
    commands: string[] = []
  ): Promise<void> {
    type DeviceTask = {
      team: { id: number }
      status: string
      device_id: string
      subtasks: Array<{
        id: number
        role: string
        status: string
        executor_name: string
        error_message?: string
        result?: {
          value?: string
          error_type?: string
          file_changes?: unknown
          task_file_changes?: unknown
        }
      }>
    }
    const readTask = async (): Promise<DeviceTask> => {
      const response = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
        headers: authHeaders(),
      })
      expect(response.status()).toBe(200)
      return response.json()
    }
    const before = await readTask()
    expect(before.status).toBe('COMPLETED')
    expect(before.device_id).toBeTruthy()
    if (commands.length === 0) {
      const assistants = before.subtasks.filter(item => item.role === 'ASSISTANT')
      expect(assistants.length).toBeGreaterThan(0)
      for (const assistant of assistants) {
        expect(assistant.result?.file_changes).toBeFalsy()
        expect(assistant.result?.task_file_changes).toBeFalsy()
      }
    }
    const marker = makeContextToken('oversized_device_callback')
    const prompt = `Return the oversized final response for this existing device conversation so the completed callback packet exceeds the transport budget: ${marker}`
    // Spaces keep each real model delta small; only the completed response
    // crosses the packet limit. The CLI stdout limit is 10 MiB.
    const reply = `${marker}_START ${Array.from({ length: 40 }, () => '中'.repeat(8500)).join(' ')} ${marker}_END`
    expect(Buffer.byteLength(reply, 'utf8')).toBeGreaterThan(1_000_000)
    await configureStreamRule(request, prompt, reply)
    const commandMarkers =
      commands.length > 0
        ? await configureCodingGitTurn(request, 'ClaudeCode', prompt, commands, reply)
        : []
    const sent = await request.post(`${API_BASE_URL}/api/device-chat/tasks`, {
      headers: authHeaders(),
      data: {
        taskId,
        teamId: before.team.id,
        deviceId: before.device_id,
        message: prompt,
        taskType: 'task',
        clientOrigin: 'frontend',
      },
    })
    expect(sent.status()).toBe(200)
    const appended = (await sent.json()) as {
      taskId: number
      assistantSubtaskId: number
      deviceId: string
      aiTriggered: boolean
    }
    expect(appended.taskId).toBe(taskId)
    expect(appended.deviceId).toBe(before.device_id)
    expect(appended.assistantSubtaskId).toBeTruthy()
    expect(appended.aiTriggered).toBe(true)
    await expect
      .poll(
        async () => {
          const response = await request.get(`${API_BASE_URL}/api/tasks/${taskId}/runtime-check`, {
            headers: authHeaders(),
          })
          expect(response.status()).toBe(200)
          return ((await response.json()) as RuntimeCheckResponse).task_status
        },
        {
          message: 'Oversized device completion must settle as FAILED',
          timeout: RESPONSE_TIMEOUT_MS,
        }
      )
      .toBe('FAILED')
    await assertCodingCommandOutputs(request, 'ClaudeCode', commandMarkers)
    await waitForCapturedModelRequest(
      request,
      capture => isAnthropicMessagesRequest(capture) && extractText(capture.body).includes(prompt),
      'real device ClaudeCode request for the oversized completed response'
    )
    const failed = await readTask()
    expect(failed.status).toBe('FAILED')
    expect(failed.device_id).toBe(before.device_id)
    const assistant = failed.subtasks.find(item => item.id === appended.assistantSubtaskId)
    expect(assistant).toBeDefined()
    expect(assistant!.status).toBe('FAILED')
    expect(assistant!.executor_name).toBe(`device-${before.device_id}`)
    expect(assistant!.result?.error_type).toBe('device_callback_too_large')
    // Failed-result collection preserves accumulated stream text. This proves
    // the real CLI emitted the entire body before the terminal budget rejected it.
    expect(assistant!.result?.value).toBe(reply)
  }

  function toolOutputContains(value: unknown, marker: string): boolean {
    if (typeof value === 'string') {
      try {
        return toolOutputContains(JSON.parse(value), marker)
      } catch {
        return false
      }
    }
    if (Array.isArray(value)) return value.some(item => toolOutputContains(item, marker))
    if (!value || typeof value !== 'object') return false
    const item = value as Record<string, unknown>
    if (
      ['tool_result', 'function_call_output', 'custom_tool_call_output'].includes(
        String(item.type)
      ) ||
      item.role === 'tool'
    ) {
      return extractText(item.output ?? item.content).includes(marker)
    }
    return Object.values(item).some(child => toolOutputContains(child, marker))
  }

  async function assertCloudCodingRequest(
    request: APIRequestContext,
    taskId: number,
    runtime: CodingRuntime,
    prompt: string
  ): Promise<CapturedModelRequest> {
    const response = await request.get(`${API_BASE_URL}/api/tasks/${taskId}`, {
      headers: authHeaders(),
    })
    expect(response.status()).toBe(200)
    const task = (await response.json()) as { task_type: string; device_id?: string | null }
    expect(task.task_type).toBe('code')
    expect(task.device_id).toBeFalsy()
    return waitForCapturedModelRequest(
      request,
      capture =>
        (runtime === 'ClaudeCode'
          ? isAnthropicMessagesRequest(capture)
          : isOpenAIResponsesRequest(capture)) && extractText(capture.body).includes(prompt),
      `${runtime} native model request containing ${prompt}`
    )
  }

  async function assertWorkbenchDiff(
    page: Page,
    filePath: string,
    before: string,
    after: string
  ): Promise<void> {
    await page.getByRole('button', { name: /Files Changed|文件变更/i }).click()
    const files = page.getByTestId('workbench-files')
    const file = files.getByTestId('diff-file-toggle').filter({ hasText: filePath })
    await expect(file).toBeVisible({ timeout: RESPONSE_TIMEOUT_MS })
    await expect(file).toBeEnabled()
    if ((await file.getAttribute('aria-expanded')) !== 'true') await file.click()
    const content = file.locator('..').getByTestId('diff-file-content')
    await expect(content.locator('[data-diff-line-type="deletion"]')).toContainText(before)
    await expect(content.locator('[data-diff-line-type="addition"]')).toContainText(after)
  }

  async function assertEmptyWorkbenchDiff(page: Page): Promise<void> {
    await page.getByRole('button', { name: /Files Changed|文件变更/i }).click()
    const files = page.getByTestId('workbench-files')
    await expect(files).toContainText(/No changes found|未找到变更/)
    await expect(files.getByTestId('diff-file-toggle')).toHaveCount(0)
  }

  async function openTaskPage(
    page: Page,
    path: string,
    teamId: number,
    mode: 'chat' | 'code' | 'task'
  ): Promise<void> {
    await configureTaskPagePreferences(page, teamId, mode)

    const separator = path.includes('?') ? '&' : '?'
    await page.goto(`${path}${separator}teamId=${teamId}`, { waitUntil: 'domcontentloaded' })
    await dismissOnboardingTour(page)
    await ensureMessageInputReady(page)
  }

  async function configureTaskPagePreferences(
    page: Page,
    teamId: number,
    mode: 'chat' | 'code' | 'task'
  ): Promise<void> {
    await page.addInitScript(
      ({ selectedTeamId, selectedMode }) => {
        localStorage.setItem('user_onboarding_completed', 'true')
        localStorage.setItem('hasSeenCodeTour', 'true')
        localStorage.setItem('task-sidebar-collapsed', 'false')
        localStorage.setItem('wegent_last_team_id', String(selectedTeamId))
        if (selectedMode === 'chat') {
          localStorage.setItem('wegent_last_team_id_chat', String(selectedTeamId))
        } else {
          localStorage.setItem('wegent_last_team_id_code', String(selectedTeamId))
        }
      },
      { selectedTeamId: teamId, selectedMode: mode }
    )
  }

  async function selectModel(page: Page, modelName: string): Promise<void> {
    const modelSelector = page.getByTestId('model-selector')
    await expect(modelSelector).toBeEnabled()
    await modelSelector.click()

    const modelSearch = page.getByTestId('model-cascade-search-input')
    await modelSearch.fill(modelName)
    const modelOption = page.getByTestId(`model-option-${modelName}`)
    await expect(modelOption).toBeVisible()
    await modelOption.click()

    await expect(modelSelector).toHaveAttribute('aria-expanded', 'false')
    await expect(modelSelector).toContainText(modelName)
  }

  async function sendMessage(page: Page, message: string): Promise<void> {
    await ensureMessageInputReady(page)
    const input = page.getByTestId('message-input')
    await input.fill(message)
    await expect(input).toContainText(message, { timeout: 10_000 })

    const sendButton = page.getByTestId('send-button')
    await expect(sendButton).toBeVisible({ timeout: 10_000 })
    await expect(sendButton).toBeEnabled({ timeout: 15_000 })
    await sendButton.click()
  }

  async function ensureMessageInputReady(page: Page): Promise<void> {
    const input = page.getByTestId('message-input')
    await expect(input).toBeVisible({ timeout: 20_000 })
    await expect(input).toHaveAttribute('contenteditable', 'true', { timeout: 20_000 })
    await expect(page.getByTestId('send-button')).toBeVisible({ timeout: 20_000 })
  }

  async function waitForTaskId(page: Page): Promise<number> {
    await expect
      .poll(() => new URL(page.url()).searchParams.get('taskId'), {
        message: 'URL should contain taskId after sending a message',
        timeout: 20_000,
      })
      .not.toBeNull()

    const taskId = Number(new URL(page.url()).searchParams.get('taskId'))
    expect(Number.isFinite(taskId)).toBe(true)
    return taskId
  }

  async function waitForBackendTerminal(
    request: APIRequestContext,
    taskId: number,
    timeout = RESPONSE_TIMEOUT_MS
  ): Promise<void> {
    await expect
      .poll(
        async () => {
          try {
            const response = await request.get(
              `${API_BASE_URL}/api/tasks/${taskId}/runtime-check`,
              {
                headers: authHeaders(),
              }
            )
            if (response.status() !== 200) {
              return `HTTP_${response.status()}`
            }

            const runtime = (await response.json()) as RuntimeCheckResponse
            const status = String(runtime.task_status || '').toUpperCase()
            return ['COMPLETED', 'COMPLETED_SILENT', 'FAILED', 'CANCELLED'].includes(status)
              ? status
              : 'RUNNING'
          } catch (error) {
            return `NETWORK_ERROR_${error instanceof Error ? error.message : String(error)}`
          }
        },
        {
          message: `Task ${taskId} should reach a terminal status`,
          timeout,
        }
      )
      .toBe('COMPLETED')
  }

  async function getCurrentUser(request: APIRequestContext): Promise<{ id: number }> {
    const response = await request.get(`${API_BASE_URL}/api/users/me`, { headers: authHeaders() })
    expect(response.status()).toBe(200)
    const payload = (await response.json()) as { user_id?: number; id?: number }
    const id = payload.user_id ?? payload.id
    expect(id, 'The current user response should contain an id').toBeTruthy()
    return { id: id! }
  }

  async function waitForCapturedModelRequest(
    request: APIRequestContext,
    predicateOrText: string | ((capture: CapturedModelRequest) => boolean),
    label?: string
  ): Promise<CapturedModelRequest> {
    const predicate =
      typeof predicateOrText === 'string'
        ? (capture: CapturedModelRequest) =>
            capture.url.includes('/chat/completions') &&
            extractText(capture.body).includes(predicateOrText)
        : predicateOrText

    return waitForCapturedRequest<CapturedModelRequest>(
      () => loadCapturedModelRequests(request),
      predicate,
      label || `mock model request containing ${predicateOrText}`
    )
  }

  async function loadCapturedModelRequests(
    request: APIRequestContext
  ): Promise<CapturedModelRequest[]> {
    const response = await request.get(
      `${MOCK_MODEL_SERVER_URL}/captured-requests`,
      MOCK_MODEL_CONTROL_REQUEST_OPTIONS
    )
    expect(response.status()).toBe(200)
    return (await response.json()) as CapturedModelRequest[]
  }

  async function waitForCapturedRequest<T>(
    load: () => Promise<T[]>,
    predicate: (capture: T) => boolean,
    label: string
  ): Promise<T> {
    const deadline = Date.now() + RESPONSE_TIMEOUT_MS
    while (Date.now() < deadline) {
      const captures = await load()
      const match = captures.find(predicate)
      if (match) {
        return match
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw new Error(`Timed out waiting for ${label}`)
  }

  async function waitForWeworkDeviceOnline(request: APIRequestContext): Promise<void> {
    await expect
      .poll(
        async () => {
          const response = await request.get(`${API_BASE_URL}/api/devices`, {
            headers: authHeaders(),
          })
          if (response.status() !== 200) {
            return `HTTP_${response.status()}`
          }
          const body = (await response.json()) as {
            items?: Array<{
              device_id: string
              status: string
              bind_shell?: string
              device_type?: string
            }>
          }
          const device = body.items?.find(item => item.device_id === DEVICE_ID)
          return device
            ? `${device.status}:${device.bind_shell || ''}:${device.device_type || ''}`
            : 'missing'
        },
        {
          message: 'Wework app device should be online',
          timeout: 30_000,
        }
      )
      .toBe('online:claudecode:app')
  }

  async function createTraditionalDeviceStream(
    request: APIRequestContext,
    data: Record<string, unknown>
  ): Promise<DeviceResponseObject> {
    const response = await request.post(`${API_BASE_URL}/api/v1/responses`, {
      headers: authHeaders(),
      data: { model: `default#${deviceTeam.name}`, stream: true, background: false, ...data },
      timeout: 30_000,
    })
    const body = await response.text()
    expect(response.status(), body).toBe(200)
    expect(response.headers()['content-type']).toContain('text/event-stream')
    const events = body
      .split(/\r?\n/)
      .filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
      .map(line => JSON.parse(line.slice(6)) as DeviceResponseEvent)
    const created = events.find(event => event.type === 'response.created')?.response
    expect(created?.id, body).toMatch(/^resp_\d+$/)
    if (created) createdTaskIds.add(Number(created.id.slice(5)))
    const completed = events.filter(event => event.type === 'response.completed')
    expect(completed, body).toHaveLength(1)
    expect(
      events.filter(event => event.type === 'response.failed'),
      body
    ).toHaveLength(0)
    const terminal = completed[0].response
    expect(terminal, body).toBeDefined()
    if (!terminal) throw new Error('Completed event did not include its response')
    expect(terminal.status).toBe('completed')
    expect(
      events
        .filter(event => event.type === 'response.output_text.delta')
        .map(event => event.delta)
        .join('')
    ).toBe(deviceResponseText(terminal))
    return terminal
  }

  async function readDeviceResponse(
    request: APIRequestContext,
    responseId: string
  ): Promise<DeviceResponseObject> {
    const response = await request.get(`${API_BASE_URL}/api/v1/responses/${responseId}`, {
      headers: authHeaders(),
      timeout: 10_000,
    })
    expect(response.status()).toBe(200)
    return response.json()
  }

  function deviceResponseText(response: DeviceResponseObject): string {
    return response.output
      .filter(item => item.type === 'message' && item.role === 'assistant')
      .flatMap(item => item.content ?? [])
      .filter(part => part.type === 'output_text')
      .map(part => part.text ?? '')
      .join('')
  }

  async function expectServiceHealthy(
    request: APIRequestContext,
    url: string,
    label: string
  ): Promise<void> {
    const response = await request.get(url, MOCK_MODEL_CONTROL_REQUEST_OPTIONS)
    expect(response.status(), `${label} should be healthy`).toBe(200)
  }

  async function clearMockModelRequests(request: APIRequestContext): Promise<void> {
    await request
      .post(`${MOCK_MODEL_SERVER_URL}/clear-requests`, MOCK_MODEL_CONTROL_REQUEST_OPTIONS)
      .catch(() => null)
  }

  async function dismissOnboardingTour(page: Page): Promise<void> {
    const overlay = page.locator('.driver-overlay, .driver-popover')
    if (!(await overlay.isVisible({ timeout: 1000 }).catch(() => false))) {
      return
    }

    const closeButton = page
      .locator(
        '.driver-popover-close-btn, button:has-text("Skip"), button:has-text("跳过"), button:has-text("Done"), button:has-text("完成")'
      )
      .first()
    if (await closeButton.isVisible({ timeout: 1000 }).catch(() => false)) {
      await closeButton.click()
      return
    }
    await page.keyboard.press('Escape')
  }

  function makeContextToken(scope: string): string {
    return `CTX_${scope}_${TEST_PREFIX}`.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase()
  }

  function extractText(value: unknown): string {
    if (typeof value === 'string') {
      return value
    }

    if (Array.isArray(value)) {
      return value.map(item => extractText(item)).join(' ')
    }

    if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>
      return ['body', 'messages', 'system', 'input', 'content', 'text', 'prompt']
        .map(key => extractText(obj[key]))
        .join(' ')
    }

    return ''
  }

  function isAnthropicMessagesRequest(capture: CapturedModelRequest): boolean {
    return capture.url.includes('/messages') && !capture.url.includes('/messages/count_tokens')
  }

  function isOpenAIResponsesRequest(capture: CapturedModelRequest): boolean {
    return capture.url.includes('/responses')
  }

  function requestContainsAll(capture: CapturedModelRequest, expectedTexts: string[]): boolean {
    const text = extractText(capture.body)
    return expectedTexts.every(expected => text.includes(expected))
  }

  function isPipelineTeam(team: CreatedTeam): team is CreatedPipelineTeam {
    return 'stageTwoBotName' in team
  }

  function authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }
  }
})
