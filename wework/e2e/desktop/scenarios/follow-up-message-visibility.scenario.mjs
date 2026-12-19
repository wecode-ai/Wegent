import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import assert from 'node:assert/strict'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { runtimeTransportGates } from '../modules/runtime-transport-gates.mjs'
import { createSingleRootLocalProject, fetchJson, selectE2EModel } from '../modules/shared.mjs'
import { waitForTranscriptState } from '../modules/transcript-restoration.mjs'
import {
  createSse,
  handleEmptyReplyPrediction,
  mcpToolRequestEvents,
  requestContainsToolOutput,
  responseCreated,
  responseCompleted,
  readRequestBody,
  streamingTextEvents,
} from '../modules/response-protocol.mjs'

const PANE = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
const COMPOSER = `${PANE} [data-testid="chat-message-input"][contenteditable="true"]`
const INITIAL = 'FOLLOW_UP_VISIBILITY_INITIAL'
const FOLLOWUP = 'FOLLOW_UP_VISIBILITY_WHILE_CONTEXT_PENDING'
const GATE = 'follow-up-project-context'
const OLD_DESCRIPTION = 'ISSUE_BODY_BEFORE_FOLLOW_UP'
const LATEST_DESCRIPTION = 'ISSUE_BODY_CHANGED_AFTER_CONTEXT_WAS_LOADED'

/** Hold a background context read: an existing conversation must still send and complete. */
function createFollowUpVisibility({ uiTimeoutMs, modelResponseTimeoutMs, resultDir }, fixture) {
  let followupRequests = 0
  let completedFollowups = 0
  let issue
  let projectId
  let stage = 0
  return {
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      const input = JSON.stringify(body)
      if (!input.includes(INITIAL) && !input.includes(FOLLOWUP)) return false
      const followup = input.includes(FOLLOWUP)
      if (followup) {
        if (followupRequests++ === 0) {
          assert.equal(input.includes(OLD_DESCRIPTION), false)
          assert.equal(input.includes(LATEST_DESCRIPTION), false)
          assert.ok(input.includes(issue.id), 'The model needs the bound Issue reference')
        }
        const callId = () => 'follow-up-context-' + stage
        if (requestContainsToolOutput(body, callId())) {
          const value = JSON.parse(readMcpToolOutput(body, callId()))
          if (stage === 1) {
            assert.equal(value.id, issue.id)
            assert.equal(
              value.description,
              LATEST_DESCRIPTION,
              'The source read must see the latest edit'
            )
          }
          stage++
        }
        if (stage < 2) {
          const selection = mcpToolRequestEvents(body, {
            toolName: stage === 0 ? 'get_current_context' : 'get_board_item',
            directToolName:
              stage === 0
                ? 'mcp__wework_space__get_current_context'
                : 'mcp__wework_space__get_board_item',
            argumentsValue: stage === 0 ? {} : { space_id: projectId, item_id: issue.id },
            searchCallId: callId() + '-search',
            toolCallId: callId(),
          })
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            createSse([
              responseCreated('follow-up-context'),
              ...selection.events,
              responseCompleted('follow-up-context'),
            ])
          )
          return true
        }
        completedFollowups++
      }
      const events = streamingTextEvents(
        `follow-up-visibility-${Date.now()}`,
        `${followup ? FOLLOWUP : INITIAL}_COMPLETE`,
        'final_answer'
      )
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([...events.start, ...events.finish]))
      return true
    },
    async verify(control) {
      const gates = runtimeTransportGates(control)
      await fixture.openConversation(control)
      await control.command('fill', COMPOSER, { value: INITIAL })
      await control.command('clickWhenEnabled', `${PANE} [data-testid="send-message-button"]`)
      await control.command('waitFor', `${PANE} [data-testid="message-assistant"]`, {
        text: `${INITIAL}_COMPLETE`,
        timeoutMs: modelResponseTimeoutMs,
      })
      const idle = await waitForTranscriptState(
        control,
        snapshot => snapshot.pane?.currentRuntimeTask && !snapshot.pane.status.isBusy,
        'The initial conversation did not become idle',
        uiTimeoutMs
      )
      const address = await fixture.readAddress(idle.pane.currentRuntimeTask)
      assert.equal(address.taskId, idle.pane.currentRuntimeTask.taskId)
      const binding = await fixture.bindIssue(control, address)
      projectId = binding.projectId
      issue = binding.issue
      assert.equal(issue.description, OLD_DESCRIPTION)
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await control.command('waitFor', `${PANE} [data-testid="work-item-guide-summary-title"]`, {
        text: issue.title,
      })
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await gates.arm({
        id: GATE,
        kind: 'response',
        ...fixture.contextResponse(address),
      })
      try {
        await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
        const held = await gates.wait(GATE, undefined, uiTimeoutMs)
        assert.equal(
          fixture.boundIssueId(held.value.result),
          issue.id,
          'The held background response must refer to the same Issue'
        )
        const condition = await fixture.editIssue(control, projectId, issue.id)
        assert.equal(condition.description, LATEST_DESCRIPTION)
        await control.command('fill', COMPOSER, { value: FOLLOWUP })
        await control.command('clickWhenEnabled', `${PANE} [data-testid="send-message-button"]`)
        // Read once, without polling through the unrelated context lookup's timeout.
        assert.ok(
          (await control.command('getText', `${PANE} [data-testid="message-user"]`)).includes(
            FOLLOWUP
          ),
          'The follow-up must be visible immediately after clicking Send'
        )
        await control.command('waitFor', `${PANE} [data-testid="message-assistant"]`, {
          text: `${FOLLOWUP}_COMPLETE`,
          timeoutMs: modelResponseTimeoutMs,
        })
        assert.equal(
          (await gates.read(GATE)).deliveries,
          0,
          'The follow-up must complete while the background context read remains pending'
        )
        assert.equal(
          completedFollowups,
          1,
          'The follow-up must complete exactly once after reading the latest source details'
        )
        await gates.save(resultDir, 'follow-up-message-visibility.json', [GATE])
        await gates.release(GATE)
        await control.command('waitFor', `${PANE} [data-testid="message-user"]`, { text: FOLLOWUP })
        assert.equal(
          Number(await control.command('getElementCount', `${PANE} [data-testid="message-user"]`)),
          2,
          'The initial message and accepted follow-up must each appear exactly once'
        )
      } finally {
        await gates.reset()
      }
    },
    diagnostics() {
      return { followupRequests, completedFollowups, stage }
    },
  }
}

