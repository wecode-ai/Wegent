import { seedStandInRoleFixture } from '../modules/stand-in-role-fixture.mjs'
import { openStandInActivity, openStandInDetails } from '../modules/stand-in-profile-navigation.mjs'
import assert from 'node:assert/strict'
import { access, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as poll } from 'node:timers/promises'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { ensureExperimentalFeaturesEnabled } from '../modules/preferences-automation-flows.mjs'
import { DEFAULT_MODEL_ID } from '../modules/shared.mjs'
import { modelRequestTexts } from '../modules/model-tool-output.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  readRequestBody,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
  selectedToolCall,
  selectTool,
  toolOutputText,
} from '../modules/response-protocol.mjs'
import {
  shellCommandPollResponse,
  shellCommandResponse,
  shellCommandRequestDiagnostic,
} from '../modules/shell-command-response.mjs'

const TASK = 'stand-in-confirmation-work'
const PROMPT = 'STAND_IN_VERIFY_EXPLICIT_WRITE_CONFIRMATION'
const DISPLAY_MESSAGE = '请在隔离工作区创建验证文件，执行前先让我确认。'
const FOLLOWUP = 'STAND_IN_CONFIRMATION_FOLLOWUP'
const ACTIVITY_TASK = 'stand-in-activity-approval-work'
const ACTIVITY_PROMPT = 'STAND_IN_VERIFY_ACTIVITY_PREVIEW_APPROVAL'
const ACTIVITY_DISPLAY_MESSAGE = '你 · AI协作试点项目 · 胡云鹏\n@姚四芳 user_timeline有哪些参数？'
const ACTIVITY_FOLLOWUP_DISPLAY = '你 · AI协作试点项目 · 崔嘉琪\n@姚四芳 【另一个无关的消息】'
const ACTIVITY_WRITE_CALL = 'stand-in-activity-file-write'
const ASYNC_TASK = 'stand-in-async-source-followup-work'
const ASYNC_PROMPT = 'STAND_IN_VERIFY_ASYNC_SOURCE_FOLLOWUP'
const ASYNC_DISPLAY_MESSAGE = '你 · AI协作试点项目 · 胡云鹏\n@姚四芳 请帮我同步进展'
const ASYNC_QUESTION = '确认要回复哪个群？'
const ASYNC_WAITING = '等待你确认目标群。'
const ASYNC_UNRELATED_SOURCE_MESSAGE = '你 · AI协作试点项目 · 崔嘉琪\n@姚四芳 【另一个无关的消息】'
const ASYNC_UNRELATED_REPLY = '已记录无关补充消息，继续等待群确认。'
const ASYNC_HUMAN_ANSWER = 'AI协作试点项目群'
const ASYNC_FINAL_REPLY = '已收到真实人工确认：AI协作试点项目群。'
const ASYNC_CALL = 'stand-in-async-question-call'
const ROOT = '[data-testid="stand-in-overview"]'
const WRITE_CALL = 'stand-in-file-write'

