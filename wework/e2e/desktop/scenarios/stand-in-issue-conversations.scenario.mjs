import { standInRoleFixture } from '../modules/stand-in-role-fixture.mjs'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { issueCommentFormSelector } from '../modules/issue-comment-selectors.mjs'
import { setTimeout as poll } from 'node:timers/promises'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { verifyStandInConversationAssignmentIndependence } from '../modules/stand-in-conversation-assignment-independence.mjs'
import {
  isCollaborationSubagentRequest,
  nativeSubagentCompletionPayload,
} from '../modules/subagent-request.mjs'
import { selectedToolCall } from '../modules/model-tool-calls.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { openStandInDetails, openStandInSettings } from '../modules/stand-in-profile-navigation.mjs'
import { verifyStandInRoleDeviceChange } from '../modules/stand-in-role-device-change.mjs'
import { stopProcessGroup } from '../process-lifecycle.mjs'
import {
  assistantMessage,
  createSse,
  handleModelMaintenanceRequest,
  isReplyPredictionRequest,
  mcpToolRequestEvents,
  modelMessageText,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectTool,
  toolOutputText,
} from '../modules/response-protocol.mjs'

const MARKER = `ISSUE_ROOM_${process.pid}`
const ACK = '收到，我会让子代理检查，完成后在这里回复。'
const RESULT = '检查已完成，结果已核实。'
const FOLLOWUP = '补充解释已完成，仍在同一个助理会话中。'
const REOPENED = '已重新开始处理此 Issue。'
const SUPPLEMENT = '补充信息已收到，会话历史保持连续。'
const ORDINARY_COMMENT = `${MARKER} 普通反馈，无引用也无提及。`
const SECOND_ORDINARY_COMMENT = `${MARKER} 补充普通反馈，无引用也无提及。`
const ORDINARY_RESULT = '普通 Issue 评论已接收。'
const INDEPENDENT_COMMENT = `${MARKER} 独立事项普通反馈。`
const INDEPENDENT_RESULT = '已收到独立事项普通反馈。'
const RAW_CHILD = 'ISSUE_ROOM_PRIVATE_CHILD_TRACE'
const ROLE = 'issue-room-reviewer'
const ROLE_NAME = '项目检查助理'
const ROUTINE_ROLE = 'issue-room-summary'
const ROUTINE = 'Routine administrative report'
const ROUTINE_RESULT = 'Administrative report: routine status is recorded.'
const ROUTINE_PUBLIC = 'Routine specialist summary received.'
const ACTIVE = '[data-workspace-tab-content][aria-hidden="false"]'

