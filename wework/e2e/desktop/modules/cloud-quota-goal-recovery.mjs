import assert from 'node:assert/strict'
import { readCloudProjectTask } from './cloud-attachment-flow.mjs'
import { createCloudProjectFixture } from './cloud-checkpoint-flows.mjs'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_DEVICE_ID,
  DEFAULT_STEP_TIMEOUT_MS,
  selectE2EModel,
} from './shared.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'

const FINISH = 'WEWORK_CLOUD_QUOTA_GOAL_COMPLETE'
const TIMEOUT = 60_000

export async function queueCloudQuotaGoals({
  cloud,
  control,
  model,
  modelId,
  enterQuotaWait,
  workspacePath,
}) {
  const { composerSelector, projectRowSelector } = await createCloudProjectFixture(
    control,
    workspacePath,
    modelId,
    'GPT-6.1 Sol'
  )
  const request = (method, params) =>
    withCloudRuntimeRequest(cloud, rpc => rpc(method, params, CLOUD_DEVICE_ID))
  const goals = []
  for (const action of ['continue', 'paused', 'clear']) {
    if (goals.length) {
      await control.command(
        'clickWhenEnabled',
        `${projectRowSelector} [data-testid="project-new-conversation-button"]`
      )
    }
    const marker = `WEWORK_CLOUD_QUOTA_GOAL_${action}`
    const plan = model.plan(
      marker,
      [
        { usageLimit: enterQuotaWait },
        { text: `${marker}_RESUMED` },
        { tool: { name: 'update_goal', arguments: { status: 'complete' } } },
        { text: FINISH },
      ],
      'cloud'
    )
    await selectE2EModel(control, modelId, 'GPT-6.1 Sol', ACTIVE_WORKBENCH_SELECTOR, 'openai')
    await control.command(
      'click',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="add-context-button"]`
    )
    await control.command('click', '[data-testid="set-goal-button"]')
    await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="goal-draft-pill"]`)
    await control.command('fill', composerSelector, { value: marker })
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
    )
    await control.command('waitFor', '[data-testid="runtime-quota-wait-status"]', {
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    const address = await readCloudProjectTask(control, cloud, workspacePath)
    const initial = await readQueuedTask(request, address)
    const { goal } = await request('runtime.tasks.goal.get', { address })
    assert.ok(goal.threadId, 'The queued Goal must have a native thread')
    assert.equal(goal.objective, marker)
    assert.ok(['blocked', 'usageLimited'].includes(goal.status))
    assert.equal(plan.count, 1)
    goals.push({ action, address, goal, initial, marker, plan })
    if (action !== 'continue') {
      const updated = await request(
        action === 'clear' ? 'runtime.tasks.goal.clear' : 'runtime.tasks.goal.set',
        { address, ...(action === 'paused' ? { status: 'paused' } : {}) }
      )
      assert.equal(updated.accepted, true, updated.error)
      if (action === 'clear') assert.equal(updated.cleared, true)
      else assert.equal(updated.goal.status, 'paused')
    }
  }

  return {
    predictionProject: {
      request,
      open: () =>
        control.command(
          'clickWhenEnabled',
          projectRowSelector + ' [data-testid="project-new-conversation-button"]'
        ),
      readTask: () => readCloudProjectTask(control, cloud, workspacePath),
      logPath: cloud.remoteExecutorLogPath,
    },
    async verifyDurableWait() {
      const [{ address, goal, plan }] = goals
      await readQueuedTask(request, address)
      const { goal: restored } = await request('runtime.tasks.goal.get', { address })
      assert.equal(restored.threadId, goal.threadId)
      assert.equal(plan.count, 1)
    },
    async verifyAfterReset() {
      const [{ address, goal, initial, marker, plan }, ...stopped] = goals
      const completed = await waitForValue(
        () => readTask(request, address),
        task => task?.status === 'done' && plan.count === 4,
        'The cloud Goal did not resume and complete after quota reset',
        TIMEOUT
      )
      assert.equal(completed.threadId, goal.threadId)
      assert.ok(plan.calls[1].at >= initial.resumeAt)
      for (const call of plan.calls) assert.equal(call.body.model, modelId)
      const { goal: finalGoal } = await request('runtime.tasks.goal.get', { address })
      assert.equal(finalGoal.status, 'complete')
      assert.equal(finalGoal.createdAt, goal.createdAt)
      const transcript = await request('runtime.tasks.transcript', { address, refresh: true })
      assert.deepEqual(
        transcript.messages
          .filter(message => message.role === 'user')
          .map(message => message.content),
        [marker]
      )
      assert.ok(
        transcript.messages.some(
          message => message.role === 'assistant' && message.content === FINISH
        )
      )

      for (const goal of stopped) {
        const { address, action, plan } = goal
        assert.equal((await readTask(request, address)).runtimeHandle?.quotaWait, undefined)
        const { goal: current } = await request('runtime.tasks.goal.get', { address })
        assert.equal(current?.status ?? null, action === 'clear' ? null : 'paused')
        assert.equal(plan.count, 1, `The ${action} cloud Goal consumed another model request`)
      }
    },
  }
}

async function readTask(request, address) {
  return (await request('runtime.tasks.get', { address })).task
}

function readQueuedTask(request, address) {
  return waitForValue(
    () => readTask(request, address),
    task => task?.status === 'queued' && !task.running && task.runtimeHandle?.quotaWait,
    `Cloud task ${address.taskId} did not enter its durable quota wait`,
    TIMEOUT
  )
}
