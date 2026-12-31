import { selectDesktopView } from '../modules/workbench-navigation.mjs'
import { createRemoteHandoff } from '../modules/collaboration-remote-handoff.mjs'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import assert from 'node:assert/strict'

import { requestExecutor } from '../modules/executor-rpc.mjs'
import { openIssueLinkedTasks } from '../modules/issue-linked-tasks.mjs'
import { assertManagerContinuedOnOriginalTask } from '../modules/collaboration-cloud-story-checks.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  assistantMessage,
  codexRequestKind,
  createSse,
  mcpToolRequestEvents,
  namespacedFunctionCall,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectMcpTool,
} from '../modules/response-protocol.mjs'
import { selectE2EModel } from '../modules/shared.mjs'
import {
  openDirectProjectCreation,
  openProjectAgentCreator,
  selectCollaborationDomain,
  waitForTestIdByText,
} from '../modules/workspace-flows.mjs'
import {
  checkCloudDefinition,
  openSavedCloudDefinition,
  saveCloudAgentEdit,
  selectCloudAgentModel,
} from '../modules/workspace-agent-setup.mjs'
import {
  collaborationProjectViewSelector,
  returnFromProjectTeams,
  openProjectTeamRoles,
  selectCollaborationProjectView,
  waitForNavigationFocus,
} from '../modules/collaboration-project-navigation.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const MODEL = 'desktop-e2e-cloud-responses'
const MODEL_LABEL = 'gpt-6-astra'
const WORKSPACE = `人工闭环空间-${process.pid}`
const PROJECT = `人工闭环项目-${process.pid}`
const LEADER = `人工闭环负责人-${process.pid}`
const MEMBER = `人工闭环执行者-${process.pid}`
const GROUP = `人机协作小组-${process.pid}`
const ISSUE = `验证人工交付恢复负责人-${process.pid}`
const HUMAN_TASK = `人工核对证据-${process.pid}`
const AI_TASK = `智能体采集证据-${process.pid}`
const MARKER = `HUMAN_ROUND_RESUME_${process.pid}`
const ROUND_ID = `${MARKER}-round-1`
const HUMAN_ASSIGNMENT_ID = `${MARKER}-human-assignment`
const HUMAN_TIMELINE_COMMENT = `${MARKER}-人工时间线评论`
const HUMAN_REPLY = `${MARKER}-人工回复开始任务`
const HUMAN_DELIVERY_COMPLETION = `${HUMAN_TASK} 已交付：人工证据已核对。`
const REMOTE_DOCKER_DEVICE_ID = 'wework-e2e-remote-docker-device'
const CALLS = {
  plan: `${MARKER}-plan`,
  updateStatus: `${MARKER}-update-status`,
  humanCreateSearch: `${MARKER}-human-create-search`,
  humanCreate: `${MARKER}-human-create`,
  humanFinalizeSearch: `${MARKER}-human-finalize-search`,
  humanFinalize: `${MARKER}-human-finalize`,
}

function scoped(selector) {
  return `${CONTENT} ${selector}`
}

function writeEvents(response, responseId, events) {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  response.end(createSse([responseCreated(responseId), ...events, responseCompleted(responseId)]))
}

async function requestJson(baseUrl, token, pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  })
  const text = await response.text()
  assert.equal(
    response.ok,
    true,
    `${options.method ?? 'GET'} ${pathname} failed with HTTP ${response.status}: ${text}`
  )
  return text ? JSON.parse(text) : null
}

function managerToolEvents(body, toolName, toolCallId, argumentsValue) {
  return mcpToolRequestEvents(body, {
    toolName,
    argumentsValue,
    searchCallId: `${toolCallId}-search`,
    toolCallId,
  })
}

function directMcpToolName(body, suffix) {
  return (body.tools ?? [])
    .map(tool => tool.name ?? tool.function?.name)
    .find(name => name?.endsWith(`__${suffix}`))
}

function findToolOutput(value, callId) {
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const output = findToolOutput(candidate, callId)
      if (output !== undefined) return output
    }
    return undefined
  }
  if (!value || typeof value !== 'object') return undefined
  if (
    ['function_call_output', 'custom_tool_call_output'].includes(value.type) &&
    value.call_id === callId
  ) {
    return value.output
  }
  for (const candidate of Object.values(value)) {
    const output = findToolOutput(candidate, callId)
    if (output !== undefined) return output
  }
  return undefined
}

function findDeliveryDraft(value) {
  if (typeof value === 'string') {
    try {
      return findDeliveryDraft(JSON.parse(value))
    } catch {
      return null
    }
  }
  if (Array.isArray(value)) {
    for (const candidate of value) {
      const delivery = findDeliveryDraft(candidate)
      if (delivery) return delivery
    }
    return null
  }
  if (!value || typeof value !== 'object') return null
  if (value.id && value.status === 'draft') return value
  for (const candidate of Object.values(value)) {
    const delivery = findDeliveryDraft(candidate)
    if (delivery) return delivery
  }
  return null
}

