import assert from 'node:assert/strict'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  assistantMessage,
  isReplyPredictionRequest,
  requestContainsToolOutput,
  selectedToolCall,
  selectTool,
  toolOutputText,
} from './response-protocol.mjs'
import { shellCommandPollResponse, shellCommandResponse } from './shell-command-response.mjs'
import { waitForValue } from './wait.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'

const FOLLOW_UP = 'CLOUD_STAND_IN_CONFIRMATION_FOLLOW_UP'
const CLEANUP = 'cloud-action-pending.tmp'
const COMPLETED = '已在云端按单次确认完成操作。'
const QUESTION = '[data-testid="request-user-input-question-__codex_approval"]'
const OPTION = 'request-user-input-option-__codex_approval-'

export function createCloudActionConfirmation(workspacePath) {
  const prompt = decision => `CLOUD_STAND_IN_ACTION_CONFIRMATION_${decision}`
  const filename = decision => `cloud-action-${decision}.txt`
  return {
    respond(body) {
      if (isReplyPredictionRequest(body)) return
      const input = JSON.stringify(body.input ?? [])
      const decision = ['cancel', 'allow'].find(decision => input.includes(prompt(decision)))
      if (!decision) return
      const call = `cloud-action-${decision}`
      if (!requestContainsToolOutput(body, call)) {
        return shellCommandResponse(
          body,
          call,
          `touch ${filename(decision)} && rm ${CLEANUP}`,
          workspacePath,
          {
            sandbox_permissions: 'require_escalated',
            justification: '单次确认后创建云端隔离测试工作区中的验证文件。',
          }
        )
      }
      for (let attempt = 1, pending = call; ; attempt += 1) {
        const output = toolOutputText(body, pending)
        const session = output.match(/^Process running with session ID (\d+)/m)
        const cell = output.match(/^Script running with cell ID (\S+)/)
        if (!session && !cell) {
          assert.equal(decision, 'allow', 'A cancelled approval returned a model tool result')
          assert.match(output, /^(?:Process exited with code 0|Exit code: 0)\r?$/m)
          assert.ok(
            input.includes(FOLLOW_UP),
            'The pending cloud guidance did not reach the original turn'
          )
          return [assistantMessage(COMPLETED)]
        }
        pending = `${call}-poll-${attempt}`
        if (!requestContainsToolOutput(body, pending)) {
          if (cell) {
            return selectedToolCall(
              pending,
              selectTool(body, 'wait', { cell_id: cell[1], yield_time_ms: 1000 })
            )
          }
          return shellCommandPollResponse(body, pending, Number(session[1]))
        }
      }
    },
    async verify({
      control,
      rpc,
      userId,
      deviceId,
      projectId,
      uiTimeoutMs,
      modelResponseTimeoutMs,
    }) {
      await mkdir(workspacePath, { recursive: true })
      const cleanup = join(workspacePath, CLEANUP)
      await writeFile(cleanup, '')
      const settings = await rpc('runtime.stand_in.personal.get', { userId })
      const model = (await rpc('runtime.runner.catalog', {})).models.find(
        row => row.runtime === 'codex' && row.is_default
      )
      assert.ok(model, 'The cloud assistant must have a native default model')
      const origin = {
        type: 'connection_work',
        initiatedBy: 'stand_in',
        userId,
        standInId: settings.roles[0].id,
        deviceId,
        askBeforeAct: true,
      }
      for (const decision of ['cancel', 'allow']) {
        const taskId = `cloud-action-confirmation-${decision}`
        const file = join(workspacePath, filename(decision))
        const message = '请在所选云端项目创建验证文件，操作前先让我确认。'
        const created = await rpc('runtime.tasks.create', {
          taskId,
          title: `云端助理操作确认 ${decision}`,
          runtime: 'codex',
          workspacePath,
          message,
          clientUserMessageId: `${taskId}-input`,
          restoreUserMessageContent: true,
          origin,
          executionRequest: {
            task_id: taskId,
            subtask_id: `${taskId}-turn`,
            user_id: userId,
            prompt: prompt(decision),
            new_session: true,
            cloudProjectId: projectId,
            bot: [{ shell_type: 'Codex', name: 'Cloud confirmation verification' }],
            model_config: { model_id: model.local_model_id, model_provider: model.provider },
            origin,
          },
          modelSelection: {
            modelName: model.local_model_id,
            modelType: 'runtime',
            options: { runnerModelProvider: model.provider },
          },
        })
        assert.equal(created.accepted, true)
        const readTask = async () => (await rpc('runtime.tasks.get', { taskId })).task
        const pending = await waitForValue(
          readTask,
          task => task.interactionStatus === 'waitingForUserInput',
          'The owning cloud Executor did not report a pending command confirmation',
          modelResponseTimeoutMs
        )
        assert.equal(pending.taskId, taskId)
        assert.ok(pending.threadId)
        await control.command('activateSystemNotification', 'body', {
          value: 'wework://tasks/' + [deviceId, taskId].map(encodeURIComponent).join('/'),
        })
        await waitForWorkbenchDebugState(
          control,
          snapshot => {
            const current = currentRuntimeTaskFromDebugSnapshot(snapshot)
            return current?.taskId === taskId && current.deviceId === deviceId
          },
          'The cloud approval must open its original task on the selected device',
          uiTimeoutMs
        )
        await control.command('waitFor', QUESTION, { text: filename(decision) })
        assert.equal(
          Number(await control.command('getElementCount', `[data-testid^="${OPTION}"]`)),
          2
        )
        await control.command('waitFor', '[data-testid="user-message-content"]', { text: message })
        const displayed = await control.command('getText', '[data-testid="user-message-content"]')
        assert.ok(!displayed.includes(prompt(decision)), 'Internal instructions must stay hidden')
        assert.equal(await control.command('getText', QUESTION + ' strong.text-destructive'), 'rm')
        if (decision === 'allow') {
          const guidance = await rpc('runtime.tasks.guidance', {
            address: { deviceId, taskId },
            message: FOLLOW_UP,
            clientGuidanceId: FOLLOW_UP,
          })
          assert.equal(guidance.accepted, true)
          await control.command('waitFor', QUESTION, { text: filename(decision) })
          assert.equal((await readTask()).interactionStatus, 'waitingForUserInput')
        }
        await access(cleanup)
        await assert.rejects(access(file), { code: 'ENOENT' })
        const option = decision === 'allow' ? 0 : 1
        await control.command('clickWhenEnabled', `[data-testid="${OPTION}${option}"]`)
        await control.command('waitFor', QUESTION, { visible: false })
        const settled = await waitForValue(
          readTask,
          task => ['done', 'cancelled'].includes(task.status) && !task.interactionStatus,
          'The cloud action did not settle after the user answered',
          modelResponseTimeoutMs
        )
        assert.equal(settled.threadId, pending.threadId)
        if (decision === 'allow') {
          assert.equal(settled.status, 'done')
          await control.command('waitFor', '[data-testid="message-assistant"]', { text: COMPLETED })
          await access(file)
          await assert.rejects(access(cleanup), { code: 'ENOENT' })
        } else {
          await access(cleanup)
          await assert.rejects(access(file), { code: 'ENOENT' })
        }
        console.log(
          '[desktop-e2e] cloud stand-in action confirmation',
          JSON.stringify({ decision, deviceId, taskId })
        )
      }
    },
  }
}
