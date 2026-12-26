import assert from 'node:assert/strict'
import { createCloudConfigModelService } from '../modules/cloud-config-model-service.mjs'
import {
  openRecoveryTask,
  verifyInterruptedTaskRecovery,
} from '../modules/interrupted-task-recovery.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { createSingleRootLocalProject, DEFAULT_STEP_TIMEOUT_MS } from '../modules/shared.mjs'

import { waitForValue } from '../modules/workspace-agent-setup.mjs'

const MODEL = 'gpt-6.1-sol'
const USER_ID = 9001

export function createDesktopScenario({ workspacePath }) {
  const model = createCloudConfigModelService()
  let restartDesktopApp

  return {
    prepareApp: model.prepareApp,
    attachServer: model.attachServer,
    handleHttp: model.handleHttp,
    close: model.close,
    diagnostics: model.diagnostics,
    setRestartDesktopApp(restart) {
      restartDesktopApp = restart
    },
    async verify(control) {
      const projectId = await createSingleRootLocalProject(
        control,
        workspacePath,
        'interrupted-task-recovery'
      )
      const rpc = (method, params) =>
        requestExecutor(control, method, params, DEFAULT_STEP_TIMEOUT_MS)
      const receipt = async taskId =>
        rpc('runtime.tasks.commands.get', { taskId, commandId: taskId, userId: USER_ID })

      async function start(name, responses, command = true) {
        const taskId = `restart-${name}`
        const prompt = `WEWORK_RESTART_${name.toUpperCase()}`
        const plan = model.plan(prompt, responses)
        const payload = {
          taskId,
          ...(command ? { commandId: taskId } : {}),
          clientUserMessageId: `${taskId}-user`,
          title: prompt,
          message: prompt,
          runtime: 'codex',
          workspacePath,
          modelSelection: {
            modelName: MODEL,
            modelType: 'runtime',
            options: { runnerModelProvider: 'openai' },
          },
          executionRequest: {
            task_id: taskId,
            subtask_id: `${taskId}-input`,
            user_id: USER_ID,
            prompt,
            new_session: true,
            project_workspace_path: workspacePath,
            bot: [{ shell_type: 'Codex', name: 'Restart recovery' }],
            model_config: {
              model_id: MODEL,
              model_provider: 'openai',
              wework_model_kind: 'codex-official',
            },
          },
        }
        const created = await rpc('runtime.tasks.create', payload)
        assert.equal(created.accepted, true)
        return {
          payload,
          prompt,
          plan,
          address: { deviceId: created.deviceId, taskId },
          receipt: () => receipt(taskId),
        }
      }

      // Desktop messages carry a client message identity without an RPC command ID.
      const desktop = await start('desktop', [{ hold: true }, { text: 'First recovered' }], false)
      const { taskId } = desktop.address
      const task = async () => (await rpc('runtime.tasks.get', { taskId })).task
      const waitForModel = plan =>
        waitForValue(
          task,
          value => value?.threadId && plan.count === 1,
          'Desktop message did not start in its native thread',
          DEFAULT_STEP_TIMEOUT_MS
        )
      const original = await waitForModel(desktop.plan)
      const followup = 'WEWORK_DESKTOP_FOLLOWUP'
      async function restart(shutdown) {
        const forced = shutdown === 'forced'
        let plan = desktop.plan
        if (forced) {
          plan = model.plan(followup, [{ hold: true }, { text: 'Follow-up recovered' }])
          const sent = await rpc('runtime.tasks.send', {
            taskId,
            workspacePath,
            message: followup,
            clientUserMessageId: 'desktop-followup',
            executionRequest: {
              ...desktop.payload.executionRequest,
              subtask_id: 'desktop-followup',
              new_session: false,
              prompt: followup,
            },
          })
          assert.equal(sent.accepted, true)
          await waitForModel(plan)
        }
        await restartDesktopApp({ forceStop: forced })
        const restored = await waitForValue(
          task,
          value => value?.status === 'done' && plan.count === 2,
          `Desktop message without commandId did not resume after ${shutdown} restart`,
          DEFAULT_STEP_TIMEOUT_MS
        )
        assert.equal(restored.threadId, original.threadId)
      }

      await verifyInterruptedTaskRecovery({
        control,
        completedText: 'Finished before restart',
        finalText: 'WEWORK_RESTART_CONTINUATION_COMPLETE',
        requireNativeReceiptEvidence: false,
        start,
        cancel: ({ taskId }) => rpc('runtime.tasks.cancel', { taskId }),
        restart,
        reopen: ({ taskId }) => openRecoveryTask(control, projectId, taskId),
        load: async ({ taskId }) => (await rpc('runtime.tasks.get', { taskId })).task,
        readTranscript: address => rpc('runtime.tasks.transcript', { address, refresh: true }),
      })
      const history = await rpc('runtime.tasks.transcript', {
        address: desktop.address,
        refresh: true,
      })
      assert.deepEqual(
        history.messages.filter(m => m.role === 'user').map(m => m.content),
        [desktop.prompt, followup]
      )
    },
  }
}
