import assert from 'node:assert/strict'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  DEFAULT_STEP_TIMEOUT_MS,
  selectE2EModel,
} from './shared.mjs'
import { RECOVERY_ASSISTANT, verifyInterruptedTaskRecovery } from './interrupted-task-recovery.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

export async function verifyCloudInterruptedTaskRecovery({
  cloud,
  control,
  model,
  modelId,
  project,
  userId,
}) {
  const startedAt = Date.now()
  const { open, readTask, request } = project
  const readReceipt = (address, commandId) =>
    request('runtime.tasks.commands.get', { taskId: address.taskId, commandId, userId })

  async function start(name, rounds) {
    const prompt = `WEWORK_CLOUD_RESTART_${name.toUpperCase()}`
    const plan = model.plan(prompt, rounds, 'cloud')
    await open()
    await selectE2EModel(control, modelId, 'GPT-6.1 Sol', ACTIVE_WORKBENCH_SELECTOR, 'openai')
    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, { value: prompt })
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
      { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    )
    await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`, {
      text: prompt,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    const address = await readTask()
    const commandId = await waitForValue(
      () => request('runtime.tasks.transcript', { address, refresh: true }),
      transcript =>
        transcript.messages?.find(message => message.role === 'user' && message.content === prompt)
          ?.clientUserMessageId,
      `The cloud ${name} story did not expose its accepted user message identity`,
      DEFAULT_STEP_TIMEOUT_MS
    )
    return { address, prompt, plan, receipt: () => readReceipt(address, commandId) }
  }

  const completedText = 'WEWORK_CLOUD_ORDINARY_DONE_BEFORE_RESTART'
  const taskIds = await verifyInterruptedTaskRecovery({
    control,
    completedText,
    finalText: 'WEWORK_CLOUD_RESTART_CONTINUATION_COMPLETE',
    start,
    cancel: () =>
      control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="pause-response-button"]`,
        { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
      ),
    restart: shutdown => cloud.restartCloudExecutor({ shutdown }),
    reopen: ({ taskId }) =>
      control.command('clickWhenEnabled', `[data-testid="runtime-local-task-row-${taskId}"]`, {
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }),
    load: async address => (await request('runtime.tasks.get', { address })).task,
    readTranscript: address => request('runtime.tasks.transcript', { address, refresh: true }),
    verifyCompletedOutput: () =>
      control.command('waitFor', RECOVERY_ASSISTANT, {
        text: completedText,
        timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
      }),
    async verifyReopenedAddress(address) {
      assert.deepEqual(await readTask(), address)
    },
    reportResume(shutdown, { deviceId, taskId }) {
      console.info('[desktop-e2e] Cloud ordinary task resumed', { shutdown, deviceId, taskId })
    },
  })
  console.info('[desktop-e2e] Cloud ordinary task recovery verified', {
    durationMs: Date.now() - startedAt,
    ...taskIds,
  })
}