async function waitForValue(load, predicate, message, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let latest = null
  while (Date.now() < deadline) {
    latest = await load()
    const result = predicate(latest)
    if (result) return result === true ? latest : result
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(`${message}: ${JSON.stringify(latest)}`)
}

async function waitForPromise(promise, timeoutMs, message) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function waitForReplyCard(control, text, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snapshot = JSON.parse(await control.command('snapshot', CONTENT))
    for (const testId of snapshot.testIds) {
      if (!testId.startsWith('cloud-task-activity-reply-toggle-')) continue
      const rootId = testId.slice('cloud-task-activity-reply-toggle-'.length)
      const body = await control.command(
        'getText',
        scoped(`[data-testid="cloud-task-activity-card-${rootId}"]`)
      )
      if (body.includes(text)) return rootId
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.fail(`No reply action for activity: ${text}`)
}

async function createWorkspaceAndProject(control, request, uiTimeoutMs) {
  await control.command('waitFor', scoped('[data-testid="collaboration-workspace-create"]'), {
    timeoutMs: uiTimeoutMs,
  })
  await control.command('click', scoped('[data-testid="collaboration-workspace-create"]'))
  await control.command('fill', scoped('[data-testid="collaboration-workspace-name-input"]'), {
    value: WORKSPACE,
  })
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-workspace-create-confirm"]'),
    { timeoutMs: uiTimeoutMs }
  )
  const workspace = await waitForValue(
    async () => (await request('/api/v1/workspaces')).items,
    values => values?.find(value => value.name === WORKSPACE),
    '端上创建 Workspace 未持久化',
    uiTimeoutMs
  )
  await openDirectProjectCreation(control, CONTENT)
  await control.command('fill', scoped('[data-testid="collaboration-project-name-input"]'), {
    value: PROJECT,
  })
  await control.command('click', scoped('[data-testid="collaboration-project-create-advanced"]'))
  await control.command('click', scoped('[data-testid="cloud-project-task-provider-local"]'))
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-project-create-confirm"]'),
    { timeoutMs: uiTimeoutMs }
  )
  const project = await waitForValue(
    async () => (await request(`/api/v1/workspaces/${workspace.id}/projects`)).items,
    values => values?.find(value => value.name === PROJECT),
    '端上创建 Project 未持久化',
    uiTimeoutMs
  )
  assert.equal(project.task_provider, 'local', '端上创建的项目没有使用本地看板数据源')
  await control.command('waitFor', collaborationProjectViewSelector(CONTENT, 'manage'), {
    timeoutMs: uiTimeoutMs,
  })
  return { project }
}

async function createAgent(
  control,
  request,
  projectId,
  name,
  prompt,
  uiTimeoutMs,
  environmentId = null
) {
  await openProjectAgentCreator(
    control,
    scoped('[data-testid="project-agent-add"]'),
    uiTimeoutMs,
    'wework-agent-resource-creator'
  )
  await control.command('fill', '[data-testid="wework-agent-display-name"]', { value: name })
  await checkCloudDefinition(control, uiTimeoutMs)
  await control.command('fill', '[data-testid="wework-agent-system-prompt"]', { value: prompt })
  await control.command('clickWhenEnabled', '[data-testid="wework-agent-resource-create"]', {
    timeoutMs: uiTimeoutMs,
  })
  const agent = await waitForValue(
    () => request(`/api/v1/cloud-projects/${projectId}/chat-agents`),
    values => values.find(value => value.name === name),
    `端上创建智能体 ${name} 未持久化`,
    uiTimeoutMs
  )
  await openSavedCloudDefinition(control, request, CONTENT, agent, uiTimeoutMs)
  await selectCloudAgentModel(control, request, MODEL, uiTimeoutMs, environmentId)
  await saveCloudAgentEdit(control, uiTimeoutMs)
  return agent
}

async function createGroup(control, request, projectId, ownerId, uiTimeoutMs) {
  await openProjectTeamRoles(control, CONTENT)
  await control.command('click', scoped('[data-testid="collaboration-group-open-create"]'))
  await control.command('fill', scoped('[data-testid="collaboration-group-name"]'), {
    value: GROUP,
  })
  await control.command('fill', scoped('[data-testid="collaboration-group-description"]'), {
    value: '验证 AI 任务和人工任务并发完成后，由负责人在原会话继续评估。',
  })
  await control.command('click', scoped('[data-testid="collaboration-group-create-add-members"]'))
  const leaderTestId = await waitForTestIdByText(
    control,
    CONTENT,
    'collaboration-group-create-member-agent-',
    LEADER,
    uiTimeoutMs
  )
  const memberTestId = await waitForTestIdByText(
    control,
    CONTENT,
    'collaboration-group-create-member-agent-',
    MEMBER,
    uiTimeoutMs
  )
  const humanTestId = `collaboration-group-create-member-human-${ownerId}`
  await control.command('click', `[data-testid="${leaderTestId}"]`)
  await control.command('click', `[data-testid="${memberTestId}"]`)
  await control.command('click', `[data-testid="${humanTestId}"]`)
  await control.command('click', scoped('[data-testid="collaboration-group-create-add-members"]'))
  await control.command('click', scoped('[data-testid="collaboration-group-leader"]'))
  const leaderId = leaderTestId.slice('collaboration-group-create-member-agent-'.length)
  await control.command('click', `[data-testid="collaboration-group-leader-agent-${leaderId}"]`)
  await control.command('clickWhenEnabled', scoped('[data-testid="collaboration-group-create"]'), {
    timeoutMs: uiTimeoutMs,
  })
  const group = await waitForValue(
    () => request(`/api/v1/cloud-projects/${projectId}/collaboration-groups`),
    response => response.items?.find(value => value.name === GROUP),
    '端上创建人机协作小组未持久化',
    uiTimeoutMs
  )
  await control.command(
    'waitFor',
    scoped(`[data-testid="collaboration-group-detail-${group.id}"]`),
    { visible: true, text: GROUP, timeoutMs: uiTimeoutMs }
  )
  await control.command('click', scoped('[data-testid="collaboration-group-detail-tab-rules"]'))
  await control.command('fill', scoped('[data-testid="collaboration-group-detail-instructions"]'), {
    value: `${MARKER}：AI 与人工任务可并发；整轮全部交付后必须沿用原会话继续评估。`,
  })
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-group-detail-save"]'),
    { timeoutMs: uiTimeoutMs }
  )
  await waitForValue(
    () => request(`/api/v1/cloud-projects/${projectId}/collaboration-groups`),
    response =>
      response.items?.find(
        value =>
          value.name === GROUP &&
          value.instructions?.includes('AI 与人工任务可并发；整轮全部交付后必须沿用原会话继续评估')
      ),
    '协作小组规则保存后未持久化',
    uiTimeoutMs
  )
  return group
}

