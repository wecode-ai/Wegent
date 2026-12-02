import assert from 'node:assert/strict'
import { createCloudConfigModelService } from '../modules/cloud-config-model-service.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  createSingleRootLocalProject,
  DEFAULT_STEP_TIMEOUT_MS,
} from '../modules/shared.mjs'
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
      await createSingleRootLocalProject(control, workspacePath, 'interrupted-task-recovery')
      const rpc = (method, params) =>
        requestExecutor(control, method, params, DEFAULT_STEP_TIMEOUT_MS)
      const task = async taskId => (await rpc('runtime.tasks.get', { taskId })).task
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
        return { taskId, prompt, plan, address: { deviceId: created.deviceId, taskId } }
      }

      const completed = await start('completed', [{ text: 'Finished before restart' }])
      await waitForValue(
        () => receipt(completed.taskId),
        value => value.state === 'settled',
        'The completed command did not settle before restart',
        DEFAULT_STEP_TIMEOUT_MS
      )
      const cancelled = await start('cancelled', [{ hold: true }])
      await waitForValue(
        () => receipt(cancelled.taskId),
        value => value.state === 'started' && cancelled.plan.count === 1,
        'The command to cancel did not reach the model',
        DEFAULT_STEP_TIMEOUT_MS
      )
      await rpc('runtime.tasks.cancel', { taskId: cancelled.taskId })
      await waitForValue(
        () => receipt(cancelled.taskId),
        value => value.state === 'cancelled',
        'The cancelled command did not settle before restart',
        DEFAULT_STEP_TIMEOUT_MS
      )

      const finalText = 'WEWORK_RESTART_CONTINUATION_COMPLETE'
      const interrupted = await start('interrupted', [
        { hold: true },
        { hold: true },
        { hold: true, text: finalText },
      ])
      const before = await waitForValue(
        () => receipt(interrupted.taskId),
        value => value.state === 'started' && interrupted.plan.count === 1,
        'The interrupted task did not durably bind its first native turn',
        DEFAULT_STEP_TIMEOUT_MS
      )
      const [, threadId] = before.native
      let previousTurnId = before.native[2]
      for (const [index, forceStop] of [false, true].entries()) {
        await restartDesktopApp({ forceStop })
        const resumed = await waitForValue(
          () => receipt(interrupted.taskId),
          value => value.state === 'started' && interrupted.plan.count === index + 2,
          `The ordinary task did not continue after a ${forceStop ? 'forced' : 'normal'} exit`,
          DEFAULT_STEP_TIMEOUT_MS
        )
        assert.equal(resumed.native[1], threadId)
        assert.notEqual(resumed.native[2], previousTurnId)
        assert.equal(resumed.commandFingerprint, before.commandFingerprint)
        previousTurnId = resumed.native[2]
      }

      interrupted.plan.rounds[2].release()
      await waitForValue(
        () => receipt(interrupted.taskId),
        value => value.state === 'settled',
        'The continued command did not settle in its original conversation',
        DEFAULT_STEP_TIMEOUT_MS
      )
      assert.equal((await task(interrupted.taskId)).threadId, threadId)
      await control.command('click', `[data-testid="runtime-local-task-row-${interrupted.taskId}"]`)
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
        {
          text: finalText,
          timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
        }
      )
      const transcript = await rpc('runtime.tasks.transcript', {
        address: interrupted.address,
        refresh: true,
      })
      assert.deepEqual(
        transcript.messages
          .filter(message => message.role === 'user')
          .map(message => message.content),
        [interrupted.prompt],
        'Recovery must retain exactly one copy of the user message'
      )
      assert.equal(interrupted.plan.count, 3)
      assert.equal(completed.plan.count, 1, 'Restart reran completed work')
      assert.equal(cancelled.plan.count, 1, 'Restart reran cancelled work')
    },
  }
}