/** Real comments, inbox, Runtime and native subagents; only the model is scripted. */
export function createDesktopScenario({
  uiTimeoutMs,
  modelResponseTimeoutMs,
  captureScreenshot,
  resultDir,
}) {
  let cloud, user, project, settings, environment, heldChild
  let duplicateExecutor, duplicateDeviceId
  let spawned = false
  let waited = false
  let delivered = false
  let childReleased = false
  let supplementHandled = false
  let ordinaryReceived = 0
  let ordinaryInput = ''
  let independentReceived = 0
  let waitCount = 0
  let waitCallId
  let childName
  let routineTaskId, heldRoutine
  const waitOutputs = []
  const messageVisibility = []
  const reply = (response, events) => {
    const id = `${MARKER}-${Date.now()}`
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
  }
  async function request(path, body, token = cloud.authToken) {
    const response = await fetch(`${cloud.backendUrl}/api${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(uiTimeoutMs),
    })
    const text = await response.text()
    assert.ok(response.ok, `${path}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : null
  }
  async function until(load, accept, description, timeout = modelResponseTimeoutMs) {
    const deadline = Date.now() + timeout
    let latest
    while (Date.now() < deadline) {
      latest = await load()
      if (accept(latest)) return latest
      await poll(100)
    }
    assert.fail(`${description}: ${JSON.stringify(latest)}`)
  }
  const comments = issue =>
    request(`/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`)
  const mention = () => [{ type: 'user', id: String(user.id), label: user.user_name }]
  async function revealMessage(control, activity, id) {
    const selector = `${activity} [data-testid="cloud-task-activity-message-${id}"]`
    await control.command('scrollIntoViewAsUser', selector)
    const metrics = await until(
      async () =>
        JSON.parse(await control.command('getElementMetrics', selector, { value: 'includeText' })),
      rows => rows[0]?.hitTestVisible && rows[0].visibleIntersection?.height >= rows[0].height - 1,
      'The public message must actually be visible before evidence capture',
      uiTimeoutMs
    )
    await control.command('waitFor', `${selector} .task-detail-thread-message-author`, {
      text: `${user.user_name} (${ROLE_NAME})`,
      timeoutMs: uiTimeoutMs,
    })
    messageVisibility.push(metrics[0])
  }

  return {
    requiresCloudEnvironment: true,
    async prepareCloud(value) {
      cloud = value
      await request('/admin/setup-complete', {})
      user = await request('/users/me')
      const workspace = await request('/v1/workspaces', { name: MARKER })
      project = await request('/v1/cloud-projects', {
        workspace_id: workspace.id,
        name: '助理 Issue 对话验收',
        task_provider: 'local',
      })
    },
    setCloudEnvironment(value) {
      environment = value
    },
    async handleHttp(req, response, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      if (handleModelMaintenanceRequest(body, response)) return true
      if (isReplyPredictionRequest(body)) return false
      if (isCollaborationSubagentRequest(req.headers)) {
        heldChild = response
        return true
      }
      const input = JSON.stringify(body.input)
      const routineTool = (name, id, args = {}) =>
        mcpToolRequestEvents(body, {
          toolName: name,
          directToolName: `mcp__wework_stand_in__${name}`,
          argumentsValue: args,
          searchCallId: `${id}-discovery`,
          toolCallId: id,
        }).events
      const specialistInput = body.input?.some(
        item =>
          item.role === 'user' &&
          JSON.stringify(item).includes(ROUTINE) &&
          JSON.stringify(item).includes('Only provide an administrative summary')
      )
      if (specialistInput) {
        assert.equal(body.tools?.length ?? 0, 0, 'The actual specialist request must be tool-free')
        heldRoutine = response
        return true
      }
      if (
        routineTaskId &&
        input.includes('Wework delegated task result:') &&
        input.includes(routineTaskId)
      ) {
        if (!requestContainsToolOutput(body, 'routine-read')) {
          reply(response, routineTool('read_task', 'routine-read', { taskId: routineTaskId }))
        } else {
          assert.ok(
            readMcpToolOutput(body, 'routine-read').includes(ROUTINE_RESULT),
            'The root must read the real delegated result'
          )
          reply(response, [assistantMessage(ROUTINE_PUBLIC)])
        }
        return true
      }
      if (input.includes(ROUTINE)) {
        if (!requestContainsToolOutput(body, 'routine-directory')) {
          reply(response, routineTool('list_delegate_roles', 'routine-directory'))
        } else if (!requestContainsToolOutput(body, 'routine-delegate')) {
          const directory = JSON.parse(readMcpToolOutput(body, 'routine-directory')).roles
          assert.deepEqual(
            directory.map(role => role.id),
            [ROUTINE_ROLE]
          )
          reply(
            response,
            routineTool('delegate_routine_issue', 'routine-delegate', {
              roleId: ROUTINE_ROLE,
              requestId: 'routine-summary',
              operation: 'summarize',
            })
          )
        } else {
          const accepted = JSON.parse(readMcpToolOutput(body, 'routine-delegate'))
          assert.equal(accepted.accepted, true)
          routineTaskId = accepted.taskId
          reply(response, [assistantMessage('Waiting for the routine specialist result.')])
        }
        return true
      }
      if (!input.includes(MARKER)) return false
      const latestUser = (Array.isArray(body.input) ? body.input : [])
        .filter(item => item.role === 'user')
        .at(-1)
      const userInput = modelMessageText(latestUser)
      if (userInput.includes(INDEPENDENT_COMMENT)) {
        independentReceived++
        reply(response, [assistantMessage(INDEPENDENT_RESULT)])
      } else if (
        userInput.includes(ORDINARY_COMMENT) ||
        userInput.includes(SECOND_ORDINARY_COMMENT)
      ) {
        ordinaryReceived++
        ordinaryInput = userInput
        reply(response, [assistantMessage(ORDINARY_RESULT)])
      } else if (input.includes('删除会话后请继续处理')) {
        reply(response, [assistantMessage(REOPENED)])
      } else if (input.includes('automatic role flags')) {
        reply(response, [assistantMessage('已完成本次指派。')])
      } else if (!spawned) {
        spawned = true
        const acknowledgment = assistantMessage(ACK)
        acknowledgment.item.phase = 'commentary'
        reply(response, [
          acknowledgment,
          ...selectedToolCall(
            'issue-room-spawn',
            selectTool(body, 'spawn_agent', {
              task_name: 'issue_room_worker',
              message: `Perform the bounded test check and return ${RAW_CHILD}. Do not publish comments.`,
              fork_turns: 'none',
            })
          ),
        ])
      } else if (!waited) {
        const spawnOutput = toolOutputText(body, 'issue-room-spawn')
        childName = JSON.parse(spawnOutput).task_name
        assert.ok(
          childName,
          `The parent must receive a real native child task name: ${spawnOutput}`
        )
        waited = true
        waitCallId = `issue-room-wait-${++waitCount}`
        reply(
          response,
          selectedToolCall(waitCallId, selectTool(body, 'wait_agent', { timeout_ms: 60000 }))
        )
      } else if (!delivered) {
        const output = toolOutputText(body, waitCallId)
        assert.ok(output, 'Each wait must return through a real native tool call')
        waitOutputs.push(output)
        const waitedResult = JSON.parse(output)
        assert.equal(typeof waitedResult.message, 'string', `Invalid native wait: ${output}`)
        assert.equal(typeof waitedResult.timed_out, 'boolean', `Invalid native wait: ${output}`)
        const childReport = nativeSubagentCompletionPayload(body, childName)
        if (childReport === undefined) {
          waitCallId = `issue-room-wait-${++waitCount}`
          reply(
            response,
            selectedToolCall(waitCallId, selectTool(body, 'wait_agent', { timeout_ms: 60000 }))
          )
          return true
        }
        assert.equal(
          childReport,
          RAW_CHILD,
          'The native child must return its exact verified result'
        )
        assert.ok(childReleased, 'A result cannot be published before the child finishes')
        delivered = true
        reply(response, [assistantMessage(RESULT)])
      } else if (!supplementHandled) {
        supplementHandled = true
        reply(response, [assistantMessage(SUPPLEMENT)])
      } else {
        reply(response, [assistantMessage(FOLLOWUP)])
      }
      return true
    },
    async verify(control) {
      const appDevice = await environment.waitForConnectedAppDevice()
      const rpc = (method, values) => requestExecutor(control, method, values, uiTimeoutMs)
      const create = title =>
        request(`/v1/cloud-projects/${project.id}/loop-items`, {
          title,
          tags: ['room'],
          notify_assignee: false,
        })
      // Concurrent real MySQL transactions must not allocate duplicate recipient cursors.
      const concurrent = await Promise.all(
        ['并发评论一', '并发评论二'].map(title =>
          request(`/v1/cloud-projects/${project.id}/loop-items`, {
            title,
            tags: ['not-handled'],
            notify_assignee: false,
          })
        )
      )
      const inputs = await Promise.all(
        concurrent.map(issue =>
          request(`/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`, {
            body: '只验证消息投递',
            mentions: mention(),
          })
        )
      )
      const feed = await request('/v1/stand-in-issue-events?after=0')
      const observed = feed.events.filter(event =>
        inputs.some(input => input.id === event.payload.commentId)
      )
      assert.equal(observed.length, 2)
      assert.equal(new Set(observed.map(event => event.sequence)).size, 2)
      const otherDevice = (await environment.devices()).find(
        device => device.device_type === 'cloud' && device.device_id !== appDevice.device_id
      )
      assert.ok(otherDevice, 'The real cloud fixture must expose a second owned device')
      const reserve = device =>
        fetch(`${cloud.backendUrl}/api/v1/loop-items/${concurrent[0].id}/tasks`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cloud.authToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            deviceId: device.device_id,
            taskId: `${MARKER}-reserved`,
            standInConversationId: `${MARKER}-conversation`,
          }),
          signal: AbortSignal.timeout(uiTimeoutMs),
        })
      const reservations = await Promise.all([appDevice, otherDevice].map(reserve))
      const reservationResults = await Promise.all(
        reservations.map(async response => ({
          status: response.status,
          body: await response.text(),
        }))
      )
      assert.deepEqual(
        reservationResults.map(result => result.status).sort(),
        [201, 409],
        `Exactly one real device may reserve an Issue conversation: ${JSON.stringify(reservationResults)}`
      )
      const reservedBindings = await request(`/v1/loop-items/${concurrent[0].id}/tasks`)
      assert.equal(reservedBindings.length, 1)
      assert.equal(reservedBindings[0].stand_in_conversation_id, `${MARKER}-conversation`)
      // A second Runtime may share the desktop alias while owning a distinct route.
      // The remaining real mention, reply and assignment flows must use this Runtime's route.
      const duplicateIndex = environment.generatedRemoteExecutors.length
      await environment.startDuplicateAppDeviceIdentity()
      duplicateExecutor = environment.generatedRemoteExecutors[duplicateIndex]
      duplicateDeviceId = (await environment.devices()).find(
        device =>
          device.device_type === 'app' &&
          device.app_device_id === appDevice.app_device_id &&
          device.id !== appDevice.id &&
          device.status === 'online'
      )?.id
      assert.ok(duplicateDeviceId, 'The duplicate fixture must have its own device record')
      // Keep the active registration record, which remains an ambiguous alias,
      // without retaining an extra idle Executor during the scenario.
      await stopProcessGroup(duplicateExecutor)
      const initial = await rpc('runtime.stand_in.personal.get', { userId: user.id })
      settings = await rpc('runtime.stand_in.personal.save', {
        userId: user.id,
        settings: {
          ...initial,
          roles: [
            ...initial.roles,
            {
              ...standInRoleFixture(initial.executionDeviceId, ROLE),
              name: ROLE_NAME,
              enabled: true,
              manual: true,
              intakeRouted: true,
              triggerCommentId: 'saved-role-is-not-a-trigger',
              prompt: MARKER,
              routineIssueDelegationRoles: [ROUTINE_ROLE],
              collaboration: {
                enabled: true,
                allProjects: false,
                projects: [{ id: String(project.id), store: 'cloud' }],
                excludedProjects: [],
                tags: ['room'],
                policy: { automatic: true, askBeforeAct: false, immediate: true },
              },
            },
            {
              ...standInRoleFixture(initial.executionDeviceId, ROUTINE_ROLE),
              name: 'Summary specialist',
              enabled: true,
              prompt: 'Administrative summaries',
            },
          ],
        },
      })
      const issue = await create(`${MARKER}：同一事项持续协作`)
      const savedRole = settings.roles.find(role => role.id === ROLE)
      console.info(
        '[stand-in-mention-preconditions]',
        JSON.stringify({
          issue: { id: issue.id, tags: issue.tags, created_at: issue.created_at },
          executionDeviceId: settings.executionDeviceId,
          lifecycle: settings.lifecycle,
          role: savedRole && {
            id: savedRole.id,
            enabled: savedRole.enabled,
            enabledAfter: savedRole.enabledAfter,
            projectBoundaries: savedRole.projectBoundaries,
            collaboration: savedRole.collaboration,
          },
        })
      )
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${issue.id}`,
      })
      const activity = `${ACTIVE} [data-testid="cloud-task-activity-${issue.id}"]`
      const form = `${ACTIVE} ${issueCommentFormSelector(issue.id)}`
      const editor = `${form} [data-testid="cloud-task-activity-composer"]`
      await control.command('waitFor', editor)
      await control.command('fill', editor, {
        value: `[$@${user.user_name}](wework-member://${user.id}) ${MARKER} 请启动子代理检查，完成后告诉我结果。`,
      })
      const dismiss = '[data-testid="task-comment-form-assignee-dismiss"]'
      if (Number(await control.command('getElementCount', dismiss)) > 0)
        await control.command('click', dismiss)
      await captureScreenshot(control, 'issue-room-01-self-mention.png')
      await control.command('clickWhenEnabled', `${form} [data-testid="send-message-button"]`)
      const accepted = await until(
        () => comments(issue),
        rows => rows.some(row => row.body === ACK),
        'The Issue did not receive the public acknowledgment'
      )
      const acknowledgment = accepted.find(row => row.body === ACK)
      await control.command('waitFor', activity, { text: ACK })
      await revealMessage(control, activity, acknowledgment.id)
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            `${activity} [data-testid="cloud-task-activity-execution-badge-${acknowledgment.id}"]`
          )
        ),
        0,
        'A delivered acknowledgment is not a completed execution'
      )
      await captureScreenshot(control, 'issue-room-02-acknowledged.png')
      assert.equal(
        (await request(`/v1/loop-items/${issue.id}`)).assignee_user_id,
        issue.assignee_user_id,
        'Mentioning myself must not change the Issue assignment'
      )
      const notices = await request('/v1/wework-notifications')
      assert.ok(
        !notices.items.some(
          notice => notice.kind === 'mention' && notice.payload.itemId === issue.id
        ),
        'Self mentions must not create a human reminder'
      )
      await until(async () => Boolean(heldChild), Boolean, 'The native child did not start')
      // The shared composer remains usable while the real native child is in flight.
      await control.command(
        'click',
        `${activity} [data-testid="cloud-task-activity-reply-toggle-${acknowledgment.id}"]`
      )
      await control.command('waitFor', '[data-testid="issue-reply-composer"]')
      await control.command('fill', editor, { value: '补充信息：只检查，不要执行外部操作。' })
      await control.command(
        'waitFor',
        `${form} [data-testid="send-message-button"]:not([disabled])`
      )
      await captureScreenshot(control, 'issue-room-03-child-running-composer-ready.png')
      await control.command('clickWhenEnabled', `${form} [data-testid="send-message-button"]`)
      await until(
        () => comments(issue),
        rows => rows.some(row => row.body.includes('补充信息：只检查')),
        'A follow-up must persist while the child is still running'
      )
      assert.ok(
        heldChild && !childReleased,
        'The child must still be running when the follow-up is accepted'
      )
      await control.command('click', '[data-testid="cloud-todo-detail-close"]')
      const observedRead = await request(`/v1/loop-items/${issue.id}/read`, {})
      assert.equal((await request(`/v1/loop-items/${issue.id}`)).is_unread, false)
      childReleased = true
      reply(heldChild, [assistantMessage(RAW_CHILD)])
      heldChild = null
      const completed = await until(
        () => comments(issue),
        rows => rows.some(row => row.body === RESULT),
        'The verified result did not return as a second comment'
      )
      assert.equal(completed.filter(row => row.body === ACK).length, 1)
      assert.equal(completed.filter(row => row.body === RESULT).length, 1)
      assert.ok(
        completed.find(row => row.body === RESULT).sequence_number > acknowledgment.sequence_number
      )
      assert.ok(
        !JSON.stringify(completed).includes(RAW_CHILD),
        'Raw child output must remain private'
      )
      const delayedRead = await request(`/v1/loop-items/${issue.id}/read`, {
        content_revision: observedRead.content_revision,
        activity_sequence: observedRead.activity_read_sequence ?? 0,
      })
      assert.equal(
        delayedRead.is_unread,
        true,
        'A delayed read may acknowledge only observed content'
      )
      assert.equal(
        (await request(`/v1/loop-items/${issue.id}`)).is_unread,
        true,
        'A public stand-in result must make an already-read Issue unread again'
      )
      await control.command('openWeworkScheme', 'body', {
        value: `wework://boards/${project.id}/issues/${issue.id}`,
      })
      await control.command('waitFor', activity, { text: RESULT })
      await revealMessage(control, activity, completed.find(row => row.body === RESULT).id)
      await captureScreenshot(control, 'issue-room-04-result-separate-message.png')
      const bindings = await request(`/v1/loop-items/${issue.id}/tasks`)
      assert.equal(bindings.length, 1)
      assert.equal(bindings[0].device_id, appDevice.execution_target_id)
      const taskId = bindings[0].task_id
      const first = await until(
        () => rpc('runtime.tasks.get', { taskId }),
        value => value.task?.status === 'done' && value.task.running !== true,
        'The Issue conversation did not settle'
      )
      await until(
        () => comments(issue),
        rows => rows.some(row => row.body === SUPPLEMENT),
        'The queued follow-up was not handled after child completion'
      )
      await until(
        () => rpc('runtime.tasks.get', { taskId }),
        value => value.task?.status === 'done' && value.task.running !== true,
        'The follow-up did not settle'
      )
      assert.ok(first.task.threadId, 'The first conversation must have a real native thread')
      const permissionLog = await readFile(join(resultDir, 'executor.log'), 'utf8')
      assert.ok(
        permissionLog
          .split('\n')
          .some(
            line =>
              line.includes('codex source sandbox applied ') &&
              line.includes(` thread_id=${first.task.threadId} `) &&
              line.includes(String.raw`\"id\":\"wework-source-project\"`) &&
              line.includes(String.raw`\"networkAccess\":true`) &&
              line.includes(String.raw`reviewer="\"auto_review\""`)
          ),
        'The actual Issue thread must use the network-enabled workspace profile with native AI review'
      )
      await control.command(
        'click',
        `${activity} [data-testid="cloud-task-activity-reply-toggle-${completed.find(row => row.body === RESULT).id}"]`
      )
      await control.command('fill', editor, { value: '请补充解释，不需要再 @。' })
      await control.command('clickWhenEnabled', `${form} [data-testid="send-message-button"]`)
      await until(
        () => comments(issue),
        rows => rows.some(row => row.body === FOLLOWUP),
        'Reply without another @ did not continue the stand-in'
      )
      await control.command('waitFor', activity, { text: FOLLOWUP })
      const finalRows = await comments(issue)
      await revealMessage(control, activity, finalRows.find(row => row.body === FOLLOWUP).id)
      await captureScreenshot(control, 'issue-room-05-reply-without-mention.png')
      const after = await until(
        () => rpc('runtime.tasks.get', { taskId }),
        value => value.task?.status === 'done' && value.task.running !== true,
        'The final reply must settle before fixture cleanup'
      )
      assert.equal(
        after.task.threadId,
        first.task.threadId,
        'A follow-up must retain native history'
      )
      assert.equal((await request(`/v1/loop-items/${issue.id}/tasks`)).length, 1)

      // Switch on ordinary comment intake through the real persisted role configuration.
      // Publish immediately after enabling to exercise activation and consumer catch-up.
      const participant = await request('/admin/users', {
        user_name: `issue-feedback-participant-${process.pid}`,
        password: 'issue-feedback-e2e-only',
        role: 'user',
        auth_source: 'password',
      })
      const participantSession = await request('/auth/login', {
        user_name: participant.user_name,
        password: 'issue-feedback-e2e-only',
      })
      assert.ok(participantSession.access_token)
      const independent = await request('/v1/personal-issues', {
        title: `${MARKER} 独立事项反馈`,
        participants: [participant.id],
      })
      assert.equal(independent.assignee_id, null)
      const beforeComments = await rpc('runtime.stand_in.personal.get', { userId: user.id })
      const mode = await rpc('runtime.stand_in.personal.save', {
        userId: user.id,
        settings: {
          ...beforeComments,
          roles: beforeComments.roles.map(role =>
            role.id === ROLE
              ? {
                  ...role,
                  collaboration: {
                    ...role.collaboration,
                    projectCommentMode: 'all',
                    includeIndependentIssues: true,
                    independentTrigger: 'mention',
                    independentCommentMode: 'all',
                    tagFilters: { ...role.collaboration.tagFilters, independent: [] },
                    policy: { ...role.collaboration.policy, immediate: false },
                  },
                }
              : role
          ),
        },
      })
      assert.equal(
        mode.roles.find(role => role.id === ROLE).collaboration.projectCommentMode,
        'all'
      )
      assert.equal(mode.roles.find(role => role.id === ROLE).collaboration.policy.immediate, false)
      assert.equal(
        mode.roles.find(role => role.id === ROLE).collaboration.independentTrigger,
        'mention'
      )
      assert.equal(
        mode.roles.find(role => role.id === ROLE).collaboration.independentCommentMode,
        'all'
      )
      const independentPath = `/v1/personal-issues/${independent.id}/comments`
      const independentComment = await request(
        independentPath,
        { body: INDEPENDENT_COMMENT },
        participantSession.access_token
      )
      assert.ok(independentComment.id)
      const independentComments = await request(independentPath)
      assert.equal(
        independentComments.find(comment => comment.id === independentComment.id)?.author_id,
        participant.id
      )
      const ordinaryComments = await Promise.all(
        [ORDINARY_COMMENT, SECOND_ORDINARY_COMMENT].map(body =>
          request(`/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`, {
            body,
          })
        )
      )
      for (const ordinary of ordinaryComments) {
        assert.equal(ordinary.mentions?.length ?? 0, 0)
        assert.ok(
          !ordinary.reply_to_comment_id,
          'Ordinary intake must not rely on a reply or mention'
        )
      }
      await until(
        () => comments(issue),
        rows => rows.some(row => row.body === ORDINARY_RESULT),
        'The subscribed ordinary comment did not reach the assistant'
      )
      const followed = await until(
        () => rpc('runtime.tasks.get', { taskId }),
        value => value.task?.status === 'done' && value.task.running !== true,
        'The ordinary comment did not finish in the existing conversation'
      )
      assert.equal(followed.task.threadId, first.task.threadId)
      assert.equal(ordinaryReceived, 1)
      assert.ok(ordinaryInput.includes(ORDINARY_COMMENT))
      assert.ok(
        ordinaryInput.includes(SECOND_ORDINARY_COMMENT),
        'The same turn must contain both ordinary comments'
      )
      assert.equal((await request(`/v1/loop-items/${issue.id}/tasks`)).length, 1)
      const independentTaskFor = async () => {
        const result = await rpc('runtime.tasks.list', { preferCached: true })
        return result.workspaces
          .flatMap(workspace => workspace.tasks)
          .find(task => task.runtimeHandle?.origin?.loopItemId === independent.id)
      }
      const independentTask = await until(
        independentTaskFor,
        task => {
          assert.notEqual(task?.status, 'failed', 'Independent comment must reach native execution')
          return independentReceived === 1 && task?.status === 'done' && task.running !== true
        },
        'The invited participant ordinary comment must complete a private native conversation'
      )
      assert.ok(independentTask.threadId)
      const independentOrigin = independentTask.runtimeHandle.origin
      assert.equal(independentOrigin.standInId, ROLE)
      assert.equal(independentOrigin.projectStore, 'independent')
      assert.equal(independentOrigin.feedbackScope, 'independent_all')
      assert.equal(independentOrigin.trigger, 'comment')
      assert.equal(independentOrigin.triggerCommentId, independentComment.id)
      assert.equal(independentOrigin.publicConversation, false)
      assert.equal(independentOrigin.assignmentId, null)
      assert.equal(independentOrigin.cloudProjectId, null)
      assert.deepEqual(
        (await request(independentPath)).map(comment => comment.id),
        [independentComment.id]
      )
      const currentComments = await rpc('runtime.stand_in.personal.get', { userId: user.id })
      await rpc('runtime.stand_in.personal.save', {
        userId: user.id,
        settings: {
          ...currentComments,
          roles: currentComments.roles.map(role =>
            role.id === ROLE ? beforeComments.roles.find(row => row.id === ROLE) : role
          ),
        },
      })
      assert.equal((await rpc('runtime.tasks.archive', { taskId })).accepted, true)
      const deleted = await rpc('runtime.archived_conversations.delete', { taskId })
      assert.equal(deleted.deleted, true)
      assert.equal((await rpc('runtime.tasks.get', { taskId })).code, 'task_not_found')
      await request(`/v1/cloud-projects/${project.id}/loop-items/${issue.id}/activity-comments`, {
        body: `${MARKER} 删除会话后请继续处理。`,
        mentions: mention(),
      })
      const reopened = await until(
        () => rpc('runtime.tasks.get', { taskId }),
        value => value.task?.status === 'done' && value.task.threadId !== first.task.threadId,
        'A new mention must create a new native thread after deletion'
      )
      assert.ok(reopened.task.threadId)
      const reopenedComments = await until(
        () => comments(issue),
        rows => rows.filter(row => row.body === REOPENED).length === 1,
        'The new conversation must publish exactly one new reply'
      )
      assert.equal(reopenedComments.filter(row => row.body === FOLLOWUP).length, 1)
      const newReply = reopenedComments.find(row => row.body === REOPENED)
      await control.command(
        'waitFor',
        `${activity} [data-testid="cloud-task-activity-message-${newReply.id}"]`
      )
      await revealMessage(control, activity, newReply.id)
      await captureScreenshot(control, 'issue-room-06-new-mention-after-deletion.png')
      const reopenedBindings = await request(`/v1/loop-items/${issue.id}/tasks`)
      assert.equal(reopenedBindings.length, 1)
      assert.equal(
        reopenedBindings[0].task_id,
        taskId,
        'The canonical reservation must remain unique'
      )

      const assigned = await request(`/v1/cloud-projects/${project.id}/loop-items`, {
        title: `${MARKER} automatic role flags`,
        tags: ['room'],
        assignee_user_id: user.id,
      })
      const assignedBindings = await until(
        () => request(`/v1/loop-items/${assigned.id}/tasks`),
        rows => rows.length === 1,
        'The eligible automatic assignment must dispatch'
      )
      const assignmentTask = assignedBindings[0].task_id
      assert.equal(assignedBindings[0].device_id, appDevice.execution_target_id)
      await until(
        () => rpc('runtime.tasks.get', { taskId: assignmentTask }),
        value => value.task?.status === 'done',
        'The automatic assignment must finish with real native execution'
      )
      const transcript = await rpc('runtime.tasks.transcript', { taskId: assignmentTask, limit: 1 })
      assert.equal(
        transcript.origin.trigger,
        'assignment',
        'Saved manual flags must not mint manual authority'
      )
      assert.equal(transcript.origin.triggerCommentId, null)

      const routine = await request(`/v1/cloud-projects/${project.id}/loop-items`, {
        title: `${MARKER} ${ROUTINE}`,
        tags: ['room'],
        assignee_user_id: user.id,
      })
      const routineBinding = await until(
        () => request(`/v1/loop-items/${routine.id}/tasks`),
        rows => rows.length === 1,
        'The routine Issue must dispatch'
      )
      const routineParent = routineBinding[0].task_id
      await until(
        () => Promise.resolve(Boolean(heldRoutine && routineTaskId)),
        Boolean,
        'The actual routine specialist must start without human approval'
      )
      const branchBefore = await rpc('runtime.stand_in.role_task.branches', {
        userId: user.id,
        taskId: routineParent,
      })
      const routineBranch = branchBefore.items.find(row => row.taskId === routineTaskId)
      assert.ok(routineBranch, 'The branch must belong to the original Issue conversation')
      reply(heldRoutine, [assistantMessage(ROUTINE_RESULT)])
      heldRoutine = null
      const routineComments = await until(
        () => comments(routine),
        rows => rows.some(row => row.body === ROUTINE_PUBLIC),
        'The routine specialist result must be returned to the Issue'
      )
      assert.ok(
        routineComments.every(row => !row.body.includes(ROUTINE_RESULT)),
        'The raw specialist result must stay private'
      )
      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('clickWhenEnabled', `[data-testid="stand-in-overview-role-${ROLE}"]`)
      await openStandInDetails(control)
      await control.command(
        'clickWhenEnabled',
        `[data-testid="stand-in-details-task-${routineParent}"]`
      )
      const delegatedGroup = `[data-testid="stand-in-issue-delegated-work"] [data-delegation-root=${JSON.stringify(routineBranch.root)}]`
      await control.command(
        'clickWhenEnabled',
        `${delegatedGroup} [data-testid="stand-in-delegated-work-toggle"]`
      )
      await control.command(
        'waitFor',
        `${delegatedGroup} [data-testid="stand-in-delegated-work-branch-${routineTaskId}"]`,
        {
          visible: true,
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('click', '[data-testid="stand-in-details-back"]')
      await control.command('click', '[data-testid="stand-in-details-open"]')
      const beforeIndependence = await rpc('runtime.stand_in.personal.get', { userId: user.id })
      await verifyStandInConversationAssignmentIndependence({
        control,
        cloud,
        user,
        project,
        roleId: ROLE,
        issue: assigned,
        taskId: assignmentTask,
        deviceId: assignedBindings[0].device_id,
        marker: MARKER,
        rpc,
        request,
        until,
        timeoutMs: uiTimeoutMs,
      })
      const afterIndependence = await rpc('runtime.stand_in.personal.get', { userId: user.id })
      await rpc('runtime.stand_in.personal.save', {
        userId: user.id,
        settings: {
          ...afterIndependence,
          roles: afterIndependence.roles.map(role =>
            role.id === ROLE ? beforeIndependence.roles.find(row => row.id === ROLE) : role
          ),
        },
      })
      await verifyStandInRoleDeviceChange({
        control,
        environment,
        request,
        rpc,
        until,
        user,
        project,
        roleId: ROLE,
        marker: MARKER,
        existingIssue: assigned,
        existingTask: assignmentTask,
        resultText: FOLLOWUP,
        existingResultText: '已完成本次指派。',
      })
      settings = await rpc('runtime.stand_in.personal.get', { userId: user.id })
      const previousGrants = settings.primary?.routineIssueDelegationRoles ?? []
      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-open"]')
      await openStandInSettings(control)
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-execution-toggle"]')
      const grant = `[data-testid="stand-in-routine-delegate-${ROUTINE_ROLE}"]`
      await control.command('waitFor', `${grant}[aria-checked="false"]`, { visible: true })
      await control.command('clickWhenEnabled', grant)
      await control.command('waitFor', `${grant}[aria-checked="true"]`, { visible: true })
      await control.command('clickWhenEnabled', '[data-testid="stand-in-primary-save"]')
      settings = await until(
        () => rpc('runtime.stand_in.personal.get', { userId: user.id }),
        saved => saved.primary?.routineIssueDelegationRoles?.includes(ROUTINE_ROLE),
        'The primary assistant must persist its explicitly selected specialist grant',
        uiTimeoutMs
      )
      assert.deepEqual(settings.primary.routineIssueDelegationRoles, [
        ...previousGrants,
        ROUTINE_ROLE,
      ])
      await rpc('runtime.stand_in.personal.save', {
        userId: user.id,
        settings: {
          ...settings,
          primary: { ...settings.primary, routineIssueDelegationRoles: previousGrants },
          roles: settings.roles.filter(role => role.id !== ROLE && role.id !== ROUTINE_ROLE),
        },
      })
    },
    async cleanup() {
      heldChild?.destroy()
      heldChild = null
      heldRoutine?.destroy()
      heldRoutine = null
      if (duplicateExecutor) await stopProcessGroup(duplicateExecutor)
      if (duplicateDeviceId) {
        const response = await fetch(
          `${cloud.backendUrl}/api/devices/records/${duplicateDeviceId}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${cloud.authToken}` },
            signal: AbortSignal.timeout(uiTimeoutMs),
          }
        )
        assert.equal(response.ok, true, 'The isolated duplicate device fixture must be removed')
        duplicateDeviceId = undefined
      }
    },
    diagnostics() {
      return {
        projectId: project?.id,
        spawned,
        waited,
        delivered,
        childReleased,
        independentReceived,
        waitOutputs,
        messageVisibility,
      }
    },
  }
}