async function createAndAssignIssue(control, request, projectId, uiTimeoutMs) {
  await returnFromProjectTeams(control, CONTENT, 'board')
  await control.command('clickWhenEnabled', scoped('[data-testid="collaboration-issue-create"]'))
  await control.command('fill', scoped('[data-testid="cloud-todo-title"]'), { value: ISSUE })
  await control.command('fill', scoped('[data-testid="cloud-todo-detail-description"]'), {
    value: `${MARKER}。负责人必须并发分配一个 AI 任务和一个人工任务，等待个人 Task 正式交付后继续。`,
  })
  await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-create-confirm"]'), {
    timeoutMs: uiTimeoutMs,
  })
  const issue = await waitForValue(
    async () => (await request(`/api/v1/cloud-projects/${projectId}/loop-items`)).items,
    values => values.find(value => value.title === ISSUE),
    '端上创建根 Issue 未持久化',
    uiTimeoutMs
  )
  await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'), {
    text: ISSUE,
    timeoutMs: uiTimeoutMs,
  })
  await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-detail-assignee"]'))
  const groupOption = await waitForTestIdByText(
    control,
    'body',
    'cloud-todo-detail-assignee-option-group:',
    LEADER,
    uiTimeoutMs
  )
  await control.command('click', `[data-testid="${groupOption}"]`)
  return issue
}

async function authorizeRemoteEnvironment(control, remoteDevice, timeoutMs) {
  await selectCollaborationProjectView(control, CONTENT, 'manage')
  await control.command(
    'click',
    scoped('[data-testid="collaboration-project-settings-environments"]')
  )
  await control.command(
    'click',
    scoped('[data-testid="collaboration-project-execution-environment-add"]')
  )
  await control.command(
    'clickWhenEnabled',
    scoped(
      `[data-testid="collaboration-project-execution-environment-candidate-${remoteDevice.id}"]`
    ),
    { timeoutMs }
  )
}