export function createDesktopScenario(options) {
  const projectId = 'default-work-items'
  const rpc = (control, method, params) =>
    requestExecutor(control, method, params, options.uiTimeoutMs)
  return {
    appEnvironment: {
      WEWORK_E2E_CLOUD_BACKEND_URL: '',
      VITE_WEWORK_E2E_CLOUD_BACKEND_URL: '',
      WEWORK_E2E_CLOUD_TOKEN: '',
      VITE_WEWORK_E2E_CLOUD_TOKEN: '',
    },
    ...createFollowUpVisibility(options, {
      async openConversation(control) {
        await createSingleRootLocalProject(
          control,
          options.workspacePath,
          'follow-up-message-visibility'
        )
        await selectE2EModel(control)
      },
      async bindIssue(control, address) {
        const issue = await rpc(control, 'todos.create', {
          project_id: projectId,
          todo: { title: 'Follow-up visibility fixture', description: OLD_DESCRIPTION },
        })
        await rpc(control, 'todos.bind', {
          project_id: projectId,
          item_id: issue.id,
          task: { deviceId: address.deviceId, taskId: address.taskId },
        })
        return { projectId, issue }
      },
      readAddress: address => address,
      boundIssueId: response => response.loop_item_id,
      contextResponse: address => ({
        name: 'runtime_tasks.context',
        where: [{ path: 'params.task_id', equals: address.taskId }],
      }),
      async editIssue(control, projectId, issueId) {
        const current = await rpc(control, 'todos.get', {
          project_id: projectId,
          task_id: issueId,
        })
        return rpc(control, 'todos.update', {
          project_id: projectId,
          task_id: issueId,
          todo: { version: current.version, description: LATEST_DESCRIPTION },
        })
      },
    }),
  }
}

export function createCloudFollowUpVisibility(
  options,
  { cloudEnvironment, openConversation, readAddress }
) {
  const request = (path, body, method = body ? 'POST' : 'GET') =>
    fetchJson(`${cloudEnvironment.backendUrl}/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${cloudEnvironment.authToken}`,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(options.uiTimeoutMs),
    })
  return createFollowUpVisibility(options, {
    openConversation,
    readAddress,
    async bindIssue(_control, address) {
      const workspace = await request('/v1/workspaces', { name: 'Follow-up visibility workspace' })
      const project = await request(`/v1/workspaces/${workspace.id}/projects`, {
        name: 'Follow-up visibility project',
        task_provider: 'local',
        visibility: 'private',
      })
      const issue = await request(`/v1/cloud-projects/${project.id}/loop-items`, {
        title: 'Follow-up visibility fixture',
        description: OLD_DESCRIPTION,
      })
      const binding = await request(`/v1/loop-items/${issue.id}/tasks`, {
        taskId: address.taskId,
        deviceId: address.deviceId,
        executionContext: { workspacePath: address.workspacePath },
      })
      assert.equal(binding.task_id, address.taskId)
      assert.equal(binding.device_id, address.deviceId)
      return { projectId: String(project.id), issue }
    },
    boundIssueId: response => response.loop_item?.id,
    contextResponse: address => ({
      name: 'runtime_tasks.cloud_context',
      where: [
        { path: 'params.device_id', equals: address.deviceId },
        { path: 'params.task_id', equals: address.taskId },
      ],
    }),
    async editIssue(_control, _projectId, issueId) {
      const path = `/v1/loop-items/${issueId}`
      const current = await request(path)
      return request(path, { version: current.version, description: LATEST_DESCRIPTION }, 'PATCH')
    },
  })
}
