import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isReplyPredictionRequest, requestContainsToolOutput } from './response-protocol.mjs'
import { shellCommandResponse } from './shell-command-response.mjs'
import {
  approvedWriteEvents,
  configureStandInManualReview,
  createStandInWriteApprovalTask,
  verifyStandInWriteApproval,
} from './stand-in-write-approval.mjs'
import {
  currentRuntimeTaskFromDebugSnapshot,
  waitForWorkbenchDebugState,
} from './workspace-flows.mjs'

const FOLLOW_UP = 'CLOUD_STAND_IN_CONFIRMATION_FOLLOW_UP'
const CLEANUP = 'cloud-action-pending.tmp'
const COMPLETED = '已在云端按单次确认完成操作。'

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
      return approvedWriteEvents(body, call, FOLLOW_UP, COMPLETED, decision)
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
      await configureStandInManualReview(rpc, userId, settings)
      for (const decision of ['cancel', 'allow']) {
        const taskId = `cloud-action-confirmation-${decision}`
        const file = join(workspacePath, filename(decision))
        const message = '请在所选云端项目创建验证文件，操作前先让我确认。'
        await createStandInWriteApprovalTask(rpc, {
          userId,
          deviceId,
          roleId: settings.roles[0].id,
          projectId,
          taskId,
          turnId: `${taskId}-turn`,
          title: `云端助理操作确认 ${decision}`,
          workspacePath,
          message,
          prompt: prompt(decision),
          clientUserMessageId: `${taskId}-input`,
          model,
        })
        await verifyStandInWriteApproval(control, {
          taskId,
          readTask: async () => (await rpc('runtime.tasks.get', { taskId })).task,
          async openTask() {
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
          },
          message,
          prompt: prompt(decision),
          questionText: filename(decision),
          file,
          cleanupFile: cleanup,
          decision,
          submitGuidance:
            decision === 'allow'
              ? () =>
                  rpc('runtime.tasks.guidance', {
                    address: { deviceId, taskId },
                    message: FOLLOW_UP,
                    clientGuidanceId: FOLLOW_UP,
                  })
              : undefined,
          completion: COMPLETED,
          uiTimeoutMs,
          modelResponseTimeoutMs,
        })
        console.log(
          '[desktop-e2e] cloud stand-in action confirmation',
          JSON.stringify({ decision, deviceId, taskId })
        )
      }
      const current = await rpc('runtime.stand_in.personal.get', { userId })
      await rpc('runtime.stand_in.personal.save', {
        userId,
        settings: {
          ...current,
          roles: current.roles.map(role =>
            role.id === settings.roles[0].id
              ? { ...role, taskPermissions: settings.roles[0].taskPermissions }
              : role
          ),
        },
      })
    },
  }
}