export function createDesktopScenario({
  captureScreenshot,
  modelResponseTimeoutMs,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  let backendUrl = ''
  let authToken = ''
  let cloudEnvironment = null
  let owner = null
  let project = null
  let member = null
  let rootIssue = null
  let humanAssignment = null
  let humanDelivery = null
  const privatePrompt = 'REMOTE_COORDINATOR_PRIVATE_DISCUSSION'
  const privateReply = 'REMOTE_COORDINATOR_PRIVATE_REPLY'
  const publishedSummary = 'REMOTE_COORDINATOR_EXPLICIT_PUBLIC_SUMMARY'
  let privateTurns = 0
  let managerStage = 'initial'
  let managerRuns = 0
  let aiRequestCount = 0
  let releaseAi
  let resolveAiStarted
  let resolveAiCompleted
  let resolveHumanCompleted
  let resolveManagerResumed
  const aiRelease = new Promise(resolve => {
    releaseAi = resolve
  })
  const aiStarted = new Promise(resolve => {
    resolveAiStarted = resolve
  })
  const aiCompleted = new Promise(resolve => {
    resolveAiCompleted = resolve
  })
  const humanCompleted = new Promise(resolve => {
    resolveHumanCompleted = resolve
  })
  const managerResumed = new Promise(resolve => {
    resolveManagerResumed = resolve
  })
  const request = (pathname, options) => requestJson(backendUrl, authToken, pathname, options)

  const handoff = createRemoteHandoff({
    request,
    waitForValue,
    deviceId: REMOTE_DOCKER_DEVICE_ID,
    uiTimeoutMs,
    modelResponseTimeoutMs,
  })

  return {
    requiresCloudEnvironment: true,
    cloudModelCatalogOverrides: [
      { slug: MODEL, fields: { experimental_supported_tools: ['request_user_input_async'] } },
      // The cloud Responses route uses the 5.6 Sol compatibility profile in Codex.
      {
        slug: 'wework-gpt-5.6-sol',
        fields: { experimental_supported_tools: ['request_user_input_async'] },
      },
      {
        slug: 'wework-gpt-6.1-sol',
        fields: { experimental_supported_tools: ['request_user_input_async'] },
      },
    ],

    async prepareCloud(cloud) {
      backendUrl = cloud.backendUrl
      authToken = cloud.authToken
      owner = await request('/api/users/me')
      await request('/api/admin/setup-complete', { method: 'POST' })
    },

    setCloudEnvironment(environment) {
      cloudEnvironment = environment
    },

    async handleHttp(requestMessage, response, url) {
      if (
        requestMessage.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      ) {
        return false
      }
      const body = await readRequestBody(requestMessage)
      const serialized = JSON.stringify(body)
      const responseId = `human-round-${Date.now()}-${managerStage}-${aiRequestCount}`
      const kind = codexRequestKind(body)
      if (kind === 'prewarm' || kind === 'compaction') {
        writeEvents(response, responseId, [assistantMessage('Ready')])
        return true
      }
      const handoffEvents = await handoff.events(body, serialized, response, responseId)
      if (handoffEvents === true) return true
      if (handoffEvents) {
        writeEvents(response, responseId, handoffEvents)
        return true
      }
      if (serialized.includes(privatePrompt)) {
        privateTurns++
        writeEvents(response, responseId, [assistantMessage(privateReply)])
        return true
      }
      if (!serialized.includes(MARKER)) {
        writeEvents(response, responseId, [])
        return true
      }

      const isManagerRequest = serialized.includes('You are the manager for one project Issue.')
      if (!isManagerRequest && serialized.includes(`${MARKER}。你只完成负责人分配的 AI 子任务。`)) {
        assert.equal(aiRequestCount, 0, '同一 AI 子任务产生了重复模型运行')
        assert.ok(serialized.includes(AI_TASK), '执行成员请求没有使用负责人分配的任务标题')
        aiRequestCount = 1
        resolveAiStarted()
        await aiRelease
        writeEvents(response, responseId, [
          assistantMessage(`${AI_TASK} 已完成：AI 证据已提交给负责人。`),
        ])
        resolveAiCompleted()
        return true
      }

      if (!isManagerRequest) {
        assert.ok(serialized.includes(HUMAN_TASK), '个人 Runtime Task 没有使用负责人分配的标题')
        let events
        if (requestContainsToolOutput(body, CALLS.humanFinalize)) {
          resolveHumanCompleted()
          events = [assistantMessage(HUMAN_DELIVERY_COMPLETION)]
        } else if (requestContainsToolOutput(body, CALLS.humanFinalizeSearch)) {
          const tool = selectMcpTool(body, 'wework_space', 'finalize_delivery', {
            delivery_id: humanDelivery.id,
            fulfillments: [],
          })
          events = selectedToolCall(CALLS.humanFinalize, tool)
        } else if (requestContainsToolOutput(body, CALLS.humanCreate)) {
          humanDelivery = findDeliveryDraft(findToolOutput(body.input ?? [], CALLS.humanCreate))
          assert.ok(humanDelivery, '个人 Runtime Task 没有返回持久化的 Delivery 草稿')
          events = mcpToolRequestEvents(body, {
            toolName: 'finalize_delivery',
            argumentsValue: {
              delivery_id: humanDelivery.id,
              fulfillments: [],
            },
            directToolName: directMcpToolName(body, 'finalize_delivery'),
            searchCallId: CALLS.humanFinalizeSearch,
            toolCallId: CALLS.humanFinalize,
          }).events
        } else if (requestContainsToolOutput(body, CALLS.humanCreateSearch)) {
          const tool = selectMcpTool(body, 'wework_space', 'create_delivery', {
            markdown: `# ${HUMAN_TASK}\n\n${MARKER} 人工证据已核对，结果可供负责人继续评估。`,
          })
          events = selectedToolCall(CALLS.humanCreate, tool)
        } else {
          events = mcpToolRequestEvents(body, {
            toolName: 'create_delivery',
            argumentsValue: {
              markdown: `# ${HUMAN_TASK}\n\n${MARKER} 人工证据已核对，结果可供负责人继续评估。`,
            },
            directToolName: directMcpToolName(body, 'create_delivery'),
            searchCallId: CALLS.humanCreateSearch,
            toolCallId: CALLS.humanCreate,
          }).events
        }
        writeEvents(response, responseId, events)
        return true
      }

      assert.ok(serialized.includes(ISSUE), '负责人请求没有使用根 Issue 标题')

      const planArguments = {
        plan: {
          round_id: ROUND_ID,
          summary: '并发完成一项智能体证据采集和一项人工证据核对。',
          items: [
            {
              assignment_id: `${MARKER}-agent-assignment`,
              title: AI_TASK,
              instructions: `${MARKER}。采集一份独立证据，不更新 Issue 状态。`,
              assignee_type: 'agent',
              assignee_id: String(member.id),
            },
            {
              assignment_id: HUMAN_ASSIGNMENT_ID,
              title: HUMAN_TASK,
              instructions: `${MARKER}。人工核对 AI 证据并通过个人 Task 提交 Delivery。`,
              assignee_type: 'human',
              assignee_id: String(owner.id),
            },
          ],
        },
      }
      const updateStatusArguments = {
        status: 'in_review',
        reason: 'AI 任务完成且人工个人 Task 已正式交付，本轮证据齐全。',
        comment: '负责人已综合智能体证据和人工交付，将 Issue 提交待确认。',
      }

      if (requestContainsToolOutput(body, CALLS.updateStatus)) {
        managerStage = 'complete'
        writeEvents(response, responseId, [
          assistantMessage('负责人已评估本轮全部交付，并显式将 Issue 更新为待确认。'),
        ])
        return true
      }
      if (
        requestContainsToolOutput(body, CALLS.plan) &&
        !serialized.includes('<collaboration_round_results>')
      ) {
        managerStage = 'waiting-round'
        writeEvents(response, responseId, [
          assistantMessage('本轮智能体任务和人工任务已交给 Executor，等待全部交付。'),
        ])
        return true
      }

      if (managerStage === 'initial') {
        assert.ok(
          serialized.includes('AI 与人工任务可并发；整轮全部交付后必须沿用原会话继续评估'),
          '项目协作规则没有作为负责人本轮用户消息的一部分传入'
        )
        const selection = managerToolEvents(body, 'submit_workflow_plan', CALLS.plan, planArguments)
        if (selection.mode === 'direct') {
          managerRuns += 1
          managerStage = 'waiting-round'
        }
        writeEvents(response, responseId, selection.events)
        return true
      }

      if (managerStage === 'waiting-round') {
        assert.ok(serialized.includes('<collaboration_round_results>'))
        assert.ok(
          serialized.includes(`${AI_TASK} 已完成：AI 证据已提交给负责人。`),
          '整轮交付后负责人在原会话的续跑没有收到 AI 执行结果'
        )
        assert.ok(
          serialized.includes(`${MARKER} 人工证据已核对，结果可供负责人继续评估。`),
          '整轮交付后负责人在原会话的续跑没有收到人工 Delivery'
        )
        const selection = managerToolEvents(
          body,
          'update_issue_status',
          CALLS.updateStatus,
          updateStatusArguments
        )
        if (selection.mode === 'direct') {
          managerRuns += 1
          resolveManagerResumed()
          managerStage = 'updating-status'
        }
        writeEvents(response, responseId, selection.events)
        return true
      }

      assert.fail(`Unexpected manager stage: ${managerStage}`)
      return true
    },

    async verify(control) {
      assert.ok(owner?.id, '云端当前用户 fixture 缺失')
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('waitFor', scoped('[data-testid="collaboration-platform-root"]'), {
        timeoutMs: uiTimeoutMs,
      })
      await selectCollaborationDomain(control, CONTENT, 'cloud')
      const created = await createWorkspaceAndProject(control, request, uiTimeoutMs)
      project = created.project
      const remoteDevice = await cloudEnvironment.waitForDeviceType(
        REMOTE_DOCKER_DEVICE_ID,
        'remote'
      )
      assert.ok(remoteDevice?.id, 'The real remote Docker Executor device is unavailable')
      await authorizeRemoteEnvironment(control, remoteDevice, modelResponseTimeoutMs)

      await selectCollaborationProjectView(control, CONTENT, 'manage')

      await control.command(
        'click',
        scoped('[data-testid="collaboration-project-settings-members"]')
      )
      await createAgent(
        control,
        request,
        project.id,
        LEADER,
        `${MARKER}。你是负责人，按轮次分配 AI 与人工任务并验收。`,
        uiTimeoutMs,
        remoteDevice.id
      )
      member = await createAgent(
        control,
        request,
        project.id,
        MEMBER,
        `${MARKER}。你只完成负责人分配的 AI 子任务。`,
        uiTimeoutMs
      )
      // A tree root runs a manager task. Direct handoffs need the original
      // execution's own remote task, with no manager or member indirection.
      const handoffAgent = await createAgent(
        control,
        request,
        project.id,
        `远端交接执行者-${process.pid}`,
        '确认发布范围，收到人工答复后在原会话继续。',
        uiTimeoutMs,
        remoteDevice.id
      )
      const group = await createGroup(control, request, project.id, owner.id, uiTimeoutMs)
      rootIssue = await createAndAssignIssue(control, request, project.id, uiTimeoutMs)

      humanAssignment = await waitForValue(
        () => request('/api/v1/wework-notifications?category=collaboration'),
        value =>
          value.items?.find(
            item =>
              item.kind === 'issue_dispatch_assignment' &&
              item.payload?.assignmentId === HUMAN_ASSIGNMENT_ID
          ),
        '负责人没有创建人工任务通知',
        modelResponseTimeoutMs
      )
      await waitForPromise(aiStarted, modelResponseTimeoutMs, '负责人没有启动独立的 AI 执行任务')
      await control.command('waitFor', scoped('[data-testid="cloud-task-activity-list"]'), {
        text: MEMBER,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', scoped('[data-testid="cloud-task-activity-list"]'), {
        text: owner.user_name,
        timeoutMs: modelResponseTimeoutMs,
      })
      const assignedIssue = await request(`/api/v1/loop-items/${rootIssue.id}`)
      assert.equal(String(assignedIssue.assignee_user_id), String(owner.id))
      assert.equal(assignedIssue.assignee_group_id, String(group.id))
      assert.ok(!assignedIssue.assignee_agent_id)
      await openIssueLinkedTasks(control, scoped)
      await control.command(
        'scrollIntoViewAsUser',
        scoped('[data-testid="cloud-todo-create-task"]')
      )
      assert.equal(
        await control.command(
          'getElementCount',
          scoped('[data-testid="cloud-todo-personal-task-action"]')
        ),
        '0',
        'The AI action bar must stay hidden while the associated-task action is visible'
      )
      await control.command('waitFor', scoped('[data-testid="cloud-todo-create-task"]'), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command(
        'scrollToRatioAsUser',
        scoped('[data-testid="cloud-todo-detail-scroll"]'),
        { value: '1' }
      )
      await control.command(
        'scrollIntoViewAsUser',
        scoped('[data-testid="cloud-todo-create-task"]')
      )
      await control.command('waitFor', scoped('[data-testid="cloud-todo-create-task"]'), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      const loopItems = await request(`/api/v1/cloud-projects/${project.id}/loop-items`)
      assert.equal(
        loopItems.items.some(
          item =>
            item.title === HUMAN_TASK &&
            String(item.parent_id ?? item.parentId) === String(rootIssue.id)
        ),
        false,
        '人工 assignment 被错误实现为人工子 Issue'
      )
      assert.equal(
        humanAssignment.payload.actorName,
        LEADER,
        'The assigner must be the actual manager agent, not its credential owner'
      )
      assert.equal(humanAssignment.payload.action, 'create_personal_task')
      assert.equal(humanAssignment.payload.itemId, String(rootIssue.id))
      assert.equal(humanAssignment.payload.assignmentId, HUMAN_ASSIGNMENT_ID)
      assert.ok(humanAssignment.payload.humanAssignmentId)
      await captureScreenshot(control, 'human-round-01-human-and-ai-assigned.png', CONTENT)
      await control.command('click', scoped('[data-testid="cloud-todo-create-task"]'))
      const directTaskPanel = scoped('[data-testid="work-item-new-task-chat-panel"]')
      await control.command('waitFor', directTaskPanel, { timeoutMs: uiTimeoutMs })
      assert.ok(
        (
          await control.command('getValue', `${directTaskPanel} [data-testid="chat-message-input"]`)
        ).includes(HUMAN_TASK)
      )
      await control.command('click', scoped('[data-testid="ai-chat-modal-close"]'))
      await control.command('waitFor', scoped('[data-testid="ai-chat-modal"]'), {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })

      releaseAi()
      await waitForPromise(
        aiCompleted,
        modelResponseTimeoutMs,
        'AI 子任务没有通过独立 Executor execution 完成'
      )
      await new Promise(resolve => setTimeout(resolve, 1_000))
      assert.equal(managerRuns, 1, '只有 AI 完成时负责人被错误恢复')
      assert.equal(managerStage, 'waiting-round')
      assert.equal(
        (await request(`/api/v1/loop-items/${rootIssue.id}`)).status,
        'in_progress',
        '人工交付前根 Issue 被错误迁移'
      )
      await captureScreenshot(control, 'human-round-02-ai-finished-human-pending.png', CONTENT)

      // A human acknowledges their assignment activity and opens a new task.
      // Unrelated discussion must not be treated as an assignment acceptance.
      const timelineComposer = scoped('[data-testid="cloud-task-activity-composer"]')
      await control.command('scrollIntoView', timelineComposer)
      await control.command('waitFor', timelineComposer, { visible: true, timeoutMs: uiTimeoutMs })
      await control.command('fill', timelineComposer, { value: HUMAN_TIMELINE_COMMENT })
      await control.command('press', timelineComposer, { key: 'Enter' })
      await control.command('waitFor', scoped('[data-testid="cloud-task-activity-list"]'), {
        text: HUMAN_TIMELINE_COMMENT,
        timeoutMs: uiTimeoutMs,
      })
      const replyRootId = await waitForReplyCard(control, HUMAN_TASK, uiTimeoutMs)
      // The timeline scrolls, so the newest thread action can sit below the
      // fold; the synthetic click does not require the button to be on screen.
      await control.command(
        'click',
        scoped(`[data-testid="cloud-task-activity-reply-toggle-${replyRootId}"]`)
      )
      await control.command('waitFor', scoped('[data-testid="issue-reply-starts-task-hint"]'), {
        text: HUMAN_TASK,
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, 'human-round-02b-reply-offers-assigned-task.png', CONTENT)
      const replyComposer = scoped(
        '[data-testid="issue-reply-composer"] [data-testid="cloud-task-activity-composer"]'
      )
      await control.command('scrollIntoView', replyComposer)
      await control.command('fill', replyComposer, { value: HUMAN_REPLY })
      await control.command('press', replyComposer, { key: 'Enter' })
      await control.command(
        'waitFor',
        scoped(`[data-testid="cloud-task-activity-replies-${replyRootId}"]`),
        { text: HUMAN_REPLY, timeoutMs: uiTimeoutMs }
      )
      const assignedTaskPanel = scoped('[data-testid="work-item-new-task-chat-panel"]')
      await control.command('waitFor', assignedTaskPanel, { timeoutMs: uiTimeoutMs })
      const assignedTaskInput = await control.command(
        'getValue',
        `${assignedTaskPanel} [data-testid="chat-message-input"]`
      )
      assert.ok(
        !assignedTaskInput.includes(HUMAN_REPLY),
        `人工确认不应成为个人 Task 指令: ${assignedTaskInput}`
      )
      assert.ok(
        assignedTaskInput.includes(HUMAN_TASK),
        `从回复打开的个人 Task 面板没有带入负责人分配的工作项: ${assignedTaskInput}`
      )
      await captureScreenshot(control, 'human-round-02c-reply-starts-assigned-task.png', CONTENT)
      await control.command('click', scoped('[data-testid="ai-chat-modal-close"]'), {
        visible: true,
      })
      await control.command('waitFor', scoped('[data-testid="ai-chat-modal"]'), {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })

      const assignmentQuote = scoped(
        `[data-testid="cloud-task-activity-replies-${replyRootId}"] [data-testid^="issue-discussion-quote-"]`
      )
      const backToReply = scoped(
        `[data-message-id="${replyRootId}"] [data-testid="issue-discussion-return-${replyRootId}"]`
      )
      await control.command('waitFor', assignmentQuote, { text: HUMAN_TASK })
      const quoteId = await control.command('getAttribute', assignmentQuote, {
        text: HUMAN_TASK,
        value: 'data-testid',
      })
      const originalQuote = scoped(`[data-testid="${quoteId}"]`)
      await control.command('clickWhenEnabled', originalQuote)
      await waitForNavigationFocus(control, backToReply)
      await control.command('clickWhenEnabled', backToReply)
      await waitForNavigationFocus(control, originalQuote)

      // The assignment is answered from another tab, so the click itself has to
      // bring the project that owns the Issue back on screen.
      await selectDesktopView(control, 'task', uiTimeoutMs)
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            scoped('[data-testid="collaboration-platform-root"]')
          )
        ),
        0,
        '人工任务通知必须在项目之外打开，才能验证点击会切回项目'
      )
      await control.command('click', '[data-testid="wework-notifications-button"]')
      await control.command('click', '[data-testid="wework-notifications-refresh"]')
      await control.command('click', '[data-testid="wework-notifications-category-collaboration"]')
      await control.command('waitFor', '[data-testid="issue-dispatch-notification-create-task"]', {
        text: HUMAN_TASK,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="issue-dispatch-notification-create-task"]', {
        text: LEADER,
      })
      await control.command('click', '[data-testid="issue-dispatch-notification-create-task"]')
      await control.command(
        'waitFor',
        '[data-testid="workspace-tab-select-fixed-board"][aria-selected="true"]',
        { timeoutMs: uiTimeoutMs }
      )
      await control.command('waitFor', scoped('[data-testid="ai-chat-modal"]'), {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', scoped('[data-testid="ai-chat-modal-close"]'))
      await control.command('waitFor', scoped('[data-testid="ai-chat-modal"]'), {
        visible: false,
        timeoutMs: uiTimeoutMs,
      })
      await openIssueLinkedTasks(control, scoped)
      await control.command('click', scoped('[data-testid="cloud-todo-create-task"]'))
      const taskPanel = scoped('[data-testid="work-item-new-task-chat-panel"]')
      const taskComposer = `${taskPanel} [data-testid="chat-message-input"]`
      await control.command('waitFor', taskComposer, { timeoutMs: uiTimeoutMs })
      assert.match(
        await control.command('getValue', taskComposer),
        new RegExp(MARKER),
        '通知创建的个人 Task 没有带入负责人分配的 instructions'
      )
      await selectE2EModel(control, MODEL, MODEL_LABEL, taskPanel)
      await captureScreenshot(control, 'human-round-03-personal-task-created.png', CONTENT)
      await control.command('press', taskComposer, { key: 'Enter' })

      const binding = await waitForValue(
        () => request(`/api/v1/loop-items/${rootIssue.id}/tasks`),
        values =>
          values.find(
            value => value.human_assignment_id === humanAssignment.payload.humanAssignmentId
          ),
        '点击通知并发送个人 Task 后，没有创建 human assignment 绑定',
        modelResponseTimeoutMs
      )
      assert.equal(binding.assignment_id, HUMAN_ASSIGNMENT_ID)
      assert.equal(binding.task_title, HUMAN_TASK)
      const runtimeTask = await waitForValue(
        () =>
          requestExecutor(control, 'runtime.tasks.get', { taskId: binding.task_id }, uiTimeoutMs),
        result => result.success === true && result.task,
        'The bound human task must be created on the owning Runtime',
        uiTimeoutMs
      )
      assert.equal(runtimeTask.title, HUMAN_TASK)
      // Task lookup returns continuation identity; the work list exposes board ownership.
      const assignedTask = await waitForValue(
        () => requestExecutor(control, 'runtime.tasks.list', { preferCached: true }, uiTimeoutMs),
        runtimeWork =>
          runtimeWork.workspaces
            .flatMap(workspace => workspace.tasks)
            .find(task => task.taskId === binding.task_id),
        'The assigned task must appear in the Runtime work list',
        uiTimeoutMs
      )
      assert.equal(assignedTask.runtimeHandle.origin.type, 'issue_dispatch')
      assert.equal(
        assignedTask.runtimeHandle.origin.humanAssignmentId,
        humanAssignment.payload.humanAssignmentId
      )
      assert.equal(assignedTask.runtimeHandle.origin.assignmentId, HUMAN_ASSIGNMENT_ID)
      await waitForPromise(
        humanCompleted,
        modelResponseTimeoutMs,
        '个人 Runtime Task 没有通过真实 wework_space Delivery 完成交付'
      )
      await control.command(
        'waitFor',
        scoped('[data-testid="ai-chat-modal"] [data-testid="message-assistant"]'),
        {
          text: HUMAN_DELIVERY_COMPLETION,
          timeoutMs: modelResponseTimeoutMs,
        }
      )
      const delivery = await waitForValue(
        () => request(`/api/v1/loop-items/${rootIssue.id}/deliveries`),
        value =>
          value.items?.find(
            item =>
              item.status === 'delivered' &&
              item.source_task_snapshot?.humanAssignmentId ===
                humanAssignment.payload.humanAssignmentId
          ),
        '个人 Runtime Task 的 Delivery 没有绑定 humanAssignmentId',
        modelResponseTimeoutMs
      )
      assert.equal(delivery.source_task_snapshot.assignmentId, HUMAN_ASSIGNMENT_ID)

      await waitForPromise(
        managerResumed,
        modelResponseTimeoutMs,
        '人工交付后，负责人没有在原会话继续评估'
      )
      await waitForValue(
        () => request(`/api/v1/loop-items/${rootIssue.id}`),
        value => value?.status === 'in_review',
        '负责人续跑后没有显式更新根 Issue 状态',
        modelResponseTimeoutMs
      )
      assert.equal(managerRuns, 2, '整轮完成后没有且仅有一次负责人续跑')
      await waitForValue(
        () => managerStage,
        value => value === 'complete',
        '负责人更新 Issue 后没有完成当前模型轮次',
        modelResponseTimeoutMs
      )
      await control.command('waitFor', scoped('[data-testid="cloud-task-activity-list"]'), {
        text: '负责人已综合智能体证据和人工交付，将 Issue 提交待确认。',
        timeoutMs: modelResponseTimeoutMs,
      })
      await assertManagerContinuedOnOriginalTask(
        cloudEnvironment.remoteDockerExecutorRuntimeLogPath,
        ROUND_ID
      )
      await captureScreenshot(control, 'human-round-04-manager-resumed.png', CONTENT)
      await control.command('click', scoped('[data-testid="cloud-todo-detail-close"]'))
      await control.command('clickWhenEnabled', '[data-testid="project-coordinator-open"]')
      const dialog = '[data-testid="project-coordinator-dialog"]'
      const chat = '[data-testid="project-coordinator-chat"]'
      const local = await cloudEnvironment.waitForConnectedAppDevice()
      const coordinatorBinding = () =>
        request(`/api/v1/cloud-projects/${project.id}/coordinator-bindings/${group.id}`)
      await control.command('clickWhenEnabled', '[data-testid="project-coordination-enable"]', {
        text: '让负责人自动处理',
      })
      await control.command('waitFor', '[data-testid="project-coordination-check"]')
      const beforeTakeover = (await coordinatorBinding()).binding
      assert.ok(local.execution_target_id)
      assert.equal(beforeTakeover.deviceId, local.execution_target_id)
      await control.command('clickWhenEnabled', dialog + ' [data-testid="stand-in-device"]')
      await control.command(
        'clickWhenEnabled',
        `[role="option"][data-value="${REMOTE_DOCKER_DEVICE_ID}"]`
      )
      await control.command('clickWhenEnabled', '[data-testid="project-coordination-enable"]', {
        text: '接管',
      })
      await control.command(
        'clickWhenEnabled',
        '[data-testid="project-coordination-takeover-confirm"]'
      )
      await control.command('waitFor', '[data-testid="project-coordination-check"]')
      const afterTakeover = (await coordinatorBinding()).binding
      assert.equal(afterTakeover.deviceId, REMOTE_DOCKER_DEVICE_ID)
      assert.notEqual(afterTakeover.generation, beforeTakeover.generation)
      await selectE2EModel(control, MODEL, MODEL_LABEL, chat)
      await control.command('fill', chat + ' [data-testid="chat-message-input"]', {
        value: privatePrompt,
      })
      await control.command('clickWhenEnabled', chat + ' [data-testid="send-message-button"]')
      await control.command('waitFor', chat, {
        text: privateReply,
        timeoutMs: modelResponseTimeoutMs,
      })
      await withCloudRuntimeRequest(cloudEnvironment, async rpc => {
        const conversation = await rpc(
          'runtime.project_coordinator.conversation',
          {
            userId: owner.id,
            projectId: project.id,
            projectStore: 'cloud',
            groupId: group.id,
          },
          REMOTE_DOCKER_DEVICE_ID
        )
        const transcript = await rpc(
          'runtime.tasks.transcript',
          { taskId: conversation.taskId },
          REMOTE_DOCKER_DEVICE_ID
        )
        assert.ok(transcript.threadId)
        assert.ok(JSON.stringify(transcript.turns).includes(privateReply))
      })
      const comments = () =>
        request(`/api/v1/cloud-projects/${project.id}/loop-items/${rootIssue.id}/activity-comments`)
      const before = await comments()
      const draft = 'REMOTE_COORDINATOR_UNSENT_DRAFT'
      await control.command('fill', chat + ' [data-testid="chat-message-input"]', { value: draft })
      await control.command('click', '[data-testid="project-coordinator-publish"]')
      await control.command(
        'clickWhenEnabled',
        '[data-testid="project-coordinator-publication-target"]'
      )
      await control.command(
        'clickWhenEnabled',
        `[data-testid="project-coordinator-publication-target-options"] [role="option"][data-value="${rootIssue.id}"]`
      )
      await control.command('fill', '[data-testid="project-coordinator-publication-content"]', {
        value: publishedSummary,
      })
      await control.command(
        'clickWhenEnabled',
        '[data-testid="project-coordinator-publication-submit"]'
      )
      await control.command('waitFor', '[data-testid="project-coordinator-published"]', {
        text: rootIssue.title,
      })
      const after = await comments()
      assert.equal(after.length, before.length + 1)
      assert.equal(after.filter(row => row.body === publishedSummary).length, 1)
      for (const secret of [privatePrompt, privateReply, draft])
        assert.ok(!JSON.stringify(after.map(row => row.body)).includes(secret))
      await control.command('click', '[data-testid="project-coordinator-publication-close"]')
      assert.equal(
        await control.command('getValue', chat + ' [data-testid="chat-message-input"]'),
        draft
      )
      assert.equal(privateTurns, 1)
      await control.command('clickWhenEnabled', '[data-testid="project-coordination-stop"]')
      await control.command('waitFor', '[data-testid="project-coordination-enable"]', {
        text: '让负责人自动处理',
      })
      assert.equal((await coordinatorBinding()).binding.enabled, false)
      await control.command('clickWhenEnabled', '[data-testid="project-coordinator-close"]')
      await control.command('waitFor', dialog, { visible: false })
      await withCloudRuntimeRequest(cloudEnvironment, async rpc => {
        try {
          await handoff.verify(control, {
            project,
            agent: handoffAgent,
            ownerId: owner.id,
            readThread: taskId =>
              rpc('runtime.tasks.transcript', { taskId }, REMOTE_DOCKER_DEVICE_ID),
            readTask: async taskId =>
              (await rpc('runtime.tasks.get', { taskId }, REMOTE_DOCKER_DEVICE_ID)).task,
          })
        } finally {
          handoff.cleanup()
        }
      })
    },

    diagnostics() {
      return {
        aiRequestCount,
        humanAssignmentId: humanAssignment?.payload?.humanAssignmentId ?? null,
        humanDeliveryId: humanDelivery?.id ?? null,
        managerRuns,
        managerStage,
        projectId: project?.id,
        rootIssueId: rootIssue?.id,
      }
    },
  }
}
