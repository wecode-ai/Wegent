import assert from 'node:assert/strict'
import { readCloudProjectTask } from './cloud-attachment-flow.mjs'
import { createCloudProjectFixture } from './cloud-checkpoint-flows.mjs'
import { withCloudRuntimeRequest } from './cloud-runtime-request.mjs'
import { verifyRestoredQueuedTask } from './interrupted-task-recovery.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  CLOUD_DEVICE_ID,
  DEFAULT_STEP_TIMEOUT_MS,
  selectE2EModel,
} from './shared.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'
import { waitForWorkbenchDebugState } from './workspace-flows.mjs'

const FINISH = 'WEWORK_CLOUD_QUOTA_GOAL_COMPLETE'
const TIMEOUT = 60_000
const ORDINARY_TASK = 'WEWORK_CLOUD_ORDINARY_QUOTA'
const SUCCESSOR = 'WEWORK_CLOUD_ORDINARY_AFTER_CANCEL'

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
  const open = () =>
    control.command(
      'clickWhenEnabled',
      `${projectRowSelector} [data-testid="project-new-conversation-button"]`
    )
  const send = async message => {
    await control.command('fill', composerSelector, { value: message })
    await control.command(
      'clickWhenEnabled',
      `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`
    )
  }
  const goals = []
  for (const action of ['continue', 'paused', 'clear']) {
    if (goals.length) await open()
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
    await send(marker)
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
    bindPlanToNativeConversation(plan)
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

  await open()
  const ordinary = model.plan(
    ORDINARY_TASK,
    [{ usageLimit: enterQuotaWait }, { text: ORDINARY_TASK + '_OBSOLETE' }],
    'cloud'
  )
  await selectE2EModel(control, modelId, 'GPT-6.1 Sol', ACTIVE_WORKBENCH_SELECTOR, 'openai')
  await send(ORDINARY_TASK)
  await control.command('waitFor', '[data-testid="runtime-quota-wait-status"]', {
    timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
  })
  const ordinaryAddress = await readCloudProjectTask(control, cloud, workspacePath)
  const ordinaryInitial = await readQueuedTask(request, ordinaryAddress)
  assert.ok(ordinaryInitial.threadId, 'The ordinary cloud task must have a native thread')
  assert.equal(ordinary.count, 1)
  bindPlanToNativeConversation(ordinary)
  const reopenOrdinaryTask = async () => {
    await control.command(
      'clickWhenEnabled',
      `[data-testid="runtime-local-task-row-${ordinaryAddress.taskId}"]`,
      { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
    )
    await control.command('waitFor', `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-user"]`, {
      text: ORDINARY_TASK,
      timeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    })
    await waitForWorkbenchDebugState(
      control,
      snapshot => {
        const active = snapshot.pane?.currentRuntimeTask ?? snapshot.workbench?.currentRuntimeTask
        return (
          active?.deviceId === ordinaryAddress.deviceId && active?.taskId === ordinaryAddress.taskId
        )
      },
      'The stopped cloud conversation did not regain the active task address'
    )
    assert.deepEqual(await readCloudProjectTask(control, cloud, workspacePath), ordinaryAddress)
  }

  return {
    predictionProject: {
      request,
      open,
      readTask: () => readCloudProjectTask(control, cloud, workspacePath),
      logPath: cloud.remoteExecutorLogPath,
    },
    async verifyDurableWait() {
      const [{ address, goal, initial, plan }] = goals
      await verifyRestoredQueuedTask({
        readQueuedTask: () => readQueuedTask(request, address),
        originalThreadId: initial.threadId,
        plan,
      })
      const { goal: restored } = await request('runtime.tasks.goal.get', { address })
      assert.equal(restored.threadId, goal.threadId)
      assert.equal(plan.count, 1)

      await verifyRestoredQueuedTask({
        readQueuedTask: () => readQueuedTask(request, ordinaryAddress),
        originalThreadId: ordinaryInitial.threadId,
        plan: ordinary,
      })
      await reopenOrdinaryTask()
      await control.command(
        'clickWhenEnabled',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="cancel-quota-recovery"]`,
        { timeoutMs: DEFAULT_STEP_TIMEOUT_MS }
      )
      await waitForValue(
        () => readTask(request, ordinaryAddress),
        task => task && !task.running && !task.runtimeHandle?.quotaWait,
        'Cancelling the cloud conversation did not remove its durable quota wait',
        DEFAULT_STEP_TIMEOUT_MS
      )
      assert.equal(ordinary.count, 1)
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
      assert.ok(
        plan.calls[1].at >= initial.runtimeHandle.quotaWait.resumeAt,
        'Cloud Goal recovery ran before the usage window reset'
      )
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

      assert.equal(ordinary.count, 1, 'The cancelled cloud conversation retried after quota reset')
      assert.equal((await readTask(request, ordinaryAddress)).runtimeHandle?.quotaWait, undefined)
      const successorReply = SUCCESSOR + '_COMPLETE'
      const successor = model.plan(SUCCESSOR, [{ text: successorReply }], 'cloud')
      await reopenOrdinaryTask()
      await send(SUCCESSOR)
      const resumed = await waitForValue(
        () => readTask(request, ordinaryAddress),
        task => task?.status === 'done' && successor.count === 1,
        'A successor did not finish in the cancelled cloud conversation',
        TIMEOUT
      )
      assert.equal(resumed.threadId, ordinaryInitial.threadId)
      assert.equal(resumed.runtimeHandle?.quotaWait, undefined)
      const history = await request('runtime.tasks.transcript', {
        address: ordinaryAddress,
        refresh: true,
      })
      assert.deepEqual(
        history.messages.filter(message => message.role === 'user').map(message => message.content),
        [ORDINARY_TASK, SUCCESSOR]
      )
      const replies = history.messages
        .filter(message => message.role === 'assistant')
        .map(message => message.content)
      assert.equal(replies.filter(content => content === successorReply).length, 1)
      assert.ok(!replies.includes(ORDINARY_TASK + '_OBSOLETE'))
      assert.equal(ordinary.count, 1)
    },
  }
}

function bindPlanToNativeConversation(plan) {
  // Other tasks can read the prompt through tools. Only the original Codex
  // conversation can consume the remaining rounds of this plan.
  const promptCacheKey = plan.calls[0].body.prompt_cache_key
  assert.ok(typeof promptCacheKey === 'string' && promptCacheKey.length)
  plan.promptCacheKey = promptCacheKey
}

async function readTask(request, address) {
  return (await request('runtime.tasks.get', { address })).task
}

function readQueuedTask(request, address) {
  return waitForValue(
    () => readTask(request, address),
    task => task?.status === 'queued' && !task.running && Boolean(task.runtimeHandle?.quotaWait),
    `Cloud task ${address.taskId} did not enter its durable quota wait`,
    TIMEOUT
  )
}
