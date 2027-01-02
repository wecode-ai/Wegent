import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createArchivedManagerStory } from '../modules/collaboration-archived-manager.mjs'
import { createRemoteManagerCancellation } from '../modules/remote-manager-cancellation.mjs'
import { commentDelegationStory, investigationStory } from '../modules/collaboration-comment-delegation.mjs'
import { managerEventStory } from '../modules/collaboration-manager-event.mjs'
import { blockingQuestion } from '../modules/collaboration-blocking-question.mjs'
import { lastUserMessageBody } from '../modules/runtime-input-answer-model.mjs'

import {
  assistantMessage,
  codexRequestKind,
  createSse,
  isReplyPredictionRequest,
  mcpToolRequestEvents,
  readRequestBody,
  responseCompleted,
  responseCreated,
  requestAdvertisesProgrammaticExec,
  requestContainsToolOutput,
  selectToolSearch,
  toolSearchResponseEvents,
  toolOutputText,
} from '../modules/response-protocol.mjs'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import {
  openDirectProjectCreation,
  openProjectAgentCreator,
  configureFirstProjectExecutionEnvironment,
  selectCollaborationDomain,
  waitForTestIdByText,
} from '../modules/workspace-flows.mjs'
import {
  checkCloudDefinition,
  openSavedCloudDefinition,
  saveCloudAgentEdit,
  selectCloudAgentModel,
} from '../modules/workspace-agent-setup.mjs'
import { REMOTE_DOCKER_DEVICE_ID } from '../modules/shared.mjs'
import {
  openProjectTeamRoles,
  returnFromProjectTeams,
  selectCollaborationProjectView,
} from '../modules/collaboration-project-navigation.mjs'
import { createGuidedReplies } from '../modules/collaboration-guided-replies.mjs'
import {
  assertManagerComment,
  verifyRecordedMemberAccess,
  assignStoryGroup,
  issueExecution,
  runtimeDeviceId,
  terminalExecution,
  requestJson,
  waitForValue,
  waitForIssueStatus,
  dismissTelemetryConsent,
  waitForCompletedMemberTasks,
  waitForPromise,
  waitForCondition,
  firstRoundPlan,
} from '../modules/collaboration-cloud-story-checks.mjs'
import {
  createCollaborationIssueReplies,
  MANAGER_RESUME_QUESTION,
  updateStatusArguments,
} from '../modules/collaboration-manager-resume-input.mjs'

const CONTENT = '[data-workspace-tab-content][aria-hidden="false"]'
const DIRECT_REPLY = '仅在本任务中告诉我核对结果，不要更新事项'
const DIRECT_RESULT = '已在原采集会话中核对结果'
const MODEL = 'desktop-e2e-cloud-responses'
const WORKSPACE = `远程协作调度空间-${process.pid}`
const PROJECT = `远程协作调度项目-${process.pid}`
const LEADER = `远程负责人智能体-${process.pid}`
const COLLECTOR = `远程采集智能体-${process.pid}`
const REVIEWER = `远程复核智能体-${process.pid}`
const GROUP = `远程并发执行小组-${process.pid}`
const ISSUE = `给用户隐私设置增加一个开关-${process.pid}`
const FIRST_TASK = `远程采集运行证据-${process.pid}`
const SECOND_TASK = `远程独立复核结论-${process.pid}`
const MARKER = `REMOTE_GROUP_COORDINATE_${process.pid}`
const MANAGER_REPLY = `${MARKER} 请负责人继续说明最终结论。`
const MANAGER_REPLY_RESULT = '负责人已收到你的回复，并沿用原协作小组会话继续回答。'
const MEMBER_REPLY = `${MARKER} 请采集成员继续检查 CPU。`
const MEMBER_REPLY_RESULT = '采集成员已收到你的回复，并沿用原成员会话继续回答 CPU 情况。'
const SECOND_MEMBER_REPLY = `${MARKER} 请同时核对证据的时间范围。`
const SECOND_MEMBER_REPLY_RESULT = '已单独核对时间范围，采样和结果来自同一窗口。'
const MEMBER_PROGRESS = '准备好了待复核的执行证据。'
const INITIAL_MANAGER_OUTPUT = '第一轮两个任务已交给 Executor 并发执行，等待全部结果。'
const MANAGER_ROOT_COMMENT = '负责人已收到两份交付，正在核对一致性。'
const MANAGER_REQUEST_CONTEXT = 'You are the manager for one project Issue.'
const LEADER_PROMPT = `${MARKER}。你是负责人，通过 wework_space.submit_workflow_plan 分配独立任务，Executor 在本轮结果到齐后启动新的负责人运行，最终由你显式调用 update_issue_status。`
// Repeating these UTF-8 rules in the queued origin, request origin and
// generated prompt used to overflow TEXT. The manager must see the last line.
const GROUP_RULES = `${MARKER} ${'核对流程。'.repeat(1600)}协作规则：每轮任务必须独立可验收，全部返回后由负责人评估并显式提交待确认。`
const MANAGER_DECISION = '确认保持存量用户现状，限定本仓并新增隐私项。'
const CALLS = {
  rootComment: `${MARKER}-root-comment`,
  businessQuestion: `${MARKER}-business-question`,
  firstPlan: `${MARKER}-plan-1`,
  updateStatus: `${MARKER}-update-status`,
  deliveryRequirements: `${MARKER}-delivery-requirements`,
  createDelivery: `${MARKER}-create-delivery`,
  uploadDeliveryAsset: `${MARKER}-upload-delivery-asset`,
  listDeliveriesDraft: `${MARKER}-list-deliveries-draft`,
  finalizeDelivery: `${MARKER}-finalize-delivery`,
  readDelivery: `${MARKER}-read-delivery`,
  downloadDeliveryAsset: `${MARKER}-download-delivery-asset`,
  createDiscardDelivery: `${MARKER}-create-discard-delivery`,
  discardDeliveryDraft: `${MARKER}-discard-delivery-draft`,
  listDeliveriesFinal: `${MARKER}-list-deliveries-final`,
}

const { scoped, replyToActivity, replyToManagerConclusion } = createCollaborationIssueReplies(
  CONTENT,
  MANAGER_REPLY_RESULT
)

function writeEvents(response, responseId, events) {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  response.end(createSse([responseCreated(responseId), ...events, responseCompleted(responseId)]))
}

function managerToolEvents(body, toolName, toolCallId, argumentsValue) {
  const searchCallId = `${toolCallId}-search`
  if (
    toolCallId === CALLS.firstPlan &&
    requestAdvertisesProgrammaticExec(body) &&
    !requestContainsToolOutput(body, searchCallId)
  ) {
    const selection = selectToolSearch(body, toolName)
    selection.codeMode.input = [
      'const SCOPED_CONTROL_EVENTS = new Set(["list_connection_event_providers", "list_connection_event_resources", "subscribe_connection_events", "list_connection_event_subscriptions", "cancel_connection_event_subscription"])',
      'const forbiddenControlTools = ALL_TOOLS.filter(tool => /(^|__)wework_control__/.test(tool.name) && !SCOPED_CONTROL_EVENTS.has(tool.name.split("__").pop()))',
      'if (forbiddenControlTools.length > 0) throw new Error(`Project manager exposed personal control tools through wework_control: ${forbiddenControlTools.map(tool => tool.name).join(",")}`)',
      selection.codeMode.input,
    ].join('\n')
    return { mode: 'search', events: toolSearchResponseEvents(searchCallId, selection) }
  }
  return mcpToolRequestEvents(body, {
    toolName,
    argumentsValue,
    searchCallId,
    toolCallId,
  })
}

function collaborationRequestRole(body) {
  const requestText = JSON.stringify(body)
  if (requestText.includes('任务标题：') && requestText.includes('执行要求：')) return 'member'
  if (requestText.includes(MANAGER_REQUEST_CONTEXT)) return 'manager'

  return null
}