function approvedWriteEvents(body, callPrefix, expectedFollowup, completionMessage) {
  let callId = callPrefix
  for (let sequence = 1; requestContainsToolOutput(body, callId); sequence += 1) {
    const output = toolOutputText(body, callId)
    const cellId = output.match(/^Script running with cell ID (\S+)/)?.[1]
    const sessionId = output.match(/^Process running with session ID (\d+)/m)?.[1]
    if (!cellId && !sessionId) {
      assert.match(output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
      assert.ok(
        modelRequestTexts(body, 'user').includes(expectedFollowup) ||
          JSON.stringify(body.input ?? []).includes(expectedFollowup)
      )
      return [assistantMessage(completionMessage)]
    }
    callId = `${callPrefix}-poll-${sequence}`
    if (!requestContainsToolOutput(body, callId)) {
      if (cellId) {
        return selectedToolCall(
          callId,
          selectTool(body, 'wait', { cell_id: cellId, yield_time_ms: 1000 })
        )
      }
      return shellCommandPollResponse(body, callId, Number(sessionId))
    }
  }
  throw new Error('The approved command has no tool result')
}

export function createDesktopScenario({
  captureScreenshot,
  executorHome,
  uiTimeoutMs,
  modelResponseTimeoutMs,
  workspacePath,
}) {
  const file = join(workspacePath, 'stand-in-approved.txt')
  const cleanupFile = join(workspacePath, 'stand-in-firm.tmp')
  const activityFile = join(workspacePath, 'stand-in-activity-approved.txt')
  let requested = false
  let activityRequested = false
  let asyncQuestionAccepted = false
  let asyncUnrelatedObserved = false
  let asyncHumanAnswerObserved = false
  let failedShellRequest = null

  async function waitForTask(control, taskId, predicate, description) {
    const deadline = Date.now() + modelResponseTimeoutMs
    let latest
    while (Date.now() < deadline) {
      latest = await requestExecutor(control, 'runtime.tasks.get', { taskId }, uiTimeoutMs)
      if (latest?.task && predicate(latest.task)) return latest.task
      await poll(100)
    }
    assert.fail(`Timed out waiting for ${description} (${taskId}): ${JSON.stringify(latest)}`)
  }

  return {
    async prepareApp() {
      const capabilities = join(executorHome, 'capabilities')
      await mkdir(capabilities, { recursive: true })
      await writeFile(
        join(capabilities, 'model-catalog-overrides.json'),
        JSON.stringify([
          {
            slug: DEFAULT_MODEL_ID,
            fields: { experimental_supported_tools: ['request_user_input_async'] },
          },
        ])
      )
      await rm(join(executorHome, 'codex', 'models_cache.json'), { force: true })
    },
    async handleHttp(req, response, url) {
      if (req.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(req)
      if (isReplyPredictionRequest(body)) return false
      const serialized = JSON.stringify(body.input ?? [])
      const id = `stand-in-approval-${Date.now()}`
      let events
      if (serialized.includes(PROMPT)) {
        if (requestContainsToolOutput(body, WRITE_CALL)) {
          events = approvedWriteEvents(body, WRITE_CALL, FOLLOWUP, '已按你的单次确认完成操作。')
        } else {
          try {
            events = shellCommandResponse(
              body,
              WRITE_CALL,
              process.platform === 'win32'
                ? `New-Item -ItemType File -Path 'stand-in-approved.txt' -ErrorAction Stop | Out-Null; rm -LiteralPath 'stand-in-firm.tmp'`
                : `touch '${file.replaceAll("'", "'\\''")}' && rm '${cleanupFile.replaceAll("'", "'\\''")}'`,
              workspacePath,
              {
                sandbox_permissions: 'require_escalated',
                justification: '确认后创建隔离测试工作区中的验证文件。',
              }
            )
          } catch (error) {
            failedShellRequest = shellCommandRequestDiagnostic(body)
            throw error
          }
          requested = true
        }
      } else if (serialized.includes(ACTIVITY_PROMPT)) {
        if (requestContainsToolOutput(body, ACTIVITY_WRITE_CALL)) {
          events = approvedWriteEvents(
            body,
            ACTIVITY_WRITE_CALL,
            ACTIVITY_FOLLOWUP_DISPLAY,
            '活动详情内已按单次确认完成。'
          )
        } else {
          try {
            events = shellCommandResponse(
              body,
              ACTIVITY_WRITE_CALL,
              process.platform === 'win32'
                ? `New-Item -ItemType File -Path 'stand-in-activity-approved.txt' -ErrorAction Stop | Out-Null`
                : `touch '${activityFile.replaceAll("'", "'\\''")}'`,
              workspacePath,
              {
                sandbox_permissions: 'require_escalated',
                justification: '确认后在活动详情内完成受控写入。',
              }
            )
          } catch (error) {
            failedShellRequest = shellCommandRequestDiagnostic(body)
            throw error
          }
          activityRequested = true
        }
      } else if (serialized.includes(ASYNC_PROMPT)) {
        const answer = toolOutputText(body, ASYNC_CALL)
        if (answer === null) {
          events = selectedToolCall(
            ASYNC_CALL,
            selectTool(body, 'request_user_input_async', {
              questions: [{ title: ASYNC_QUESTION }],
            })
          )
        } else {
          assert.deepEqual(JSON.parse(answer), { accepted: true })
          asyncQuestionAccepted = true
          const userTexts = modelRequestTexts(body, 'user')
          if (userTexts.includes(ASYNC_HUMAN_ANSWER)) {
            asyncHumanAnswerObserved = true
            events = [assistantMessage(ASYNC_FINAL_REPLY)]
          } else if (userTexts.includes(ASYNC_UNRELATED_SOURCE_MESSAGE)) {
            asyncUnrelatedObserved = true
            events = [assistantMessage(ASYNC_UNRELATED_REPLY)]
          } else {
            events = [assistantMessage(ASYNC_WAITING)]
          }
        }
      } else {
        return false
      }
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      await ensureExperimentalFeaturesEnabled(control)
      await seedStandInRoleFixture(
        (method, params) => requestExecutor(control, method, params, uiTimeoutMs),
        9001
      )
      await control.command('click', '[data-testid="workspace-tab-select-fixed-board"]')
      await control.command('click', '[data-testid="workspace-tab-select-fixed-task"]')
      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('waitFor', ROOT)
      const settings = await requestExecutor(
        control,
        'runtime.stand_in.personal.get',
        { userId: 9001 },
        uiTimeoutMs
      )
      const catalog = await requestExecutor(control, 'runtime.runner.catalog', {}, uiTimeoutMs)
      const model = catalog.models.find(model => model.runtime === 'codex' && model.is_default)
      assert.ok(model)
      const origin = {
        type: 'connection_work',
        initiatedBy: 'stand_in',
        userId: 9001,
        standInId: settings.roles[0].id,
        deviceId: settings.executionDeviceId,
        askBeforeAct: true,
      }
      await writeFile(cleanupFile, '')
      await requestExecutor(
        control,
        'runtime.tasks.create',
        {
          taskId: TASK,
          title: '操作前确认验证',
          runtime: 'codex',
          workspacePath,
          message: DISPLAY_MESSAGE,
          clientUserMessageId: 'stand-in-confirmation-initial',
          restoreUserMessageContent: true,
          origin,
          executionRequest: {
            task_id: TASK,
            subtask_id: `${TASK}-initial`,
            user_id: 9001,
            prompt: PROMPT,
            new_session: true,
            bot: [{ shell_type: 'Codex', name: 'Confirmation verification' }],
            model_config: { model_id: model.local_model_id, model_provider: model.provider },
            origin,
          },
          modelSelection: {
            modelName: model.local_model_id,
            modelType: 'runtime',
            options: { runnerModelProvider: model.provider },
          },
        },
        uiTimeoutMs
      )
      await control.command(
        'click',
        `[data-testid="stand-in-overview-role-${settings.roles[0].id}"]`
      )
      await openStandInActivity(control)
      await control.command('waitFor', `[data-testid="stand-in-activity-task-${TASK}"]`, {
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('click', `[data-testid="stand-in-activity-task-${TASK}"]`)
      await control.command('waitFor', '[data-testid="stand-in-work-preview"]')
      await captureScreenshot(control, '01-work-inline-preview.png', ROOT)
      await control.command('click', '[data-testid="stand-in-preview-open"]')
      await control.command('waitFor', '[data-testid="request-user-input-card"]', {
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command('waitFor', '[data-testid="user-message-content"]', {
        text: DISPLAY_MESSAGE,
        timeoutMs: uiTimeoutMs,
      })
      const displayedMessage = await control.command(
        'getText',
        '[data-testid="user-message-content"]'
      )
      assert.ok(
        !displayedMessage.includes(PROMPT),
        'Internal execution instructions must stay hidden'
      )
      assert.equal(requested, true)
      await access(cleanupFile)
      await assert.rejects(access(file), { code: 'ENOENT' })
      assert.equal(
        Number(
          await control.command(
            'getElementCount',
            '[data-testid^="request-user-input-option-__codex_approval-"]'
          )
        ),
        2
      )
      const approvalText = await control.command(
        'getText',
        '[data-testid="request-user-input-card"]'
      )
      assert.ok(!approvalText.includes('允许此命令规则') && !approvalText.includes('以后不再询问'))
      const question = '[data-testid="request-user-input-question-__codex_approval"]'
      const removal = `${question} strong.text-destructive`
      assert.equal(await control.command('getText', removal), 'rm')
      assert.equal(Number(await control.command('getElementCount', removal)), 1)
      assert.notEqual(
        await control.command('getComputedStyleValue', removal, { value: 'color' }),
        await control.command('getComputedStyleValue', question, { value: 'color' })
      )
      const guide = await requestExecutor(
        control,
        'runtime.tasks.guidance',
        { taskId: TASK, message: FOLLOWUP, clientGuidanceId: FOLLOWUP },
        uiTimeoutMs
      )
      assert.equal(guide.accepted, true, JSON.stringify(guide))
      await control.command('waitFor', '[data-testid="request-user-input-card"]')
      const pending = await requestExecutor(
        control,
        'runtime.tasks.get',
        { taskId: TASK },
        uiTimeoutMs
      )
      assert.equal(pending.task.interactionStatus, 'waitingForUserInput')
      await assert.rejects(access(file), { code: 'ENOENT' })
      await captureScreenshot(control, '02-action-awaiting-confirmation.png')
      await control.command('click', '[data-testid="request-user-input-option-__codex_approval-0"]')
      await control.command('waitFor', '[data-testid="message-assistant"]', {
        text: '已按你的单次确认完成操作',
        timeoutMs: modelResponseTimeoutMs,
      })
      await access(file)
      await assert.rejects(access(cleanupFile), { code: 'ENOENT' })
      await captureScreenshot(control, '03-confirmed-operation-completed.png')

      // Part 2: Steered connection_work follow-up while approval is pending + confirm directly inside StandInDetailsPopover activity preview
      await requestExecutor(
        control,
        'runtime.tasks.create',
        {
          taskId: ACTIVITY_TASK,
          title: '活动详情确认验证',
          runtime: 'codex',
          workspacePath,
          message: ACTIVITY_DISPLAY_MESSAGE,
          clientUserMessageId: 'stand-in-activity-confirmation-initial',
          restoreUserMessageContent: true,
          source: { source: 'connection_work' },
          origin,
          executionRequest: {
            task_id: ACTIVITY_TASK,
            subtask_id: `${ACTIVITY_TASK}-initial`,
            user_id: 9001,
            prompt: ACTIVITY_PROMPT,
            new_session: true,
            bot: [{ shell_type: 'Codex', name: 'Activity preview confirmation verification' }],
            model_config: { model_id: model.local_model_id, model_provider: model.provider },
            origin,
          },
          modelSelection: {
            modelName: model.local_model_id,
            modelType: 'runtime',
            options: { runnerModelProvider: model.provider },
          },
        },
        uiTimeoutMs
      )
      await waitForTask(
        control,
        ACTIVITY_TASK,
        task => task.interactionStatus === 'waitingForUserInput',
        'activity approval request'
      )
      assert.equal(activityRequested, true)
      await assert.rejects(access(activityFile), { code: 'ENOENT' })

      const activityGuide = await requestExecutor(
        control,
        'runtime.tasks.guidance',
        {
          taskId: ACTIVITY_TASK,
          message: ACTIVITY_FOLLOWUP_DISPLAY,
          clientGuidanceId: 'stand-in-activity-followup-1',
          source: { source: 'connection_work' },
        },
        uiTimeoutMs
      )
      assert.equal(activityGuide.accepted, true, JSON.stringify(activityGuide))

      await control.command('clickWhenEnabled', '[data-testid="personal-stand-in-button"]')
      await control.command('waitFor', ROOT, { timeoutMs: uiTimeoutMs })
      await control.command(
        'clickWhenEnabled',
        `[data-testid="stand-in-overview-role-${settings.roles[0].id}"]`
      )
      await openStandInDetails(control)
      await control.command('waitFor', `[data-testid="stand-in-details-task-${ACTIVITY_TASK}"]`, {
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command(
        'clickWhenEnabled',
        `[data-testid="stand-in-details-task-${ACTIVITY_TASK}"]`
      )
      const activityPreview = '[data-testid="stand-in-details-activity"]'
      await control.command('waitFor', activityPreview, { timeoutMs: uiTimeoutMs })
      assert.equal(
        await control.command(
          'getElementCount',
          `${activityPreview} [data-testid="chat-message-input"]`
        ),
        '0',
        'Activity preview must keep the ordinary chat composer hidden'
      )
      const activityCard = `${activityPreview} [data-testid="request-user-input-card"]`
      const activityApprove = `${activityCard} [data-testid="request-user-input-option-__codex_approval-0"]`
      await control.command('waitFor', activityApprove, {
        visible: true,
        timeoutMs: modelResponseTimeoutMs,
      })
      await captureScreenshot(control, '04-activity-preview-approval-after-followup.png')
      await control.command('clickWhenEnabled', activityApprove)
      await control.command('waitFor', `${activityPreview} [data-testid="message-assistant"]`, {
        text: '活动详情内已按单次确认完成。',
        timeoutMs: modelResponseTimeoutMs,
      })
      await access(activityFile)
      await waitForTask(
        control,
        ACTIVITY_TASK,
        task => task.status === 'done' && task.running !== true && !task.interactionStatus,
        'activity approval completion'
      )
      await control.command('clickWhenEnabled', '[data-testid="stand-in-details-back"]')
      await control.command('clickWhenEnabled', '[data-testid="stand-in-details-open"]')

      // Part 3: Automated connection_work follow-up must not falsely answer a pending async question
      const asyncOrigin = { ...origin, type: 'stand_in_task' }
      await requestExecutor(
        control,
        'runtime.tasks.create',
        {
          taskId: ASYNC_TASK,
          title: '异步提问来源隔离验证',
          runtime: 'codex',
          workspacePath,
          message: ASYNC_DISPLAY_MESSAGE,
          clientUserMessageId: 'stand-in-async-initial',
          restoreUserMessageContent: true,
          source: { source: 'connection_work' },
          origin: asyncOrigin,
          executionRequest: {
            task_id: ASYNC_TASK,
            subtask_id: `${ASYNC_TASK}-initial`,
            user_id: 9001,
            prompt: ASYNC_PROMPT,
            new_session: true,
            bot: [{ shell_type: 'Codex', name: 'Async source isolation verification' }],
            model_config: { model_id: model.local_model_id, model_provider: model.provider },
            origin: asyncOrigin,
          },
          modelSelection: {
            modelName: model.local_model_id,
            modelType: 'runtime',
            options: { runnerModelProvider: model.provider },
          },
        },
        uiTimeoutMs
      )
      await waitForTask(
        control,
        ASYNC_TASK,
        task => task.status === 'done' && task.running !== true && asyncQuestionAccepted,
        'async question turn completion'
      )
      await requestExecutor(
        control,
        'runtime.tasks.send',
        {
          taskId: ASYNC_TASK,
          message: ASYNC_UNRELATED_SOURCE_MESSAGE,
          clientUserMessageId: 'stand-in-async-unrelated-source',
          restoreUserMessageContent: true,
          source: { source: 'connection_work' },
          executionRequest: {
            task_id: ASYNC_TASK,
            subtask_id: `${ASYNC_TASK}-unrelated`,
            user_id: 9001,
            prompt: `${ASYNC_PROMPT}\n${ASYNC_UNRELATED_SOURCE_MESSAGE}`,
            bot: [{ shell_type: 'Codex', name: 'Async source isolation verification' }],
            model_config: { model_id: model.local_model_id, model_provider: model.provider },
            origin: asyncOrigin,
          },
        },
        uiTimeoutMs
      )
      await waitForTask(
        control,
        ASYNC_TASK,
        task => task.status === 'done' && task.running !== true && asyncUnrelatedObserved,
        'unrelated connection_work follow-up completion'
      )
      await openStandInDetails(control)
      await control.command('waitFor', `[data-testid="stand-in-details-task-${ASYNC_TASK}"]`, {
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command(
        'clickWhenEnabled',
        `[data-testid="stand-in-details-task-${ASYNC_TASK}"]`
      )
      await control.command('waitFor', activityPreview, { timeoutMs: uiTimeoutMs })
      assert.equal(
        await control.command(
          'getElementCount',
          `${activityPreview} [data-testid="chat-message-input"]`
        ),
        '0',
        'Activity preview must keep the ordinary chat composer hidden for async questions too'
      )
      await control.command('waitFor', activityCard, {
        text: ASYNC_QUESTION,
        visible: true,
        timeoutMs: modelResponseTimeoutMs,
      })
      await control.command(
        'fill',
        `${activityCard} [data-testid="request-user-input-custom-question_1"]`,
        {
          value: ASYNC_HUMAN_ANSWER,
        }
      )
      await control.command(
        'clickWhenEnabled',
        `${activityCard} [data-testid="request-user-input-submit-button"]`
      )
      await control.command('waitFor', `${activityPreview} [data-testid="message-assistant"]`, {
        text: ASYNC_FINAL_REPLY,
        timeoutMs: modelResponseTimeoutMs,
      })
      assert.equal(asyncHumanAnswerObserved, true)
      await control.command('waitFor', activityCard, { visible: false, timeoutMs: uiTimeoutMs })
      await captureScreenshot(control, '05-activity-preview-async-answered.png')
    },
    diagnostics() {
      return {
        requested,
        activityRequested,
        asyncQuestionAccepted,
        asyncUnrelatedObserved,
        asyncHumanAnswerObserved,
        failedShellRequest,
      }
    },
  }
}
