import assert from 'node:assert/strict'
import { createCloudTeamMemberStory } from '../modules/cloud-team-member-devices.mjs'
import { openStandInManualCreate } from '../modules/stand-in-profile-navigation.mjs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withCloudRuntimeRequest } from '../modules/cloud-runtime-request.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { readMcpToolOutput } from '../modules/mcp-tool-results.mjs'
import { CLOUD_DEVICE_ID, fetchJson, waitForLogPattern } from '../modules/shared.mjs'
import { storyUntil } from '../modules/stand-in-source-story-evidence.mjs'
import {
  createReciprocalDelegation,
  runReciprocalDelegation,
} from '../modules/stand-in-reciprocal-delegation.mjs'
import { standInTaskFollowup } from '../modules/stand-in-task-followup.mjs'
import {
  assistantMessage,
  createSse,
  delegatedTaskResultEvents,
  handleEmptyReplyPrediction,
  handleModelMaintenanceRequest,
  mcpToolRequestEvents,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const TEAM_NAME = '异地发布验收'
const TEAM_REQUEST = '请组内发布工程验收周五上线计划。'
const TEAM_BRIEF = '核对周五的发布编号并回传。'
const TEAM_RESULT = '本次发布编号为 T-715。'
const TEAM_QUEUED = '团队任务等待云设备上线。'
const TEAM_RESTART_WORK = [
  {
    request: '团队重启验收：先安排保留执行槽位。',
    brief: '占用团队重启验收槽位。',
    accepted: '团队占位任务已接收。',
    result: '团队占位已结束。',
  },
  {
    request: '团队重启验收：排队校对交付编号。',
    brief: '校对团队重启验收交付编号。',
    accepted: '团队校对已接收。',
    result: '团队重启验收交付编号为 T-716。',
  },
]
const REQUEST = '请交给跨设备发布工程，核实周五的发布窗口。'
const BRIEF = '核实周五发布窗口，并回报环境及可用时间。'
const QUEUED = '跨设备发布工程的任务已排队，设备上线后自动开始。'
const RESULT = '周五下午发布窗口可用。'
const FINAL = '跨设备发布工程已确认，周五下午可以发布。'
const testId = id => `[data-testid=${JSON.stringify(id)}]`
const ROOT = testId('stand-in-overview')
const PRIMARY = `${ROOT} ${testId('stand-in-primary-open')}`
const CHAT = `${ROOT} ${testId('stand-in-conversation')}`
const CARD = `${CHAT} ${testId('stand-in-delegated-work')}`
const TOGGLE = `${CARD} [data-testid="stand-in-delegated-work-toggle"]`
const ROW = `${CARD} ${testId('stand-in-delegated-work-open')}`
const CANCEL_REQUEST = '请交给跨设备发布工程，核对下周一的发布窗口。'
const CANCEL_BRIEF = '核对下周一的独立排期。'
const DEPENDENCY_REQUEST = '先准备一份记录，再复核其内容，并将复核意见交回原任务。'
const DEPENDENCY_WORK = [
  { title: '准备记录', message: '整理一份记录供复核。' },
  { title: '复核记录', message: '使用已有记录核对所缺内容。' },
]
const PREREQUISITE_RESULT = '记录已就绪。'
const DEPENDENCY_FINAL = '复核完成，请补充结论。'
const REWORK_BRIEF = '请在原任务中补齐结论。'
const REWORK_RESULT = '结论已写入原记录。'
const REWORK_FINAL = '原任务已按复核意见完成。'

export function createDesktopScenario({
  captureScreenshot,
  modelResponseTimeoutMs,
  resultDir,
  uiTimeoutMs,
  workbenchReadyTimeoutMs,
}) {
  const cloudTeam = createCloudTeamMemberStory()
  const reciprocal = createReciprocalDelegation(RESULT, FINAL)
  let localDeviceId
  const localFollowup = standInTaskFollowup({
    name: 'local',
    deviceId: () => localDeviceId,
    first: '在本机执行 pwd，告诉我工作目录。',
    next: '请在本机原任务继续执行 ls。',
    matchDelivery: (latest, taskId) =>
      latest.includes('Wework delegated task result:') &&
      latest.includes('taskId=' + taskId + ', status=done,'),
    verifyReceipt: receipt => assert.equal(receipt.success, true),
    reportDelivery: body => delegatedTaskResultEvents(body, { matchCompletedTurn: true }),
  })
  const remoteFollowup = standInTaskFollowup({
    name: 'remote',
    deviceId: () => CLOUD_DEVICE_ID,
    first: '在云机器上执行 pwd，告诉我工作目录。',
    next: '再帮我执行下 ls。',
    matchDelivery: (latest, taskId) =>
      latest.includes('An assistant task on the selected device has finished.') &&
      latest.includes(taskId),
    verifyReceipt: receipt => assert.ok(receipt.conversationId),
    verifyDelivery: (latest, result) => assert.ok(latest.includes(result)),
    verifySourceContext: body =>
      assert.ok(JSON.stringify(body).includes('continues the exact worker taskId')),
    verifyInitialTask: task =>
      assert.ok(
        ['user', 'group', 'public'].includes(task.runtimeHandle.modelSelection?.modelType),
        'A cloud model must win when the cloud Executor also has a native model'
      ),
  })
  let cloud
  let roleId
  let taskId
  let teamChildId
  let queuedTeamBranch
  let teamWorkerTurns = 0
  let teamDeliveries = 0
  const teamRestartIds = new Map()
  const teamRestartModelCalls = [0, 0]
  let teamRestartDeliveries = 0
  const releaseTeamSlot = Promise.withResolvers()
  let workerTurns = 0
  let deliveries = 0
  let sequence = 0
  const dependencies = []
  const dependencyRuns = [0, 0]
  let reworkRuns = 0
  const releaseReview = Promise.withResolvers()
  const work = Promise.withResolvers()
  const reply = (response, events) => {
    const id = `cross-device-role-${++sequence}`
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
  }

  return {
    requiresCloudEnvironment: true,
    requiresNativeCloudAuthorization: true,
    setCloudEnvironment(environment) {
      cloud = environment
    },
    cleanup() {
      work.resolve()
      releaseReview.resolve()
      releaseTeamSlot.resolve()
      reciprocal.release()
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname)) {
        return false
      }
      const body = await readRequestBody(request)
      if (
        handleModelMaintenanceRequest(body, response) ||
        handleEmptyReplyPrediction(body, response)
      ) {
        return true
      }
      const input = Array.isArray(body.input) ? body.input : []
      const latest = JSON.stringify(input.filter(item => item.role === 'user').at(-1) ?? '')
      const followupEvents = localFollowup.model(body, latest) ?? remoteFollowup.model(body, latest)
      if (followupEvents) {
        reply(response, followupEvents)
        return true
      }
      const cloudTeamEvents = cloudTeam.model(body, latest)
      if (cloudTeamEvents) {
        reply(response, cloudTeamEvents)
        return true
      }
      for (const [index, work] of TEAM_RESTART_WORK.entries()) {
        if (latest.includes(work.request)) {
          const id = `team-cloud-restart-${index}`
          if (requestContainsToolOutput(body, id)) {
            const receipt = JSON.parse(readMcpToolOutput(body, id))
            assert.equal(receipt.deviceId, CLOUD_DEVICE_ID)
            assert.ok(receipt.taskId)
            teamRestartIds.set(index, receipt.taskId)
            reply(response, [assistantMessage(work.accepted)])
          } else {
            reply(
              response,
              mcpToolRequestEvents(body, {
                toolName: 'delegate_role_task',
                directToolName: 'mcp__wework_stand_in__delegate_role_task',
                argumentsValue: { roleId, requestId: id, title: work.brief, message: work.brief },
                toolCallId: id,
                searchCallId: `${id}-search`,
              }).events
            )
          }
          return true
        }
        if (
          latest.includes('A specialist task on another device has finished.') &&
          teamRestartIds.has(index) &&
          latest.includes(teamRestartIds.get(index))
        ) {
          if (index === 1) {
            assert.ok(latest.includes(work.result))
            teamRestartDeliveries += 1
          }
          reply(response, [assistantMessage(index === 1 ? work.result : '团队占位任务已处理。')])
          return true
        }
        if (latest.includes(work.brief)) {
          assert.ok(JSON.stringify(input).includes(dirname(cloud.remoteCodexHome)))
          teamRestartModelCalls[index] += 1
          if (index === 0 && teamRestartModelCalls[0] === 1) await releaseTeamSlot.promise
          if (!response.destroyed) reply(response, [assistantMessage(work.result)])
          return true
        }
      }
      if (latest.includes(TEAM_REQUEST)) {
        const id = 'team-cloud-review'
        if (requestContainsToolOutput(body, id)) {
          const receipt = JSON.parse(readMcpToolOutput(body, id))
          assert.equal(receipt.status, 'waiting_for_device')
          assert.equal(receipt.deviceId, CLOUD_DEVICE_ID)
          teamChildId = receipt.taskId
          assert.ok(teamChildId)
          reply(response, [assistantMessage(TEAM_QUEUED)])
        } else {
          reply(
            response,
            mcpToolRequestEvents(body, {
              toolName: 'delegate_role_task',
              directToolName: 'mcp__wework_stand_in__delegate_role_task',
              argumentsValue: { roleId, requestId: id, title: TEAM_NAME, message: TEAM_BRIEF },
              toolCallId: id,
              searchCallId: id + '-search',
            }).events
          )
        }
        return true
      }
      if (
        latest.includes('A specialist task on another device has finished.') &&
        latest.includes(TEAM_RESULT)
      ) {
        assert.ok(latest.includes(teamChildId))
        teamDeliveries += 1
        reply(response, [assistantMessage(TEAM_RESULT)])
        return true
      }
      if (latest.includes(TEAM_BRIEF)) {
        assert.ok(JSON.stringify(input).includes(dirname(cloud.remoteCodexHome)))
        teamWorkerTurns += 1
        reply(response, [assistantMessage(TEAM_RESULT)])
        return true
      }
      const reciprocalEvents = await reciprocal.handleModel(body, latest)
      if (reciprocalEvents) {
        reply(response, reciprocalEvents)
        return true
      }
      assert.ok(!latest.includes(CANCEL_BRIEF), 'The cancelled offline task must never start')
      if (latest.includes('A specialist task on another device has finished.')) {
        if (latest.includes(DEPENDENCY_WORK[1].title)) {
          assert.ok(latest.includes(DEPENDENCY_FINAL))
          assert.ok(latest.includes(dependencies[1]), 'The remote review must identify its task')
          const id = 'remote-record-rework'
          if (!requestContainsToolOutput(body, id)) {
            const { events } = mcpToolRequestEvents(body, {
              toolName: 'delegate_role_task',
              directToolName: 'mcp__wework_stand_in__delegate_role_task',
              argumentsValue: {
                roleId,
                taskId: dependencies[0],
                requestId: id,
                message: REWORK_BRIEF,
                dependsOn: [dependencies[1]],
              },
              searchCallId: `${id}-search`,
              toolCallId: id,
            })
            reply(response, events)
            return true
          }
          const dispatch = JSON.parse(readMcpToolOutput(body, id))
          assert.equal(dispatch.accepted, true)
          assert.equal(dispatch.taskId, dependencies[0])
          assert.equal(dispatch.deviceId, CLOUD_DEVICE_ID)
          reply(response, [assistantMessage(DEPENDENCY_FINAL)])
          return true
        }
        if (latest.includes(DEPENDENCY_WORK[0].title)) {
          assert.ok(latest.includes(dependencies[0]))
          reply(response, latest.includes(REWORK_RESULT) ? [assistantMessage(REWORK_FINAL)] : [])
          return true
        }
        assert.ok(latest.includes(RESULT), 'A recorded conclusion must reach the original turn')
        deliveries++
        reply(response, [assistantMessage(FINAL)])
        return true
      }
      if (latest.includes(REWORK_BRIEF)) {
        assert.ok(latest.includes(DEPENDENCY_FINAL), 'Rework must receive the review conclusion')
        reworkRuns++
        reply(response, [assistantMessage(REWORK_RESULT)])
        return true
      }
      if (latest.includes(BRIEF)) {
        assert.ok(
          JSON.stringify(input).includes(dirname(cloud.remoteCodexHome)),
          'The role must execute in the configured cloud Executor home'
        )
        if (reciprocal.isInitialRequest(body)) workerTurns++
        await work.promise
        reply(response, reciprocal.delegate(body))
        return true
      }
      for (const [index, item] of DEPENDENCY_WORK.entries()) {
        if (!latest.includes(item.message)) continue
        dependencyRuns[index]++
        if (index === 0 && dependencyRuns[index] === 1) {
          const id = `cross-device-error-${++sequence}`
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          response.end(
            createSse([
              responseCreated(id),
              {
                type: 'response.failed',
                response: {
                  id,
                  status: 'failed',
                  error: {
                    code: 'invalid_prompt',
                    message: 'The model rejected the first execution attempt.',
                  },
                },
              },
            ])
          )
        } else if (index === 0) {
          reply(response, [assistantMessage(PREREQUISITE_RESULT)])
        } else {
          assert.ok(
            latest.includes(PREREQUISITE_RESULT),
            'The remote dependent needs the actual recorded result'
          )
          await releaseReview.promise
          if (!response.destroyed) reply(response, [assistantMessage(DEPENDENCY_FINAL)])
        }
        return true
      }
      if (latest.includes(DEPENDENCY_REQUEST)) {
        for (const [index, item] of DEPENDENCY_WORK.entries()) {
          const id = `remote-dependency-${index}`
          if (!requestContainsToolOutput(body, id)) {
            const { events } = mcpToolRequestEvents(body, {
              toolName: 'delegate_role_task',
              directToolName: 'mcp__wework_stand_in__delegate_role_task',
              argumentsValue: {
                roleId,
                requestId: id,
                ...item,
                ...(index ? { dependsOn: [dependencies[0]] } : {}),
              },
              searchCallId: `${id}-search`,
              toolCallId: id,
            })
            reply(response, events)
            return true
          }
          const dispatch = JSON.parse(readMcpToolOutput(body, id))
          assert.equal(dispatch.accepted, true)
          assert.equal(dispatch.deviceId, CLOUD_DEVICE_ID)
          if (index) assert.equal(dispatch.status, 'waiting_for_dependencies')
          dependencies[index] = dispatch.taskId
        }
        reply(response, [assistantMessage('已安排准备与复核。')])
        return true
      }
      const cancellationStory = latest.includes(CANCEL_REQUEST)
      if (!latest.includes(REQUEST) && !cancellationStory) return false
      const prefix = cancellationStory ? 'cancel-specialist' : 'remote-specialist'
      const dispatchCall = `${prefix}-dispatch`
      const directoryCall = `${prefix}-directory`
      if (requestContainsToolOutput(body, dispatchCall)) {
        const dispatch = JSON.parse(readMcpToolOutput(body, dispatchCall))
        assert.equal(dispatch.accepted, true)
        assert.equal(dispatch.status, 'waiting_for_device')
        assert.equal(dispatch.deviceId, CLOUD_DEVICE_ID)
        taskId = dispatch.taskId
        reply(response, [assistantMessage(QUEUED)])
        return true
      }
      const directoryReady = requestContainsToolOutput(body, directoryCall)
      if (directoryReady) {
        const { roles } = JSON.parse(readMcpToolOutput(body, directoryCall))
        assert.ok(roles.some(role => role.id === roleId && role.deviceId === CLOUD_DEVICE_ID))
      }
      const toolName = directoryReady ? 'delegate_role_task' : 'list_delegate_roles'
      const callId = directoryReady ? dispatchCall : directoryCall
      const { events } = mcpToolRequestEvents(body, {
        toolName,
        directToolName: `mcp__wework_stand_in__${toolName}`,
        argumentsValue: directoryReady
          ? cancellationStory
            ? {
                roleId,
                requestId: 'monday-window',
                title: '核对下周一发布窗口',
                message: CANCEL_BRIEF,
              }
            : { roleId, requestId: 'launch-window', title: '核实周五发布窗口', message: BRIEF }
          : {},
        searchCallId: `${callId}-search`,
        toolCallId: callId,
      })
      reply(response, events)
      return true
    },
    async verify(control) {
      const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      let card = CARD
      let toggle = TOGGLE
      let row = ROW
      const expandDelegation = async () => {
        const expandedToggle = `${toggle}[aria-expanded="true"]`
        if (Number(await control.command('getElementCount', expandedToggle)) === 0) {
          await control.command('clickWhenEnabled', toggle, { timeoutMs: uiTimeoutMs })
        }
        await control.command('waitFor', expandedToggle, { visible: true, timeoutMs: uiTimeoutMs })
      }
      const user = await fetchJson(`${cloud.backendUrl}/api/users/me`, {
        headers: { Authorization: `Bearer ${cloud.authToken}` },
        signal: AbortSignal.timeout(uiTimeoutMs),
      })
      const userId = user.id
      const readBranches = () =>
        rpc('runtime.stand_in.role_task.branches', {
          userId,
          taskId: `stand-in-chat-${userId}-primary`,
        })
      const selectDelegation = async (predicate, title) => {
        const { items } = await storyUntil(
          readBranches,
          ({ items }) => items.some(predicate),
          modelResponseTimeoutMs,
          `Delegation group should contain ${title}`
        )
        const root = items.find(predicate).root
        card = `${CARD}[data-delegation-root="${root}"]`
        toggle = `${card} ${testId('stand-in-delegated-work-toggle')}`
        row = `${card} ${testId('stand-in-delegated-work-open')}`
      }
      await waitForLogPattern(join(resultDir, 'executor.log'), /local backend registered /, {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await rpc('runtime.stand_in.onboarding.complete', {
        userId,
        weeklyReview: false,
        language: 'zh-CN',
      })
      const initial = await rpc('runtime.stand_in.personal.get', { userId })
      const original = await rpc('runtime.stand_in.personal.save', {
        userId,
        settings: {
          ...initial,
          primary: {
            ...initial.primary,
            enabled: true,
            prompt: initial.primary?.prompt ?? '',
            preferences: initial.primary?.preferences ?? '',
          },
        },
      })
      await ensureExperimentalFeaturesEnabled(control)
      await control.command('navigate', 'body', { value: '/stand-in' })
      await control.command(
        'clickWhenEnabled',
        testId('personal-assistant-account-migrate-confirm'),
        {
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('clickWhenEnabled', PRIMARY)
      await control.command('waitFor', CHAT)
      const language = await control.command('getAttribute', 'html', { value: 'lang' })
      const english = language?.startsWith('en')
      await openStandInManualCreate(control)
      await control.command('waitFor', testId('stand-in-role-device'))
      await control.command('select', testId('stand-in-role-device'), { value: CLOUD_DEVICE_ID })
      await control.command('fill', testId('stand-in-role-name'), { value: '跨设备发布工程' })
      await control.command('clickWhenEnabled', testId('stand-in-save'))
      await control.command('waitFor', testId('stand-in-profile-panel'), { visible: false })
      const source = await rpc('runtime.stand_in.personal.get', { userId })
      assert.deepEqual(source.roles, original.roles, 'Remote creation must preserve local roles')
      const role = source.delegationRoutes?.find(role => role.name === '跨设备发布工程')
      assert.ok(
        role,
        'The original device must retain the role address before the target goes offline'
      )
      assert.equal(role.executionDeviceId, CLOUD_DEVICE_ID)
      roleId = role.id
      const remote = (method, params) =>
        withCloudRuntimeRequest(cloud, request => request(method, params, CLOUD_DEVICE_ID))
      const input = `${CHAT} ${testId('chat-message-input')}`
      await control.command(
        'waitFor',
        `${testId(`stand-in-overview-role-${roleId}`)}[aria-current="page"]`,
        {
          visible: true,
          timeoutMs: uiTimeoutMs,
        }
      )
      await control.command('waitFor', input, { visible: true, timeoutMs: uiTimeoutMs })
      assert.equal(await control.command('getElementCount', testId('stand-in-onboarding')), '0')
      await captureScreenshot(control, '00-remote-role-configured.png', ROOT)
      await control.command('clickWhenEnabled', PRIMARY, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', `${PRIMARY}[aria-current="page"]`, {
        timeoutMs: uiTimeoutMs,
      })
      await control.command('waitFor', input, { visible: true, timeoutMs: uiTimeoutMs })
      const click = id =>
        control.command('clickWhenEnabled', testId(id), { timeoutMs: uiTimeoutMs })
      await click('stand-in-teams-open')
      await click('stand-in-team-create')
      await control.command('fill', testId('stand-in-team-name'), { value: TEAM_NAME })
      await click(`stand-in-team-member-${roleId}`)
      await click('stand-in-team-save')
      await control.command('waitFor', testId('stand-in-teams-dialog'), {
        text: TEAM_NAME,
        timeoutMs: uiTimeoutMs,
      })
      const { teams } = await rpc('runtime.stand_in.personal.get', { userId })
      const sourceTeam = teams.find(team => team.name === TEAM_NAME)
      assert.equal(sourceTeam.memberRoutes[roleId].executionDeviceId, CLOUD_DEVICE_ID)
      const teamTaskId = `stand-in-team-chat-${userId}-${sourceTeam.id}-@primary`
      const readTeamBranches = () =>
        rpc('runtime.stand_in.role_task.branches', { userId, taskId: teamTaskId })
      await click('stand-in-teams-dialog-close')
      const accountRequest = (query = '', body) =>
        fetchJson(`${cloud.backendUrl}/api/v1/personal-assistant${query}`, {
          method: body ? 'PATCH' : 'GET',
          headers: {
            Authorization: `Bearer ${cloud.authToken}`,
            'Content-Type': 'application/json',
          },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(uiTimeoutMs),
        })
      const reciprocalFixture = {
        local: rpc,
        cloud: remote,
        account: body => accountRequest('', body),
        userId,
      }
      const reciprocalVerification = {
        accountGrant: roleId => accountRequest(`?roleId=${encodeURIComponent(roleId)}`),
        userId,
        localLogPath: join(resultDir, 'executor.log'),
        remoteLogPath: cloud.remoteExecutorRuntimeLogPath,
        timeoutMs: modelResponseTimeoutMs,
      }
      await runReciprocalDelegation({
        delegation: reciprocal,
        fixture: reciprocalFixture,
        verification: reciprocalVerification,
        evidencePath: join(resultDir, 'stand-in-reciprocal-delegation-evidence.json'),
        async start() {
          await cloud.restartCloudExecutor({
            async beforeSpawn() {
              await control.command('fill', input, { value: REQUEST })
              await control.command('clickWhenEnabled', `${CHAT} ${testId('send-message-button')}`)
              await control.command('waitFor', CHAT, {
                text: QUEUED,
                timeoutMs: modelResponseTimeoutMs,
              })
              assert.ok(taskId)
              assert.equal(workerTurns, 0)
              await selectDelegation(branch => branch.taskId === taskId, '核实周五发布窗口')
              await expandDelegation()
              await control.command('waitFor', `${row}:disabled`, {
                text: english ? 'Waiting for device' : '等待设备上线',
                timeoutMs: uiTimeoutMs,
              })
              await captureScreenshot(control, '01-role-device-offline.png', ROOT)
              await click('stand-in-teams-open')
              await click(`stand-in-team-open-${sourceTeam.id}`)
              await control.command('fill', input, { value: TEAM_REQUEST })
              await control.command('clickWhenEnabled', `${CHAT} ${testId('send-message-button')}`)
              await control.command('waitFor', CHAT, {
                text: TEAM_QUEUED,
                timeoutMs: modelResponseTimeoutMs,
              })
              queuedTeamBranch = (await readTeamBranches()).items.find(
                branch => branch.taskId === teamChildId
              )
              assert.equal(queuedTeamBranch?.status, 'waiting_for_device')
              assert.equal(queuedTeamBranch.deviceId, CLOUD_DEVICE_ID)
              assert.equal(queuedTeamBranch.parentTaskId, teamTaskId)
              assert.ok(queuedTeamBranch.root)
              assert.equal(teamWorkerTurns, 0, 'The offline Team branch must remain queued')
              await click('stand-in-back-to-assistants')
              await click('stand-in-primary-open')
            },
          })
          try {
            await control.command('waitFor', `${row}:enabled`, {
              text: english ? 'In progress' : '进行中',
              timeoutMs: modelResponseTimeoutMs,
            })
            await captureScreenshot(control, '02-role-running-on-assigned-device.png', ROOT)
          } finally {
            work.resolve()
          }
          return {
            parent: `stand-in-chat-${userId}-primary`,
            intermediate: taskId,
            workerRoleId: roleId,
          }
        },
        async waitForOwnerResult() {
          await control.command('waitFor', CHAT, { text: FINAL, timeoutMs: modelResponseTimeoutMs })
          assert.equal(workerTurns, 1)
          assert.equal(deliveries, 1)
        },
      })
      await control.command('waitFor', `${row}:enabled`, {
        text: english ? 'Completed' : '已完成',
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, '03-role-result-in-original-chat.png', ROOT)
      await control.command('clickWhenEnabled', row, { timeoutMs: uiTimeoutMs })
      await control.command('waitFor', testId('assistant-message-content'), {
        text: RESULT,
        timeoutMs: uiTimeoutMs,
      })
      await captureScreenshot(control, '04-remote-role-task-open.png')
      await control.command('navigate', 'body', { value: '/stand-in' })
      await control.command('clickWhenEnabled', PRIMARY)
      await control.command('waitFor', input, { visible: true, timeoutMs: uiTimeoutMs })
      const previousSettings = await cloud.runtimeSettings()
      const previousPid = cloud.remoteExecutor.pid
      try {
        await cloud.updateRuntimeSettings({ max_concurrent_stand_in_tasks: 1 })
        await click('stand-in-teams-open')
        await click(`stand-in-team-open-${sourceTeam.id}`)
        for (const [index, work] of TEAM_RESTART_WORK.entries()) {
          await control.command('fill', input, { value: work.request })
          await control.command('clickWhenEnabled', `${CHAT} ${testId('send-message-button')}`)
          await control.command('waitFor', CHAT, {
            text: work.accepted,
            timeoutMs: modelResponseTimeoutMs,
          })
          if (index === 0) {
            await storyUntil(
              () => teamRestartModelCalls[0],
              count => count === 1,
              modelResponseTimeoutMs,
              'Team blocker did not occupy the target slot'
            )
          }
        }
        const queuedId = teamRestartIds.get(1)
        const sourceBranch = (await readTeamBranches()).items.find(
          branch => branch.taskId === queuedId
        )
        assert.ok(sourceBranch?.root)
        assert.equal(sourceBranch.deviceId, CLOUD_DEVICE_ID)
        assert.equal(sourceBranch.parentTaskId, teamTaskId)
        assert.equal(sourceBranch.attempt, 0)
        const teamGrant = await reciprocalVerification.accountGrant(roleId)
        assert.ok(teamGrant.taskPermissions, 'The Team specialist must have a saved account grant')
        const commandId = `${queuedId}:create`
        const receiptParams = { taskId: queuedId, commandId, userId }
        const targetQueue = await withCloudRuntimeRequest(cloud, async request => {
          const { task } = await request('runtime.tasks.get', { taskId: queuedId }, CLOUD_DEVICE_ID)
          assert.equal(task.status, 'queued')
          assert.equal(task.running, false)
          assert.ok(task.queuePosition > 0)
          assert.equal(task.runtimeHandle.origin.sourceTaskId, teamTaskId)
          assert.deepEqual(task.runtimeHandle.taskPermissions, teamGrant.taskPermissions)
          const receipt = await request(
            'runtime.tasks.commands.get',
            receiptParams,
            CLOUD_DEVICE_ID
          )
          assert.equal(receipt.commandId, commandId)
          assert.equal(receipt.state, 'queued')
          assert.ok(receipt.commandFingerprint)
          assert.equal(teamRestartModelCalls[1], 0)
          return {
            taskId: queuedId,
            queuePosition: task.queuePosition,
            workspacePath: task.workspacePath,
            sourceBranch,
            receipt,
          }
        })
        await click('stand-in-back-to-assistants')
        await click('stand-in-primary-open')
        await cloud.restartCloudExecutor({
          async beforeSpawn() {
            assert.equal(teamRestartModelCalls[1], 0, 'Team child ran in the old target process')
            releaseTeamSlot.resolve()
            await control.command('fill', input, { value: CANCEL_REQUEST })
            await control.command('clickWhenEnabled', `${CHAT} ${testId('send-message-button')}`)
            await selectDelegation(
              branch => branch.title === '核对下周一发布窗口',
              '核对下周一发布窗口'
            )
            await control.command('waitFor', toggle, {
              text: english ? 'Waiting for device' : '等待设备上线',
              timeoutMs: modelResponseTimeoutMs,
            })
            await expandDelegation()
            await control.command(
              'clickWhenEnabled',
              `${card} ${testId('stand-in-delegated-work-cancel-all')}`
            )
            await control.command(
              'clickWhenEnabled',
              testId('stand-in-delegated-work-confirm-cancel')
            )
            await control.command('waitFor', row, {
              text: english ? 'Waiting for device to confirm cancellation' : '等待设备上线确认取消',
              timeoutMs: uiTimeoutMs,
            })
            await captureScreenshot(control, '05-cancel-while-device-offline.png', ROOT)
          },
        })
        const restartedPid = cloud.remoteExecutor.pid
        assert.ok(restartedPid && restartedPid !== previousPid)
        const resumed = await withCloudRuntimeRequest(cloud, request =>
          storyUntil(
            async () =>
              (await request('runtime.tasks.get', { taskId: queuedId }, CLOUD_DEVICE_ID)).task,
            task => task?.status === 'done' && Boolean(task.threadId),
            modelResponseTimeoutMs,
            'The admitted Team child did not finish on the restarted target'
          )
        )
        assert.equal(resumed.taskId, queuedId)
        assert.equal(resumed.workspacePath, targetQueue.workspacePath)
        assert.deepEqual(resumed.runtimeHandle.taskPermissions, teamGrant.taskPermissions)
        const receipt = await remote('runtime.tasks.commands.get', receiptParams)
        assert.equal(receipt.commandId, commandId)
        assert.equal(receipt.commandFingerprint, targetQueue.receipt.commandFingerprint)
        assert.equal(receipt.acceptedAt, targetQueue.receipt.acceptedAt)
        await storyUntil(
          () => teamRestartDeliveries,
          count => count === 1,
          modelResponseTimeoutMs,
          'The resumed target did not return exactly one original Team result'
        )
        assert.equal(teamRestartModelCalls[1], 1)
        const completedBranch = await storyUntil(
          async () => (await readTeamBranches()).items.find(branch => branch.taskId === queuedId),
          branch => branch?.status === 'done',
          modelResponseTimeoutMs,
          'The source Team did not settle the original branch'
        )
        assert.equal(completedBranch.root, sourceBranch.root)
        assert.equal(completedBranch.attempt, sourceBranch.attempt)
        await writeFile(
          join(resultDir, 'stand-in-team-target-queue-evidence.json'),
          JSON.stringify(
            {
              previousPid,
              restartedPid,
              targetQueue,
              taskPermissions: teamGrant.taskPermissions,
              completedBranch,
              resumed: { taskId: resumed.taskId, threadId: resumed.threadId, receipt },
              executions: teamRestartModelCalls[1],
              deliveries: teamRestartDeliveries,
            },
            null,
            2
          )
        )
      } finally {
        releaseTeamSlot.resolve()
        await cloud.updateRuntimeSettings({
          max_concurrent_stand_in_tasks: previousSettings.max_concurrent_stand_in_tasks,
        })
      }
      await control.command('waitFor', row, {
        text: english ? 'Cancelled' : '已取消',
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.equal(workerTurns, 1, 'Reconnection must not start a cancelled dispatch')
      await captureScreenshot(control, '06-cancelled-when-device-returns.png', ROOT)
      await control.command('fill', input, { value: DEPENDENCY_REQUEST })
      await control.command('clickWhenEnabled', `${CHAT} ${testId('send-message-button')}`)
      await selectDelegation(
        branch => branch.title === DEPENDENCY_WORK[0].title,
        DEPENDENCY_WORK[0].title
      )
      await control.command('waitFor', toggle, {
        text: english ? 'A prerequisite did not complete' : '前置任务未成功',
        timeoutMs: modelResponseTimeoutMs,
      })
      await expandDelegation()
      const retry = `${card} ${testId('stand-in-delegated-work-retry')}`
      await control.command('waitFor', retry, { timeoutMs: uiTimeoutMs })
      assert.deepEqual(dependencyRuns, [1, 0])
      await captureScreenshot(control, '07-cross-device-prerequisite-blocked.png', ROOT)
      await control.command('clickWhenEnabled', retry)
      const originalId = dependencies[0]
      const getOriginal = async () =>
        (await remote('runtime.tasks.get', { taskId: originalId })).task
      const writePermission = { permissionMode: 'workspace-write' }
      let beforeRework
      let reworkLogOffset
      try {
        const { items } = await storyUntil(
          readBranches,
          ({ items }) =>
            items.some(branch => branch.taskId === originalId && branch.status === 'done'),
          modelResponseTimeoutMs,
          'The original conversation should receive the successful prerequisite retry'
        )
        const retried = items.find(branch => branch.taskId === originalId)
        assert.equal(retried.attempt, 1)
        assert.equal(retried.taskAddress.taskId, originalId)
        beforeRework = await getOriginal()
        assert.equal(beforeRework.taskId, originalId)
        assert.ok(beforeRework.threadId)
        assert.ok(beforeRework.workspacePath)
        assert.equal(beforeRework.runtimeHandle.taskPermissions.permissionMode, 'full-access')
        const changed = await remote('runtime.tasks.permissions.set', {
          userId,
          taskId: originalId,
          taskPermissions: writePermission,
        })
        assert.deepEqual(changed.taskPermissions, writePermission)
        reworkLogOffset = (await readFile(cloud.remoteExecutorRuntimeLogPath, 'utf8')).length
      } finally {
        releaseReview.resolve()
      }
      await control.command('waitFor', `${CHAT} ${testId('assistant-message-content')}`, {
        text: DEPENDENCY_FINAL,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', `${CHAT} ${testId('assistant-message-content')}`, {
        text: REWORK_FINAL,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', toggle, {
        text: english ? '2 of 2 complete' : '已完成 2/2',
        timeoutMs: uiTimeoutMs,
      })
      const branches = await readBranches()
      const reworked = branches.items.find(branch => branch.taskId === originalId)
      assert.equal(reworked.status, 'done')
      assert.equal(reworked.attempt, 2)
      assert.deepEqual(reworked.prerequisiteTaskIds, [dependencies[1]])
      assert.equal(branches.items.filter(branch => branch.root === reworked.root).length, 2)
      assert.deepEqual(dependencyRuns, [2, 1])
      assert.equal(reworkRuns, 1)
      const resumed = await getOriginal()
      assert.equal(resumed.threadId, beforeRework.threadId)
      assert.equal(resumed.workspacePath, beforeRework.workspacePath)
      assert.equal(resumed.title, beforeRework.title)
      assert.deepEqual(resumed.runtimeHandle.taskPermissions, writePermission)
      const sandboxLog = await readFile(cloud.remoteExecutorRuntimeLogPath, 'utf8')
      const applied = sandboxLog
        .slice(reworkLogOffset)
        .split('\n')
        .findLast(
          line =>
            line.includes('codex source sandbox applied ') &&
            line.includes(` thread_id=${resumed.threadId} `)
        )
      assert.ok(
        applied?.includes(String.raw`\"id\":\":workspace\"`) && applied.includes('workspaceWrite'),
        'The resumed cloud Codex turn must use the owner-granted workspace-write profile'
      )
      const { messages } = await remote('runtime.tasks.transcript', { taskId: originalId })
      const answers = messages.filter(item => item.role === 'assistant').map(item => item.content)
      assert.ok(answers.includes(PREREQUISITE_RESULT))
      assert.ok(answers.includes(REWORK_RESULT))
      await expandDelegation()
      await captureScreenshot(control, '08-cross-device-prerequisite-retry-result.png', ROOT)
      const deviceIdentity = await rpc('runtime.stand_in.device_identity', {})
      localDeviceId = deviceIdentity.deviceId
      assert.ok(localDeviceId)
      const followupControls = {
        modelResponseTimeoutMs,
        async send(value) {
          await control.command('fill', input, { value })
          await control.command('clickWhenEnabled', `${CHAT} ${testId('send-message-button')}`)
        },
        waitForReply: text =>
          control.command('waitFor', `${CHAT} ${testId('assistant-message-content')}`, {
            text,
            timeoutMs: modelResponseTimeoutMs,
          }),
      }
      const localContinuation = await localFollowup.verify({ ...followupControls, rpc })
      const remoteContinuation = await remoteFollowup.verify({ ...followupControls, rpc: remote })
      await writeFile(
        join(resultDir, 'stand-in-task-followup-evidence.json'),
        JSON.stringify({ local: localContinuation, remote: remoteContinuation }, null, 2)
      )
      assert.ok(!(await control.command('getText', CHAT)).includes(TEAM_RESULT))
      await click('stand-in-teams-open')
      await click(`stand-in-team-open-${sourceTeam.id}`)
      await control.command('waitFor', `${CHAT} ${testId('assistant-message-content')}`, {
        text: TEAM_RESULT,
        timeoutMs: modelResponseTimeoutMs,
      })
      const teamBranches = await readTeamBranches()
      const resumedTeamBranch = teamBranches.items.find(branch => branch.taskId === teamChildId)
      assert.equal(resumedTeamBranch?.status, 'done')
      assert.equal(resumedTeamBranch.root, queuedTeamBranch.root)
      assert.equal(resumedTeamBranch.attempt, queuedTeamBranch.attempt)
      assert.equal(resumedTeamBranch.deviceId, queuedTeamBranch.deviceId)
      assert.equal(resumedTeamBranch.parentTaskId, teamTaskId)
      assert.equal(teamWorkerTurns, 1, 'Reconnecting must start the queued Team branch once')
      assert.equal(teamDeliveries, 1, 'The Team must receive the original result once')
      const { task: resumedTeamTask } = await remote('runtime.tasks.get', { taskId: teamChildId })
      assert.equal(resumedTeamTask.taskId, teamChildId)
      assert.ok(resumedTeamTask.threadId, 'The resumed branch must have a native thread')
      await writeFile(
        join(resultDir, 'stand-in-team-offline-queue-evidence.json'),
        JSON.stringify(
          {
            queuedTeamBranch,
            resumedTeamBranch,
            threadId: resumedTeamTask.threadId,
            teamWorkerTurns,
            teamDeliveries,
          },
          null,
          2
        )
      )
      await withCloudRuntimeRequest(cloud, remoteRpc =>
        cloudTeam.verify({
          localRpc: rpc,
          remoteRpc,
          localDevice: original.executionDeviceId,
          userId,
          timeoutMs: modelResponseTimeoutMs,
        })
      )
    },
  }
}