async function createWorkspaceAndProject(control, request, timeoutMs) {
  await control.command('waitFor', scoped('[data-testid="collaboration-workspace-create"]'), {
    timeoutMs,
  })
  await control.command('click', scoped('[data-testid="collaboration-workspace-create"]'))
  await control.command('fill', scoped('[data-testid="collaboration-workspace-name-input"]'), {
    value: WORKSPACE,
  })
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-workspace-create-confirm"]'),
    { timeoutMs }
  )
  const workspace = await waitForValue(
    async () => (await request('/api/v1/workspaces')).items,
    items => items?.find(item => item.name === WORKSPACE),
    'Wework UI did not persist the remote collaboration workspace',
    timeoutMs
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
    { timeoutMs }
  )
  return waitForValue(
    async () => (await request(`/api/v1/workspaces/${workspace.id}/projects`)).items,
    items => items?.find(item => item.name === PROJECT),
    'Wework UI did not persist the remote collaboration project',
    timeoutMs
  )
}

async function addAgent(
  control,
  request,
  projectId,
  name,
  prompt,
  timeoutMs,
  environmentId,
  routing
) {
  // Native catalog initialization is a network prerequisite, not a UI step.
  // Establish it before the form starts its own catalog refresh and 10-second waits.
  const environments = await request(
    `/api/v1/resources/execution-environments?project_id=${encodeURIComponent(projectId)}`
  )
  assert.ok(
    environments.some(environment => environment.id === String(environmentId)),
    'The remote execution environment must be authorized before creating its Agent'
  )
  await control.command('click', scoped('[data-testid="collaboration-project-settings-members"]'))
  await openProjectAgentCreator(
    control,
    scoped('[data-testid="project-agent-add"]'),
    timeoutMs,
    'wework-agent-resource-creator'
  )
  await control.command('fill', '[data-testid="wework-agent-display-name"]', {
    value: name,
  })
  await checkCloudDefinition(control, timeoutMs)
  await control.command('fill', '[data-testid="wework-agent-system-prompt"]', {
    value: prompt,
  })
  const creatorSnapshot = JSON.parse(
    await control.command('snapshot', '[data-testid="wework-agent-resource-creator"]')
  )
  assert.equal(
    creatorSnapshot.testIds.includes('project-agent-execution-environment'),
    false,
    'Agent editor exposed a local/cloud execution selector instead of using the project runtime'
  )
  await control.command('clickWhenEnabled', '[data-testid="wework-agent-resource-create"]', {
    timeoutMs,
  })
  const agent = await waitForValue(
    () => request(`/api/v1/cloud-projects/${projectId}/chat-agents`),
    agents => agents.find(candidate => candidate.name === name),
    `Wework UI did not persist agent ${name}`,
    timeoutMs
  )
  // Leave one member exactly as created. Its first assignment must inherit the
  // claimed manager environment and model without a second selection dialog.
  if (routing === 'deferred') {
    await control.command('waitFor', '[data-testid="wework-agent-resource-creator"]', {
      visible: false,
      timeoutMs,
    })
    const team = await request('/api/teams/' + (agent.wegentTeamId ?? agent.team_id))
    const bot = team.bots.find(entry => entry.role === 'leader')?.bot ?? team.bots[0]?.bot
    assert.equal(bot.execution_policy.mode, 'user_select')
    assert.equal(bot.model_policy.mode, 'user_select')
    return agent
  }
  await openSavedCloudDefinition(control, request, CONTENT, agent, timeoutMs)
  await selectCloudAgentModel(
    control,
    request,
    MODEL,
    timeoutMs,
    routing === 'model-only' ? 'policy:user_select' : environmentId
  )
  await saveCloudAgentEdit(control, timeoutMs)
  return agent
}

async function createCoordinateGroup(control, request, projectId, timeoutMs) {
  await openProjectTeamRoles(control, CONTENT)
  await control.command('click', scoped('[data-testid="collaboration-group-open-create"]'))
  await control.command('waitFor', scoped('[data-testid="collaboration-group-form"]'), {
    timeoutMs,
  })
  await control.command('fill', scoped('[data-testid="collaboration-group-name"]'), {
    value: GROUP,
  })
  await control.command('fill', scoped('[data-testid="collaboration-group-description"]'), {
    value: '用于验证负责人并发委派、汇总结果和显式更新 Issue 状态。',
  })
  await control.command('click', scoped('[data-testid="collaboration-group-create-add-members"]'))
  const leaderMemberTestId = await waitForTestIdByText(
    control,
    'body',
    'collaboration-group-create-member-agent-',
    LEADER,
    timeoutMs
  )
  const collectorTestId = await waitForTestIdByText(
    control,
    'body',
    'collaboration-group-create-member-agent-',
    COLLECTOR,
    timeoutMs
  )
  const reviewerTestId = await waitForTestIdByText(
    control,
    'body',
    'collaboration-group-create-member-agent-',
    REVIEWER,
    timeoutMs
  )
  const members = scoped('[data-testid="collaboration-group-create-add-members"]')
  for (const id of [collectorTestId, leaderMemberTestId, reviewerTestId]) {
    await control.command('setExpanded', members, { value: 'true', timeoutMs })
    await control.command('clickWhenEnabled', `[data-testid="${id}"]`, { timeoutMs })
  }
  await control.command('setExpanded', members, { value: 'false', timeoutMs })
  const leaderId = leaderMemberTestId.slice('collaboration-group-create-member-agent-'.length)
  await control.command('click', `[data-testid="collaboration-group-leader-agent-${leaderId}"]`)
  await control.command('clickWhenEnabled', scoped('[data-testid="collaboration-group-create"]'), {
    timeoutMs,
  })
  await control.command('waitFor', scoped('[data-testid^="collaboration-group-detail-"]'), {
    text: GROUP,
    timeoutMs,
  })
  await control.command('click', scoped('[data-testid="collaboration-group-detail-tab-rules"]'))
  await control.command('fill', scoped('[data-testid="collaboration-group-detail-instructions"]'), {
    value: GROUP_RULES,
  })
  await control.command(
    'clickWhenEnabled',
    scoped('[data-testid="collaboration-group-detail-save"]'),
    { timeoutMs }
  )
  await control.command(
    'waitFor',
    scoped('[data-testid="collaboration-group-detail-instructions"]'),
    {
      value: GROUP_RULES,
      timeoutMs,
    }
  )
  const persisted = await waitForValue(
    () => request(`/api/v1/cloud-projects/${projectId}/collaboration-groups`),
    response =>
      response.items?.find(
        candidate => candidate.name === GROUP && candidate.instructions === GROUP_RULES
      ),
    'Wework UI did not persist the collaboration group and its rules',
    timeoutMs
  )
  const collectorId = collectorTestId.slice('collaboration-group-create-member-agent-'.length)
  const reviewerId = reviewerTestId.slice('collaboration-group-create-member-agent-'.length)
  assert.equal(persisted.leader.kind, 'agent')
  assert.equal(persisted.leader.id, leaderId)
  assert.deepEqual(
    persisted.members.map(member => `${member.kind}:${member.id}`).sort(),
    [leaderId, collectorId, reviewerId].map(id => `agent:${id}`).sort()
  )
  return { id: persisted.id, leaderId, collectorId, reviewerId }
}

async function createIssue(control, request, projectId, timeoutMs, title = ISSUE) {
  await control.command('clickWhenEnabled', scoped('[data-testid="collaboration-issue-create"]'))
  await control.command('fill', scoped('[data-testid="cloud-todo-title"]'), {
    value: title,
  })
  await control.command('fill', scoped('[data-testid="cloud-todo-detail-description"]'), {
    value: `${MARKER}。给用户隐私设置增加一个开关。请整理可验收的隐私规则和证据，独立复核风险，并随 Issue 提交交付。`,
  })
  await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-create-confirm"]'), {
    timeoutMs,
  })
  await control.command('waitFor', scoped('[data-testid="collaboration-issue-detail"]'), {
    text: title,
    timeoutMs,
  })
  return waitForValue(
    async () => (await request(`/api/v1/cloud-projects/${projectId}/loop-items`)).items,
    items => items.find(item => item.title === title),
    'Wework UI did not persist the collaboration Issue',
    timeoutMs
  )
}

