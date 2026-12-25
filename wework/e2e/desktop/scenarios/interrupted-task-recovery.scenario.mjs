import assert from 'node:assert/strict'
import { createCloudConfigModelService } from '../modules/cloud-config-model-service.mjs'
import { verifyInterruptedTaskRecovery } from '../modules/interrupted-task-recovery.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { createSingleRootLocalProject, DEFAULT_STEP_TIMEOUT_MS } from '../modules/shared.mjs'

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
      await createSingleRootLocalProject(control, workspacePath, 'interrupted-task-recovery')
      const rpc = (method, params) =>
        requestExecutor(control, method, params, DEFAULT_STEP_TIMEOUT_MS)
      const receipt = async taskId =>
        rpc('runtime.tasks.commands.get', { taskId, commandId: taskId, userId: USER_ID })

      async function start(name, responses) {
        const taskId = `restart-${name}`
        const prompt = `WEWORK_RESTART_${name.toUpperCase()}`
        const plan = model.plan(prompt, responses)
        const created = await rpc('runtime.tasks.create', {
          taskId,
          commandId: taskId,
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
        })
        assert.equal(created.accepted, true)
        return {
          prompt,
          plan,
          address: { deviceId: created.deviceId, taskId },
          receipt: () => receipt(taskId),
        }
      }

      await verifyInterruptedTaskRecovery({
        control,
        completedText: 'Finished before restart',
        finalText: 'WEWORK_RESTART_CONTINUATION_COMPLETE',
        requireNativeReceiptEvidence: false,
        start,
        cancel: ({ taskId }) => rpc('runtime.tasks.cancel', { taskId }),
        restart: shutdown => restartDesktopApp({ forceStop: shutdown === 'forced' }),
        reopen: async ({ taskId }) => {
          await control.command('setExpanded', '[data-testid="project-item-button"]', {
            value: 'true',
            visible: true,
            timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
          })
          await control.command(
            'clickWhenEnabled',
            `[data-testid="runtime-local-task-open-${taskId}"]`,
            {
              visible: true,
              timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
            }
          )
        },
        load: async ({ taskId }) => (await rpc('runtime.tasks.get', { taskId })).task,
        readTranscript: address => rpc('runtime.tasks.transcript', { address, refresh: true }),
      })
    },
  }
}