async function waitForActivityText(control, text, timeoutMs) {
  await control.command('waitFor', scoped('[data-testid="cloud-task-activity-list"]'), {
    text,
    timeoutMs,
  })
}

export async function createDesktopScenario({
  captureScreenshot,
  modelResponseTimeoutMs,
  uiTimeoutMs,
  workspacePath,
  workbenchReadyTimeoutMs,
  verifyManagerPlanning,
  verifyMemberActivity,
}) {
  let active = false
  let backendUrl = ''
  let authToken = ''
  let deviceKey = ''
  let cloudEnvironment = null
  let remoteDevice = null
  let project = null
  let rootIssue = null
  let parentStage = 'initial'
  let collectorAgentId = ''
  let reviewerAgentId = ''
  let managerRuns = 0
  let managerReplyRequests = 0
  let managerRootCommentPosted = false
  let pendingQuestion
  let managerEvent
  const deliveryEvidencePath = join(workspacePath, `delivery-evidence-${process.pid}.txt`)
  const deliveryEvidenceText = `${MARKER} delivery evidence`
  const cancellation = createRemoteManagerCancellation()
  let archiveStory
  const guidedReplies = createGuidedReplies({
    marker: MARKER,
    firstQuestion: MEMBER_REPLY,
    firstAnswer: MEMBER_REPLY_RESULT,
    secondQuestion: SECOND_MEMBER_REPLY,
    secondAnswer: SECOND_MEMBER_REPLY_RESULT,
  })
  let childRequests = 0
  let predictionSuggestion = null
  let childCompletions = 0
  let releaseFirstChild
  let releaseSecondChild
  let resolveBothChildrenStarted
  let releaseManagerPlanning
  let resolveManagerPlanningStarted
  const managerPlanningRelease = new Promise(resolve => {
    releaseManagerPlanning = resolve
  })
  const managerPlanningStarted = new Promise(resolve => {
    resolveManagerPlanningStarted = resolve
  })
  const firstChildRelease = new Promise(resolve => {
    releaseFirstChild = resolve
  })
  const secondChildRelease = new Promise(resolve => {
    releaseSecondChild = resolve
  })
  const bothChildrenStarted = new Promise(resolve => {
    resolveBothChildrenStarted = resolve
  })
  const request = (pathname, options, deferTranscriptBusy) =>
    requestJson(backendUrl, authToken, pathname, options, deferTranscriptBusy)
  const listComments = () =>
    request(`/api/v1/cloud-projects/${project.id}/loop-items/${rootIssue.id}/activity-comments`)

  return {
    requiresCloudEnvironment: true,
    handlesReplyPredictions: true,

    async prepareCloud(cloud) {
      backendUrl = cloud.backendUrl
      authToken = cloud.authToken
      await request('/api/admin/setup-complete', { method: 'POST' })
      const credential = await request('/api/api-keys', {
        method: 'POST',
        body: JSON.stringify({ name: MARKER }),
      })
      assert.ok(credential.key?.startsWith('wg-'), 'Expected a device key for remote dispatch')
      deviceKey = credential.key
    },

    prepareRemoteEnvironment({ dockerEnvironment }) {
      dockerEnvironment.WEGENT_AUTH_TOKEN = deviceKey
    },

    setCloudEnvironment(environment) {
      cloudEnvironment = environment
    },

    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      ) {
        return false
      }
      const body = await readRequestBody(request)
      const responseId = `remote-group-coordinate-${Date.now()}-${childRequests}`
      if (isReplyPredictionRequest(body)) {
        writeEvents(response, responseId, [
          assistantMessage(JSON.stringify({ suggestion: predictionSuggestion })),
        ])
        return true
      }
      const requestText = JSON.stringify(body)
      const kind = codexRequestKind(body)
      if (kind === 'prewarm' || kind === 'compaction') {
        writeEvents(response, responseId, [assistantMessage('Ready')])
        return true
      }
      if (lastUserMessageBody(body).includes(DIRECT_REPLY)) {
        assert.ok(requestText.includes(FIRST_TASK), 'Manual reply lost the member task history')
        writeEvents(response, responseId, [assistantMessage(DIRECT_RESULT)])
        return true
      }
      if (!requestText.includes(MARKER)) {
        writeEvents(response, responseId, [])
        return true
      }

      const requestRole = collaborationRequestRole(body)
      assert.ok(requestRole, '协作调度请求没有携带明确的 manager/member 请求上下文')
      if (archiveStory) {
        const events = await archiveStory.events(body, requestRole, request, response)
        if (events) writeEvents(response, responseId, events)
        return true
      }
      if (managerEvent) {
        writeEvents(response, responseId, managerEvent.events(body, requestRole))
        return true
      }
      if (pendingQuestion) {
        writeEvents(response, responseId, await pendingQuestion.events(body, requestRole))
        return true
      }
      if (requestRole === 'manager' && requestText.includes(cancellation.title)) {
        cancellation.hold(request, response)
        return true
      }
      if (requestRole === 'member') {
        assert.ok(!requestText.includes(LEADER_PROMPT), '成员请求不应包含负责人的角色说明')
        if (requestText.includes(MEMBER_REPLY)) {
          assert.ok(requestText.includes(FIRST_TASK), '成员回复丢失了原分配任务上下文')
          const events = await guidedReplies.modelEvents(
            body,
            requestText,
            { space_id: String(project.id), item_id: rootIssue.id },
            listComments
          )
          writeEvents(response, responseId, events)
          return true
        }
        assert.ok(
          requestText.includes('Delegate a single nontrivial task to one subagent'),
          '成员运行必须收到单个复杂任务默认使用 subagent 的英文指引'
        )
        const childOrdinal = requestText.includes(FIRST_TASK)
          ? 1
          : requestText.includes(SECOND_TASK)
            ? 2
            : 0
        assert.notEqual(childOrdinal, 0, '执行成员请求没有包含负责人分配的任务标题')
        const deliveryCall = Object.values(CALLS)
          .slice(2)
          .some(call => [call, `${call}-search`].some(id => requestContainsToolOutput(body, id)))
        if (!deliveryCall) {
          childRequests += 1
          assert.ok(childRequests <= 2, '纯 AI 小组完成后不应再派发成员任务')
          if (childRequests === 2) resolveBothChildrenStarted()
          await (childOrdinal === 1 ? firstChildRelease : secondChildRelease)
        }
        if (childOrdinal === 1 && !requestContainsToolOutput(body, CALLS.listDeliveriesFinal)) {
          const scope = { space_id: String(project.id), item_id: rootIssue.id }
          const has = call => requestContainsToolOutput(body, call)
          let selection
          if (!has(CALLS.deliveryRequirements)) {
            selection = managerToolEvents(
              body,
              'get_delivery_requirements',
              CALLS.deliveryRequirements,
              scope
            )
          } else if (!has(CALLS.createDelivery)) {
            selection = managerToolEvents(body, 'create_delivery', CALLS.createDelivery, {
              ...scope,
              title: '研发复核材料',
              markdown: `# ${FIRST_TASK}\n\n证据完整，已整理待复核。`,
            })
          } else if (!has(CALLS.uploadDeliveryAsset)) {
            const draft = JSON.parse(toolOutputText(body, CALLS.createDelivery))
            selection = managerToolEvents(
              body,
              'upload_delivery_asset',
              CALLS.uploadDeliveryAsset,
              {
                ...scope,
                delivery_id: draft.id,
                file_path: deliveryEvidencePath,
                relative_path: 'evidence.txt',
                display_name: 'evidence.txt',
                content_type: 'text/plain',
              }
            )
          } else if (!has(CALLS.listDeliveriesDraft)) {
            selection = managerToolEvents(body, 'list_deliveries', CALLS.listDeliveriesDraft, scope)
          } else if (!has(CALLS.finalizeDelivery)) {
            const draft = JSON.parse(toolOutputText(body, CALLS.createDelivery))
            selection = managerToolEvents(body, 'finalize_delivery', CALLS.finalizeDelivery, {
              ...scope,
              delivery_id: draft.id,
              fulfillments: [],
            })
          } else if (!has(CALLS.readDelivery)) {
            const draft = JSON.parse(toolOutputText(body, CALLS.createDelivery))
            selection = managerToolEvents(body, 'read_delivery', CALLS.readDelivery, {
              ...scope,
              delivery_id: draft.id,
            })
          } else if (!has(CALLS.downloadDeliveryAsset)) {
            const draft = JSON.parse(toolOutputText(body, CALLS.createDelivery))
            const asset = JSON.parse(toolOutputText(body, CALLS.uploadDeliveryAsset))
            selection = managerToolEvents(
              body,
              'download_delivery_asset',
              CALLS.downloadDeliveryAsset,
              {
                ...scope,
                delivery_id: draft.id,
                asset_id: asset.id,
              }
            )
          } else if (!has(CALLS.createDiscardDelivery)) {
            selection = managerToolEvents(body, 'create_delivery', CALLS.createDiscardDelivery, {
              ...scope,
              markdown: `# ${FIRST_TASK}\n\n待丢弃草稿。`,
            })
          } else if (!has(CALLS.discardDeliveryDraft)) {
            const draft = JSON.parse(toolOutputText(body, CALLS.createDiscardDelivery))
            selection = managerToolEvents(
              body,
              'discard_delivery_draft',
              CALLS.discardDeliveryDraft,
              {
                ...scope,
                delivery_id: draft.id,
              }
            )
          } else {
            selection = managerToolEvents(body, 'list_deliveries', CALLS.listDeliveriesFinal, scope)
          }
          writeEvents(response, responseId, selection.events)
          return true
        }
        if (childOrdinal === 1) {
          assert.deepEqual(
            JSON.parse(toolOutputText(body, CALLS.listDeliveriesDraft) ?? 'null'),
            [],
            '未 finalize 的交付草稿不应出现在交付列表'
          )
          const requirements = JSON.parse(
            toolOutputText(body, CALLS.deliveryRequirements) ?? 'null'
          )
          assert.ok(
            Array.isArray(requirements?.required_deliverables),
            '成员应能通过自己的执行绑定读取交付要求'
          )
          const delivered = JSON.parse(toolOutputText(body, CALLS.readDelivery) ?? 'null')
          assert.equal(delivered?.status, 'delivered', '成员应能读取刚完成的正式交付')
          assert.equal(delivered?.title, '研发复核材料', '正式交付应保留成员提交的标题')
          const asset = JSON.parse(toolOutputText(body, CALLS.uploadDeliveryAsset) ?? 'null')
          assert.ok(
            delivered?.assets?.some(entry => entry.id === asset?.id),
            '正式交付应保留上传的资产'
          )
          const downloaded = JSON.parse(toolOutputText(body, CALLS.downloadDeliveryAsset) ?? 'null')
          assert.ok(downloaded?.path, '成员应能下载交付资产到本地文件')
          assert.equal(
            await readFile(downloaded.path, 'utf8'),
            deliveryEvidenceText,
            '成员应能读取下载的交付资产内容'
          )
          assert.deepEqual(
            JSON.parse(toolOutputText(body, CALLS.discardDeliveryDraft) ?? 'null'),
            { discarded: true },
            '成员应能丢弃自己的交付草稿'
          )
          const finalDeliveries = JSON.parse(
            toolOutputText(body, CALLS.listDeliveriesFinal) ?? 'null'
          )
          assert.equal(finalDeliveries?.length, 1, '丢弃的草稿不应残留在交付列表中')
        }
        childCompletions += 1
        const progress = assistantMessage(MEMBER_PROGRESS)
        progress.item.phase = 'commentary'
        writeEvents(response, responseId, [
          ...(childOrdinal === 1 ? [progress] : []),
          assistantMessage(
            childOrdinal === 1
              ? `${FIRST_TASK} 已完成：证据完整。`
              : `${SECOND_TASK} 已完成：复核通过。`
          ),
        ])
        return true
      }

      assert.equal(requestRole, 'manager', '非成员请求没有携带负责人请求上下文')
      assert.ok(requestText.includes(LEADER_PROMPT), '云端小组调度必须保留负责人的角色说明')
      if (['complete', 'replied'].includes(parentStage) && requestText.includes(MANAGER_REPLY)) {
        managerReplyRequests += 1
        parentStage = 'replied'
        writeEvents(response, responseId, [assistantMessage(MANAGER_REPLY_RESULT)])
        return true
      }
      if (requestContainsToolOutput(body, CALLS.updateStatus)) {
        parentStage = 'complete'
        writeEvents(response, responseId, [assistantMessage(updateStatusArguments().comment)])
        return true
      }
      if (
        requestContainsToolOutput(body, CALLS.firstPlan) &&
        !requestText.includes('<collaboration_round_results>')
      ) {
        parentStage = 'first-round-dispatched'
        writeEvents(response, responseId, [assistantMessage(INITIAL_MANAGER_OUTPUT)])
        return true
      }

      if (parentStage === 'initial') {
        if (verifyManagerPlanning) {
          resolveManagerPlanningStarted()
          await managerPlanningRelease
        }
        assert.ok(
          JSON.stringify(body.input ?? body.messages ?? '').includes(GROUP_RULES),
          '项目协作规则没有作为负责人本轮用户消息的一部分传入'
        )
        const selection = managerToolEvents(
          body,
          'submit_workflow_plan',
          CALLS.firstPlan,
          firstRoundPlan({
            marker: MARKER,
            firstTask: FIRST_TASK,
            secondTask: SECOND_TASK,
            collectorAgentId,
            reviewerAgentId,
          })
        )
        if (selection.mode === 'direct') {
          managerRuns += 1
          parentStage = 'first-round-dispatched'
        }
        writeEvents(response, responseId, selection.events)
        return true
      }

      if (parentStage === 'first-round-dispatched') {
        assert.ok(requestText.includes(`${FIRST_TASK} 已完成：证据完整。`))
        assert.ok(requestText.includes(`${SECOND_TASK} 已完成：复核通过。`))
        if (!managerRootCommentPosted) {
          if (!requestContainsToolOutput(body, CALLS.rootComment)) {
            const selection = managerToolEvents(body, 'add_board_item_comment', CALLS.rootComment, {
              space_id: String(project.id),
              item_id: rootIssue.id,
              body: MANAGER_ROOT_COMMENT,
            })
            writeEvents(response, responseId, selection.events)
            return true
          }
          managerRootCommentPosted = true
        }
        if (requestContainsToolOutput(body, CALLS.businessQuestion)) {
          parentStage = 'awaiting-issue-reply'
          writeEvents(response, responseId, [
            assistantMessage('已在本轮开始评论下提出待确认事项。'),
          ])
          return true
        }
        const start = await waitForValue(
          listComments,
          rows => rows.filter(row => row.author === LEADER && row.body === '开始处理').at(1),
          '负责人续轮应收到可回复的开始评论',
          modelResponseTimeoutMs
        )
        const selection = managerToolEvents(
          body,
          'add_board_item_comment',
          CALLS.businessQuestion,
          {
            space_id: String(project.id),
            item_id: rootIssue.id,
            body: MANAGER_RESUME_QUESTION,
            reply_to_comment_id: start.id,
          }
        )
        writeEvents(response, responseId, selection.events)
        return true
      }
      if (parentStage === 'awaiting-issue-reply') {
        assert.ok(requestText.includes(MANAGER_DECISION), '必须收到同楼层的用户回复才能继续')
        const selection = managerToolEvents(
          body,
          'update_issue_status',
          CALLS.updateStatus,
          updateStatusArguments()
        )
        if (selection.mode === 'direct') {
          managerRuns += 1
          parentStage = 'updating-status'
        }
        writeEvents(response, responseId, selection.events)
        return true
      }

      assert.fail(`Unexpected manager stage: ${parentStage}`)
      return true
    },

    async verify(control) {
      assert.ok(cloudEnvironment, 'The real cloud environment was not attached to the scenario')
      await writeFile(deliveryEvidencePath, deliveryEvidenceText, 'utf8')
      remoteDevice = await cloudEnvironment.waitForDeviceType(REMOTE_DOCKER_DEVICE_ID, 'remote')
      assert.ok(remoteDevice?.id, 'The real remote Docker Executor device is unavailable')
      active = true
      await ensureExperimentalFeaturesEnabled(control)
      await dismissTelemetryConsent(control, workbenchReadyTimeoutMs)
      await control.command('waitFor', '[data-testid="workspace-tab-select-fixed-board"]', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('waitFor', scoped('[data-testid="collaboration-platform-root"]'), {
        timeoutMs: uiTimeoutMs,
      })
      await selectCollaborationDomain(control, CONTENT, 'cloud')
      project = await createWorkspaceAndProject(control, request, uiTimeoutMs)
      await configureFirstProjectExecutionEnvironment(
        control,
        CONTENT,
        modelResponseTimeoutMs,
        remoteDevice.id
      )

      const leader = await addAgent(
        control,
        request,
        project.id,
        LEADER,
        LEADER_PROMPT,
        uiTimeoutMs,
        remoteDevice.id,
        'model-only'
      )
      const collector = await addAgent(
        control,
        request,
        project.id,
        COLLECTOR,
        `${MARKER}。你是执行成员，只完成负责人分配的采集任务并返回证据。`,
        uiTimeoutMs,
        remoteDevice.id,
        'deferred'
      )
      const reviewer = await addAgent(
        control,
        request,
        project.id,
        REVIEWER,
        `${MARKER}。你是执行成员，只完成负责人分配的复核任务并返回证据。`,
        uiTimeoutMs,
        remoteDevice.id,
        'fixed'
      )
      const group = await createCoordinateGroup(control, request, project.id, uiTimeoutMs)
      assert.equal(group.leaderId, leader.id)
      assert.equal(group.collectorId, collector.id)
      assert.equal(group.reviewerId, reviewer.id)
      collectorAgentId = group.collectorId
      reviewerAgentId = group.reviewerId
      const creationStartedAt = Date.now()
      await returnFromProjectTeams(control, CONTENT, 'board', uiTimeoutMs)
      rootIssue = await createIssue(control, request, project.id, uiTimeoutMs)
      await assignStoryGroup(control, scoped, group.id, LEADER, uiTimeoutMs)

      if (verifyManagerPlanning) {
        await waitForPromise(
          managerPlanningStarted,
          modelResponseTimeoutMs,
          '远程负责人没有开始规划任务'
        )
        await verifyManagerPlanning(control, {
          groupRules: GROUP_RULES,
          leader: LEADER,
          creationStartedAt,
        })
        releaseManagerPlanning()
      }

      await waitForPromise(
        bothChildrenStarted,
        modelResponseTimeoutMs,
        '分配协作小组后，负责人没有通过 submit_workflow_plan 启动两个并发独立任务'
      )
      const runningDispatch = await waitForValue(
        () => request(`/api/v1/cloud-projects/${project.id}/executions?include_terminal=true`),
        response => {
          const related = response.items.filter(candidate =>
            issueExecution(candidate, rootIssue.id)
          )
          const managers = related.filter(
            row => row.executorType === 'collaboration_group_dispatch'
          )
          const members = related.filter(row => row.executorType === 'project_robot')
          return managers.length === 1 &&
            ['claimed', 'running'].includes(managers[0].status) &&
            managers[0].runtimeTaskId &&
            members.length === 2 &&
            members.every(row => row.status === 'running' && row.runtimeTaskId)
            ? managers[0]
            : null
        },
        'The real remote Executor did not claim the single root group dispatch',
        modelResponseTimeoutMs
      )
      assert.equal(
        runningDispatch.executorType,
        'collaboration_group_dispatch',
        '协作小组根 execution 没有保持单次 Executor handoff'
      )
      assert.equal(
        runtimeDeviceId(runningDispatch),
        REMOTE_DOCKER_DEVICE_ID,
        '协作小组根 execution 没有被远程 Executor claim'
      )
      await waitForIssueStatus(control, scoped, 'in_progress', modelResponseTimeoutMs)
      await waitForActivityText(control, FIRST_TASK, modelResponseTimeoutMs)
      await waitForActivityText(control, SECOND_TASK, modelResponseTimeoutMs)
      await verifyMemberActivity?.(control, {
        backendUrl,
        authToken,
        projectId: project.id,
        issueId: rootIssue.id,
        creationStartedAt,
        phase: 'running',
        timeoutMs: uiTimeoutMs,
      })
      const assignmentText = `${LEADER} 将「${FIRST_TASK}」分配给${COLLECTOR}`
      await waitForActivityText(control, assignmentText, modelResponseTimeoutMs)
      const assignmentEventId = await waitForTestIdByText(
        control,
        CONTENT,
        'cloud-task-manager-event-',
        assignmentText,
        uiTimeoutMs
      )
      const assignmentEvent = `[data-testid="${assignmentEventId}"]`
      const assignmentCard = scoped(`[data-testid^="cloud-task-activity-card-"]:has(${assignmentEvent})`)
      const assignmentTime = scoped(`${assignmentEvent}[data-activity-sequence] time[datetime]`)
      await control.command('scrollIntoView', assignmentTime)
      await control.command('waitFor', assignmentTime, { visible: true })
      assert.equal(
        Number(await control.command('getElementCount', `${assignmentCard} time`)),
        1,
        'The assignment timestamp must appear once, on the event itself'
      )
      const assignedIssue = await request(`/api/v1/loop-items/${rootIssue.id}`)
      const assignment = assignedIssue.assignment_history.find(
        entry => entry.to_type === 'agent' && entry.to_name === COLLECTOR
      )
      assert.equal(assignment?.by_agent_name, LEADER, '分派记录应显示发起分派的智能体')
      assert.equal(
        await control.command('getValue', scoped('[data-testid="cloud-todo-detail-status"]')),
        'in_progress',
        '第一轮执行期间 Issue 没有保持进行中'
      )
      await captureScreenshot(
        control,
        'remote-group-coordinate-01-two-member-tasks-running.png',
        CONTENT
      )

      releaseFirstChild()
      await waitForCondition(
        () => childCompletions,
        value => value === 1,
        modelResponseTimeoutMs,
        '第一个并发子任务没有完成'
      )
      await waitForCompletedMemberTasks(
        control,
        scoped,
        [FIRST_TASK, SECOND_TASK],
        1,
        modelResponseTimeoutMs
      )
      await waitForValue(
        () => request(`/api/v1/loop-items/${rootIssue.id}/deliveries`),
        result =>
          result.items?.find(
            item =>
              item.status === 'delivered' &&
              item.source_task_snapshot?.assignmentId === `${MARKER}-assignment-1`
          ),
        '成员的正式交付应绑定到同一 Issue 和分配',
        modelResponseTimeoutMs
      )
      const comments = await waitForValue(
        listComments,
        rows =>
          rows.find(row => row.body === INITIAL_MANAGER_OUTPUT) &&
          rows.find(row => row.body === `${FIRST_TASK} 已完成：证据完整。`) &&
          rows,
        '项目评论应收到负责人和成员的最终输出',
        modelResponseTimeoutMs
      )
      const memberStarts = comments.filter(
        row => row.author === COLLECTOR && row.body === '开始处理'
      )
      assert.equal(memberStarts.length, 1, '成员一轮只发布一条开始评论')
      const memberFinal = comments.find(row => row.body === `${FIRST_TASK} 已完成：证据完整。`)
      assert.equal(memberFinal.reply_to_comment_id, memberStarts[0].id, '最终输出应引用开始评论')
      assert.ok(!comments.some(row => row.body.includes(MEMBER_PROGRESS)), '例行过程不发布成评论')
      await assertManagerComment(
        cloudEnvironment,
        project.id,
        rootIssue.id,
        comments,
        INITIAL_MANAGER_OUTPUT,
        LEADER
      )
      assert.equal(
        await control.command('getValue', scoped('[data-testid="cloud-todo-detail-status"]')),
        'in_progress',
        '只完成一个子任务时 Issue 状态被错误迁移'
      )
      await captureScreenshot(
        control,
        'remote-group-coordinate-02-one-member-task-finished.png',
        CONTENT
      )

      releaseSecondChild()
      await waitForCompletedMemberTasks(
        control,
        scoped,
        [FIRST_TASK, SECOND_TASK],
        2,
        modelResponseTimeoutMs
      )
      const decisionQuestion = await waitForValue(
        listComments,
        rows => rows.find(row => row.body === MANAGER_RESUME_QUESTION && row.reply_to_comment_id),
        '负责人应在本轮开始评论下提问',
        modelResponseTimeoutMs
      )
      const rootComment = (await listComments()).find(row => row.body === MANAGER_ROOT_COMMENT)
      assert.equal(rootComment?.author, LEADER, '顶层评论应署名为负责人智能体')
      assert.equal(rootComment.publication_source, 'ai')
      assert.equal(rootComment.reply_to_comment_id, null)
      await waitForActivityText(control, MANAGER_ROOT_COMMENT, uiTimeoutMs)
      assert.equal(decisionQuestion.reply_to_comment_id, decisionQuestion.root_comment_id)
      const decisionCard = `cloud-task-activity-card-${decisionQuestion.id}`
      await control.command('waitFor', scoped(`[data-testid="${decisionCard}"]`), {
        text: MANAGER_RESUME_QUESTION,
        timeoutMs: uiTimeoutMs,
      })
      await replyToActivity(control, decisionCard, MANAGER_DECISION)
      const executionResponse = await waitForValue(
        () => request(`/api/v1/cloud-projects/${project.id}/executions?include_terminal=true`),
        response => {
          const related = response.items.filter(candidate =>
            issueExecution(candidate, rootIssue.id)
          )
          const groupDispatches = related.filter(
            candidate => candidate.executorType === 'collaboration_group_dispatch'
          )
          const failed = related.find(row => row.status === 'failed')
          if (failed) {
            const reason = failed.errorMessage?.match(/^(?:RUNNER|ISSUE)_[A-Z_]+/)?.[0]
            assert.fail(`Group execution failed: ${reason ?? failed.executionNote ?? 'unknown'}`)
          }
          return groupDispatches.length === 1 &&
            related.length >= 4 &&
            related.every(terminalExecution)
            ? related
            : null
        },
        'The real remote Executor did not finish the single root group dispatch',
        modelResponseTimeoutMs
      )
      await waitForIssueStatus(control, scoped, 'in_review', modelResponseTimeoutMs)
      await waitForActivityText(control, '待确认', modelResponseTimeoutMs)
      await waitForCondition(
        () => parentStage,
        value => value === 'complete',
        modelResponseTimeoutMs,
        '本轮结果到齐后负责人没有恢复并显式提交待确认'
      )
      assert.equal(managerRuns, 2, '本轮 barrier 后应恰好启动一次新的负责人运行')
      assert.equal(childRequests, 2, '应仅启动最初派发的两个成员任务')
      assert.equal(childCompletions, 2, '两个成员任务都应完成')
      await verifyMemberActivity?.(control, {
        backendUrl,
        authToken,
        projectId: project.id,
        issueId: rootIssue.id,
        creationStartedAt,
        phase: 'completed',
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(
        control,
        'remote-group-coordinate-03-agent-owner-awaiting-review.png',
        CONTENT
      )

      const dispatch = executionResponse.find(row => row.id === runningDispatch.id)
      assert.ok(dispatch, 'The original manager execution must complete')
      const leaderRoute = dispatch.runnerRouting.runner_routing
      assert.deepEqual(leaderRoute.execution_policy, {
        mode: 'project_pool',
        environment_id: null,
      })
      assert.equal(leaderRoute.source, 'project_pool')
      const initialManagerTaskId = `${dispatch.runtimeTaskId}-manager-initial`
      const followups = executionResponse.filter(row => row.id !== dispatch.id)
      const managerReplies = followups.filter(row => row.runtimeTaskId === initialManagerTaskId)
      assert.equal(managerReplies.length, 1, '负责人应在原会话中处理一次决策回复')
      assert.equal(managerReplies[0].status, 'completed')
      const memberExecutions = followups.filter(row => row.runtimeTaskId !== initialManagerTaskId)
      assert.equal(memberExecutions.length, 2)
      const delegated = memberExecutions.find(row => String(row.agentId) === String(collector.id))
      assert.deepEqual(delegated.runnerRouting.runner_routing.model, leaderRoute.model)
      assert.equal(
        delegated.runnerRouting.resolved_environment_id,
        dispatch.runnerRouting.resolved_environment_id
      )
      assert.ok(memberExecutions.every(row => row.status === 'completed'))
      for (const row of followups) {
        assert.equal(runtimeDeviceId(row), REMOTE_DOCKER_DEVICE_ID)
        assert.ok(row.runtimeTaskId, 'The delegated execution did not bind a runtime task')
      }
      assert.deepEqual(
        memberExecutions.map(row => String(row.agentId)).sort(),
        [String(collector.id), String(reviewer.id)].sort()
      )
      assert.equal(
        dispatch.executorType,
        'collaboration_group_dispatch',
        '协作小组分配没有保持单次 Executor handoff'
      )
      assert.equal(
        runtimeDeviceId(dispatch),
        REMOTE_DOCKER_DEVICE_ID,
        '协作小组 execution 被当前 App 本地 Executor 冒领'
      )
      assert.ok(dispatch.runtimeTaskId, '远程协作根 execution 缺少 Runtime Task')
      const runtimeTask = await cloudEnvironment.runtimeTask(initialManagerTaskId)
      const transcript = await request('/api/runtime-work/transcript', {
        method: 'POST',
        body: JSON.stringify({
          deviceId: runtimeDeviceId(dispatch),
          taskId: dispatch.runtimeTaskId,
          projectSession: { projectId: String(project.id), issueId: rootIssue.id },
        }),
      })
      assert.equal(
        transcript.taskId,
        initialManagerTaskId,
        'Planning details must read the manager session'
      )
      assert.equal(transcript.runtime, 'codex')
      assert.ok(Array.isArray(transcript.turns), 'Planning details must contain canonical turns')
      assert.ok(runtimeTask, `Runtime Task ${initialManagerTaskId} 未由真实 Executor 持久化`)
      await withCloudRuntimeRequest(cloudEnvironment, async (rpc, requestAck) => {
        const logPath = cloudEnvironment.remoteDockerExecutorRuntimeLogPath
        const beforePrediction = (await stat(logPath)).size
        // A completed member has already released its model authorization.
        // A nonempty suggestion proves the fork reached the model independently.
        predictionSuggestion = '请继续核对采集结果'
        const prediction = await rpc(
          'runtime.text.predict_reply',
          { taskId: delegated.runtimeTaskId, requestId: `reply-prediction-${MARKER}` },
          REMOTE_DOCKER_DEVICE_ID
        )
        assert.equal(prediction.suggestion, predictionSuggestion)
        const runtimeLog = await readFile(logPath)
        const log = runtimeLog.subarray(0, beforePrediction).toString()
        const scopedRequests = log
          .split('\n')
          .filter(
            line =>
              line.includes('local model proxy request started') &&
              line.includes('execution_bound=true')
          )
        assert.ok(
          scopedRequests.length >= 3,
          'Expected execution-bound manager and member inference'
        )
        assert.ok(
          scopedRequests.every(line => line.includes('credential_source=device_connection'))
        )
        const predictionRequests = runtimeLog
          .subarray(beforePrediction)
          .toString()
          .split('\n')
          .filter(
            line =>
              line.includes('local model proxy request started') &&
              line.includes('task_restricted=true')
          )
        assert.ok(predictionRequests.length > 0, 'Prediction must keep task permissions')
        assert.ok(
          predictionRequests.every(
            line =>
              line.includes('credential_source=device_connection') &&
              !line.includes('execution_bound=true')
          ),
          'Prediction must use the personal device credential'
        )
        predictionSuggestion = null

        const taskId = delegated.runtimeTaskId
        const deviceId = REMOTE_DOCKER_DEVICE_ID
        const { task } = await rpc('runtime.tasks.get', { taskId }, deviceId)
        const { runtime, threadId, workspacePath, runtimeHandle } = task
        const beforeSend = (await stat(logPath)).size
        const sent = await request('/api/runtime-work/send', {
          method: 'POST',
          body: JSON.stringify({
            address: { taskId, deviceId, runtime, threadId, workspacePath, runtimeHandle },
            modelSelection: runtimeHandle.modelSelection,
            cloudProjectId: String(project.id),
            message: DIRECT_REPLY,
          }),
        })
        assert.equal(sent.accepted, true)
        await waitForValue(
          () => rpc('runtime.tasks.transcript', { taskId, limit: 5 }, deviceId),
          result =>
            !result.running &&
            result.threadId === threadId &&
            result.messages.some(m => m.role === 'assistant' && m.content === DIRECT_RESULT),
          'Manual member reply must finish in the original conversation',
          modelResponseTimeoutMs
        )
        const requests = (await readFile(logPath))
          .subarray(beforeSend)
          .toString()
          .split('\n')
          .filter(
            line =>
              line.includes('local model proxy request started') &&
              line.includes('task_restricted=true')
          )
        assert.ok(
          requests.length > 0 &&
            requests.every(
              line =>
                line.includes('credential_source=device_connection') &&
                !line.includes('execution_bound=true')
            ),
          'Manual replies must use account authentication with task restrictions'
        )

        const denied = await requestAck(
          'runtime.connections.subscriptions.cancel',
          { taskId: initialManagerTaskId, subscriptionKey: `${MARKER}_cancel` },
          REMOTE_DOCKER_DEVICE_ID
        )
        assert.equal(denied.ok, false, 'Cancelling an unknown manager subscription must fail')
        assert.equal(denied.error?.code, 'invalid_event_subscription')
        assert.equal(denied.error?.message, 'Subscription not found in this conversation')
      })

      await captureScreenshot(
        control,
        'remote-group-coordinate-04-round-awaiting-human-review.png',
        'body'
      )

      // A standalone reply can repeat the conclusion without owning its task link.
      const summaryPrefix = 'cloud-task-activity-task-summary-'
      const managerSummary = await waitForTestIdByText(
        control,
        CONTENT,
        summaryPrefix,
        updateStatusArguments().comment,
        uiTimeoutMs
      )
      const managerTaskId = initialManagerTaskId
      const bindingsBeforeReply = await request(`/api/v1/loop-items/${rootIssue.id}/tasks`)
      assert.ok(
        bindingsBeforeReply.some(binding => binding.task_id === managerTaskId),
        '负责人评估动态没有复用首次分派的会话'
      )
      await replyToManagerConclusion(
        control,
        `cloud-task-activity-card-${managerSummary.slice(summaryPrefix.length)}`,
        MANAGER_REPLY,
        modelResponseTimeoutMs
      )
      // Closed popup readers retain worker admission until cancellation completes.
      const continuedTranscript = await waitForValue(
        () =>
          request(
            '/api/runtime-work/transcript',
            {
              method: 'POST',
              body: JSON.stringify({
                deviceId: runtimeDeviceId(dispatch),
                taskId: managerTaskId,
              }),
            },
            true
          ),
        Boolean,
        'The continued manager transcript did not regain read admission',
        uiTimeoutMs
      )
      assert.equal(continuedTranscript.taskId, managerTaskId)
      assert.ok(
        JSON.stringify(continuedTranscript.turns).includes(updateStatusArguments().comment),
        'The continued manager session must retain its original conversation'
      )
      assert.ok(JSON.stringify(continuedTranscript.turns).includes(MANAGER_REPLY))
      assert.ok(JSON.stringify(continuedTranscript.turns).includes(MANAGER_REPLY_RESULT))
      assert.equal(managerReplyRequests, 1, '负责人回复被重复执行')
      const bindingsAfterReply = await request(`/api/v1/loop-items/${rootIssue.id}/tasks`)
      assert.deepEqual(
        bindingsAfterReply.map(binding => [binding.device_id, binding.task_id]).sort(),
        bindingsBeforeReply.map(binding => [binding.device_id, binding.task_id]).sort(),
        '负责人回复创建了替代会话'
      )
      await captureScreenshot(control, 'remote-group-coordinate-05-manager-reply.png', 'body')

      // Later turns reuse the task title. Locate the turn that received the first result.
      const memberTitle = await waitForTestIdByText(
        control,
        CONTENT,
        `cloud-task-activity-task-title-${memberFinal.reply_to_comment_id}`,
        FIRST_TASK,
        uiTimeoutMs
      )
      const memberMessageId = memberTitle.slice('cloud-task-activity-task-title-'.length)
      const memberCard = `cloud-task-activity-card-${memberMessageId}`
      const memberTaskId = memberExecutions.find(
        row => String(row.agentId) === String(collector.id)
      ).runtimeTaskId
      const memberBinding = bindingsAfterReply.find(binding => binding.task_id === memberTaskId)
      assert.ok(memberBinding, '成员动态没有绑定实际成员会话')
      await verifyRecordedMemberAccess({
        request,
        backendUrl,
        projectId: project.id,
        issueId: rootIssue.id,
        memberMessageId,
        memberBinding,
        memberResult: `${FIRST_TASK} 已完成：证据完整。`,
        timeoutMs: uiTimeoutMs,
      })
      // From the published answer, identify the exact run and open its original conversation.
      const answerCard = scoped(`[data-testid="cloud-task-activity-card-${memberFinal.id}"]`)
      const executionBadge = `[data-testid="cloud-task-activity-execution-badge-${memberMessageId}"]`
      await control.command('waitFor', answerCard, {
        text: memberFinal.body,
        timeoutMs: uiTimeoutMs,
      })
      await control.command(
        'waitFor',
        `${answerCard} ${executionBadge}[data-status="succeeded"]:enabled`,
        {
          text: '已完成',
          timeoutMs: uiTimeoutMs,
        }
      )
      assert.equal(
        Number(await control.command('getElementCount', scoped(executionBadge))),
        1,
        'The execution must appear once, attached to its published answer'
      )
      await control.command(
        'waitFor',
        `${answerCard} [data-testid="cloud-task-activity-open-task-${memberMessageId}"]:enabled`,
        { timeoutMs: uiTimeoutMs }
      )
      const memberLink = scoped(`[data-testid="cloud-task-activity-open-task-${memberMessageId}"]`)
      await control.command('scrollIntoView', scoped(`[data-testid="${memberCard}"]`))
      assert.doesNotMatch(
        await control.command('getText', scoped(`[data-testid="${memberCard}"]`)),
        /开始处理/,
        '成员任务卡应保留回复和任务入口，不重复显示启动文案'
      )
      await control.command('clickWhenEnabled', memberLink, { timeoutMs: uiTimeoutMs })
      const memberPanel = scoped('[data-testid="work-item-task-chat-panel"]')
      await control.command('waitFor', `${memberPanel} [data-testid="message-assistant"]`, {
        text: `${FIRST_TASK} 已完成：证据完整。`,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', scoped('[data-testid="ai-chat-modal-close"]'))
      await control.command('waitFor', memberPanel, { visible: false, timeoutMs: uiTimeoutMs })
      assert.equal(memberMessageId, memberStarts[0].id, '执行入口应位于开始处理评论')
      const [recordedDispatch] = await cloudEnvironment.queryDatabase(
        "SELECT JSON_UNQUOTE(JSON_EXTRACT(execution_payload, '$.origin_context.dispatch_id')) AS dispatch_id FROM loop_item_executions WHERE id = %s",
        [dispatch.id]
      )
      const otherDiscussion = await request(
        `/api/v1/cloud-projects/${project.id}/loop-items/${rootIssue.id}/activity-comments`,
        {
          method: 'POST',
          body: JSON.stringify({
            body: '请在这条独立讨论里核对采样时间。',
            collaboration: {
              dispatch_id: recordedDispatch.dispatch_id,
              device_id: runtimeDeviceId(dispatch),
              task_id: memberTaskId,
              message_id: `${MARKER}-independent-discussion`,
            },
          }),
        }
      )
      await guidedReplies.verify({
        control,
        reply: (card, text) => replyToActivity(control, card, text),
        firstCard: `cloud-task-activity-card-${memberStarts[0].id}`,
        secondCard: `cloud-task-activity-card-${otherDiscussion.id}`,
        executorLog: cloudEnvironment.remoteDockerExecutorRuntimeLogPath,
        memberTaskId,
        listComments,
        timeoutMs: modelResponseTimeoutMs,
      })
      const memberContinuation = await waitForValue(
        () => request(`/api/v1/cloud-projects/${project.id}/executions?include_terminal=true`),
        response =>
          response.items.find(
            candidate =>
              issueExecution(candidate, rootIssue.id) &&
              candidate.runtimeTaskId === memberTaskId &&
              terminalExecution(candidate)
          ),
        '成员回复没有通过真实队列完成原成员会话的续聊',
        modelResponseTimeoutMs
      )
      assert.equal(runtimeDeviceId(memberContinuation), REMOTE_DOCKER_DEVICE_ID)
      assert.equal(childRequests, 2, '成员回复创建了新的协作分配任务')
      assert.equal(managerRuns, 2, '显式续聊不应重新运行协作调度')
      const bindingsAfterMemberReply = await request(`/api/v1/loop-items/${rootIssue.id}/tasks`)
      assert.deepEqual(
        bindingsAfterMemberReply.map(binding => [binding.device_id, binding.task_id]).sort(),
        bindingsAfterReply.map(binding => [binding.device_id, binding.task_id]).sort(),
        '成员回复创建了替代会话'
      )
      await guidedReplies.verifyPublishedSummary(
        control,
        scoped('[data-testid="cloud-task-activity-list"]'),
        listComments,
        uiTimeoutMs
      )
      await captureScreenshot(control, 'remote-group-coordinate-06-member-reply.png', 'body')

      await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-detail-close"]'))
      await selectCollaborationProjectView(control, CONTENT, 'board', uiTimeoutMs)
      const questionIssue = await createIssue(
        control,
        request,
        project.id,
        uiTimeoutMs,
        '执行成员向用户提问后继续原派工'
      )
      pendingQuestion = blockingQuestion({
        request,
        projectId: project.id,
        issueId: questionIssue.id,
        memberId: collectorAgentId,
        user: await request('/api/users/me'),
      })
      await assignStoryGroup(control, scoped, group.id, LEADER, uiTimeoutMs)
      await pendingQuestion.verify(async (card, answer) => {
        await control.command('waitFor', scoped(`[data-testid="${card}"]`), {
          timeoutMs: uiTimeoutMs,
        })
        await replyToActivity(control, card, answer)
      }, modelResponseTimeoutMs)
      pendingQuestion = undefined
      await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-detail-close"]'))
      await selectCollaborationProjectView(control, CONTENT, 'board', uiTimeoutMs)
      const eventIssue = await createIssue(
        control,
        request,
        project.id,
        uiTimeoutMs,
        '负责人事件唤醒与新讨论续办'
      )
      managerEvent = managerEventStory(project.id, eventIssue.id, reviewerAgentId)
      await assignStoryGroup(control, scoped, group.id, LEADER, uiTimeoutMs)
      await managerEvent.verify(
        control, scoped, request, modelResponseTimeoutMs,
        { backendUrl, authToken, projectId: String(project.id) }, group.leaderId
      )
      managerEvent = undefined
      await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-detail-close"]'))
      await selectCollaborationProjectView(control, CONTENT, 'board', uiTimeoutMs)
      const retryIssue = await createIssue(
        control,
        request,
        project.id,
        uiTimeoutMs,
        '普通回复后继续派发验收'
      )
      managerEvent = commentDelegationStory(
        project.id,
        retryIssue.id,
        collectorAgentId,
        reviewerAgentId
      )
      await assignStoryGroup(control, scoped, group.id, LEADER, uiTimeoutMs)
      await managerEvent.verify(
        request,
        async (card, text) => {
          await control.command('waitFor', scoped(`[data-testid="${card}"]`), {
            timeoutMs: uiTimeoutMs,
          })
          await replyToActivity(control, card, text)
        },
        modelResponseTimeoutMs
      )
      managerEvent = undefined
      await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-detail-close"]'))
      await selectCollaborationProjectView(control, CONTENT, 'board', uiTimeoutMs)
      const investigation = await createIssue(
        control,
        request,
        project.id,
        uiTimeoutMs,
        '确认期间只读排查'
      )
      managerEvent = investigationStory(
        project.id,
        investigation.id,
        collectorAgentId,
        await request('/api/users/me'),
        MARKER
      )
      await assignStoryGroup(control, scoped, group.id, LEADER, uiTimeoutMs)
      await managerEvent.verify(
        request,
        async (card, text) => {
          await control.command('waitFor', scoped(`[data-testid="${card}"]`), {
            timeoutMs: uiTimeoutMs,
          })
          await replyToActivity(control, card, text)
        },
        modelResponseTimeoutMs
      )
      managerEvent = undefined
      await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-detail-close"]'))
      await selectCollaborationProjectView(control, CONTENT, 'board', uiTimeoutMs)
      const stopIssue = await createIssue(
        control,
        request,
        project.id,
        uiTimeoutMs,
        cancellation.title
      )
      await assignStoryGroup(control, scoped, group.id, LEADER, uiTimeoutMs)
      await cancellation.verify({
        control,
        scoped,
        request,
        projectId: project.id,
        issueId: stopIssue.id,
        deviceId: REMOTE_DOCKER_DEVICE_ID,
        timeoutMs: modelResponseTimeoutMs,
      })

      await control.command('clickWhenEnabled', scoped('[data-testid="cloud-todo-detail-close"]'))
      await selectCollaborationProjectView(control, CONTENT, 'board', uiTimeoutMs)
      archiveStory = createArchivedManagerStory(collectorAgentId)
      const archiveIssue = await createIssue(
        control,
        request,
        project.id,
        uiTimeoutMs,
        archiveStory.title
      )
      await assignStoryGroup(control, scoped, group.id, LEADER, uiTimeoutMs)
      await archiveStory.verify(
        cloudEnvironment,
        request,
        project.id,
        archiveIssue.id,
        modelResponseTimeoutMs
      )
    },

    async cleanup() {
      cancellation.cleanup()
      archiveStory?.cleanup()
      releaseManagerPlanning()
      releaseFirstChild()
      releaseSecondChild()
    },

    diagnostics() {
      return {
        childCompletions,
        childRequests,
        group: GROUP,
        issue: ISSUE,
        managerRuns,
        managerReplyRequests,
        memberReplyNativeTurns: guidedReplies.nativeTurns,
        parentStage,
        projectId: project?.id ?? null,
        remoteDeviceId: remoteDevice?.device_id ?? null,
      }
    },
  }
}

// Shared real project setup and model protocol for credential renewal checks.
export {
  CONTENT, LEADER, COLLECTOR, REVIEWER, MARKER, FIRST_TASK, SECOND_TASK, CALLS,
  scoped, createWorkspaceAndProject, addAgent, createCoordinateGroup,
  collaborationRequestRole, managerToolEvents, writeEvents,
}
