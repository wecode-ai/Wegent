import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createMergeStory } from '../modules/conversation-event-merge.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import {
  CONVERSATION_EVENT_PROVIDER as PROVIDER,
  createConversationEventSource,
} from '../modules/conversation-event-source.mjs'
import {
  createConversationEventModel,
  findEventFact as find,
  PREEXISTING_CHECKS_HEAD,
  PREEXISTING_CHECKS_TOPIC,
  WORKFLOW_CONFLICT_TOPIC,
} from '../modules/conversation-event-model.mjs'
import { modelRequestTexts } from '../modules/model-tool-output.mjs'
import { waitForValue } from '../modules/workspace-agent-setup.mjs'
import { setNativeCatalogOverride } from '../modules/model-catalog-recovery.mjs'
import { readConversationEventReceipt } from '../modules/conversation-event-receipt.mjs'
import { readPersistedRuntimeWorkTask } from '../modules/runtime-task-evidence.mjs'
import { createEventHumanWait } from '../modules/conversation-event-human-wait.mjs'
import {
  ACTIVE_COMPOSER_SELECTOR,
  ACTIVE_SEND_BUTTON_SELECTOR,
  ACTIVE_WORKBENCH_SELECTOR,
  DEFAULT_MODEL_ID,
  DEFAULT_MODEL_LABEL,
  MODEL_PROVIDER_ID,
  createSingleRootLocalProject,
  selectE2EModel,
} from '../modules/shared.mjs'
import {
  assistantMessage,
  createSse,
  handleEmptyReplyPrediction,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const MARKER = 'WEWORK_CONVERSATION_EVENT'
const QUEUED_AFTER_SUBSCRIPTION = `${MARKER}_QUEUED_AFTER_SUBSCRIPTION`
const CONTROL_MCP_IDLE_TTL_MS = 1000

function latestWaitingSubscriptions(body) {
  const snapshot = body.input.findLast(
    item =>
      item.type === 'message' &&
      item.role === 'user' &&
      item.content?.[0]?.text === '[tool_result without a matching tool_call]'
  )
  assert.ok(snapshot, 'The model must receive a waiting subscription snapshot')
  assert.equal(snapshot.content[1]?.type, 'input_text', 'The snapshot must be model-visible text')
  return JSON.parse(snapshot.content[1].text)
}

export function createDesktopScenario(options, { controlContextOnly = false } = {}) {
  const source = createConversationEventSource(options)
  const {
    resultDir,
    executorHome,
    workspacePath,
    uiTimeoutMs,
    modelResponseTimeoutMs,
    workbenchReadyTimeoutMs,
    captureScreenshot,
    restartDesktopApp,
  } = options
  let mergeStory
  let active = false
  let phase = 'ordinary'
  let modelRequests = 0
  let cancellationEvidence = null
  let questionOutput
  let sequence = 0
  let busyResponse
  let busyStarted = false
  let ownerResponse
  let resumedGoalDeadline
  let goalCompletionItemId
  const releaseBusy = () => {
    if (!busyResponse) return
    const { response, id } = busyResponse
    busyResponse = undefined
    response.end(
      createSse([assistantMessage(`${MARKER}_workflow_BUSY_FINISHED`), responseCompleted(id)])
    )
  }
  const rpc = (control, method, params) => requestExecutor(control, method, params, uiTimeoutMs)
  const human = createEventHumanWait({ ...options, rpc })
  const { events: modelEvents, completed } = createConversationEventModel({
    markerPrefix: MARKER,
    providerId: PROVIDER,
    onEvent: messageId => human.eventStarted(messageId),
    onQuestion: output => {
      questionOutput = output
    },
  })
  let events = []
  const failedAt = new Date(Date.now() - 60000).toISOString()
  const failedChecks = {
    id: 'preexisting-checks-failure',
    objectId: PREEXISTING_CHECKS_TOPIC,
    version: PREEXISTING_CHECKS_HEAD,
    eventType: 'git.event',
    topicId: PREEXISTING_CHECKS_TOPIC,
    text: `${MARKER}_preexisting_checks_EVENT_RECEIVED`,
    at: failedAt,
    external: {
      eventType: 'tracked.status',
      payload: {
        headRefOid: PREEXISTING_CHECKS_HEAD,
        statusCheckRollup: { state: 'FAILURE' },
        failedAt,
      },
    },
  }
  const saveEvents = () => source.publishEvents(events, [failedChecks])
  const event = (
    id,
    text,
    topicId = phase === 'review_feedback'
      ? PREEXISTING_CHECKS_TOPIC
      : phase === 'workflow_conflict'
        ? WORKFLOW_CONFLICT_TOPIC
        : 'release-document'
  ) => ({
    id,
    eventType: ['review_feedback', 'workflow_conflict'].includes(phase)
      ? 'git.event'
      : 'message.received',
    topicId,
    text,
    at: new Date().toISOString(),
    ...(phase === 'review_feedback'
      ? {
          objectId: PREEXISTING_CHECKS_TOPIC,
          version: id,
          external: { eventType: 'tracked.review_feedback', payload: { body: 'Review feedback' } },
        }
      : phase === 'workflow'
        ? {
            objectId: WORKFLOW_CONFLICT_TOPIC,
            version: id,
            external: {
              eventType: 'tracked.workflow_run',
              payload: {
                id: 44231414768,
                head_sha: 'a'.repeat(40),
                status: 'completed',
                conclusion: 'failure',
              },
            },
          }
        : phase === 'workflow_conflict'
          ? {
              objectId: WORKFLOW_CONFLICT_TOPIC,
              version: id,
              external: {
                eventType: 'tracked.workflow_run_pr_conflict',
                url: 'https://github.com/org/repo/pull/17',
                payload: { id: 44231414768, head_sha: 'a'.repeat(40), run_attempt: 1 },
              },
            }
          : {}),
  })

  async function verifyWorkflowReplay(control, getTask, originalEvent) {
    phase = 'workflow_replay'
    const marker = `${MARKER}_${phase}`
    const subscription = (task, key) =>
      task.runtimeHandle?.connectionEventSubscriptions?.find(item => item.subscription_key === key)
    const { taskId } = (await getTask()).task
    const readReceipt = key => readConversationEventReceipt(executorHome, taskId, key)
    const original = readReceipt(`${MARKER}_workflow`)
    assert.equal(original?.status, 'delivered')
    assert.ok(original.operationId)

    await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
      value: `${marker} 通过另一条监听核对同一工作流结果。`,
    })
    await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, { enabled: true })
    await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
    const before = await waitForValue(
      async () => (await getTask()).task,
      task => !task.running && subscription(task, marker)?.status === 'armed',
      'The second workflow subscription must be armed in the idle original thread',
      modelResponseTimeoutMs
    )
    assert.notEqual(subscription(before, marker).observation_id, original.observationId)
    const beforeTurnId = before.executionState.turnId ?? before.executionState.latestTurnId
    assert.ok(beforeTurnId)
    const requestsBefore = modelRequests
    // Independent collectors may report the same object version at different times.
    events.push({
      ...originalEvent,
      text: `${marker}_EVENT_RECEIVED`,
      at: new Date().toISOString(),
    })
    await saveEvents()
    const replay = await waitForValue(
      async () => readReceipt(marker),
      item => ['delivered', 'needs_attention', 'error'].includes(item?.status) && item,
      'The idle conversation must settle the duplicate workflow event',
      30000
    )
    const journal = JSON.parse(
      await readFile(join(executorHome, 'runtime-work/control-operations.json'), 'utf8')
    )
    const receipt = journal.operations[replay.operationId]
    assert.equal(replay.status, 'delivered', JSON.stringify(receipt?.error ?? replay))
    assert.equal(replay.errorCode, null)
    assert.notEqual(replay.operationId, original.operationId)
    assert.equal(receipt?.delivery_status, 'accepted')
    assert.equal(receipt.result.commandId, original.operationId)
    await control.command('waitFor', '[data-testid="connection-event-status"]', { visible: false })
    const { task: after } = await getTask()
    assert.equal(after.threadId, before.threadId)
    assert.equal(after.executionState.turnId ?? after.executionState.latestTurnId, beforeTurnId)
    assert.equal(modelRequests, requestsBefore, 'A replay must not trigger a second model turn')
  }

  async function verifyResumedGoalControlContext(control) {
    active = true
    phase = 'resumed_goal_seed'
    const taskId = 'resumed-goal-control-context'
    const prompt = `${MARKER}_${phase}`
    const created = await rpc(control, 'runtime.tasks.create', {
      taskId,
      workspacePath,
      runtime: 'codex',
      message: prompt,
      modelSelection: {
        modelName: DEFAULT_MODEL_ID,
        modelType: 'runtime',
        options: { codexProviderId: MODEL_PROVIDER_ID, codexProviderType: 'custom' },
      },
      executionRequest: {
        task_id: taskId,
        subtask_id: `${taskId}-initial`,
        user_id: 9001,
        prompt,
        new_session: true,
        bot: [{ shell_type: 'Codex' }],
        model_config: { model_id: DEFAULT_MODEL_ID, model_provider: MODEL_PROVIDER_ID },
      },
    })
    assert.equal(created.accepted, true, JSON.stringify(created))
    const getTask = () => rpc(control, 'runtime.tasks.get', { taskId })
    const initial = await waitForValue(
      getTask,
      result => result.task?.threadId && !result.task.running && result.task.status === 'done',
      'The initial native conversation must complete before Goal activation',
      modelResponseTimeoutMs
    )
    phase = 'resumed_goal'
    const marker = `${MARKER}_${phase}`
    const getWait = async () =>
      (await getTask()).task.runtimeHandle?.connectionEventSubscriptions?.find(
        item => item.subscription_key === marker
      )
    const setGoal = params => rpc(control, 'runtime.tasks.goal.set', { taskId, ...params })
    const getGoal = () => rpc(control, 'runtime.tasks.goal.get', { taskId })
    const paused = await setGoal({ objective: marker, status: 'paused' })
    assert.equal(paused.goal?.status, 'paused', JSON.stringify(paused))
    const { promise, resolve } = Promise.withResolvers()
    resumedGoalDeadline = promise
    try {
      const resumed = await setGoal({ status: 'active' })
      assert.equal(resumed.goal?.status, 'active', JSON.stringify(resumed))
    } finally {
      resolve()
    }
    await waitForValue(
      getWait,
      wait => wait?.status === 'armed',
      'The resumed native Goal must arm its MCP subscription after the idle deadline',
      modelResponseTimeoutMs
    )
    await waitForValue(
      getGoal,
      result => result.goal?.status === 'blocked',
      'The subscription must suspend the original Goal',
      uiTimeoutMs
    )
    const getSequence = () => rpc(control, 'runtime.tasks.sequence.get', { taskId })
    const queued = await rpc(control, 'runtime.tasks.sequence.append', {
      taskId,
      batch: {
        id: `${taskId}-after-subscription`,
        steps: [{ id: `${taskId}-next`, mode: 'normal', content: QUEUED_AFTER_SUBSCRIPTION }],
      },
    })
    assert.equal(queued.accepted, true)
    const pending = await getSequence()
    assert.deepEqual(
      pending.steps.map(step => step.id),
      [`${taskId}-next`]
    )
    assert.equal(pending.started, false, 'The blocked Goal must hold the queue')
    events.push(event('resumed-goal-event', `${marker}_EVENT_RECEIVED`))
    await saveEvents()
    await waitForValue(
      async () => {
        const wait = await getWait()
        if (wait?.status === 'needs_attention') {
          const journal = JSON.parse(
            await readFile(join(executorHome, 'runtime-work/control-operations.json'), 'utf8')
          )
          const { error, result } = journal.operations[wait.operation_id]
          assert.fail(`The event continuation was rejected: ${JSON.stringify(error ?? result)}`)
        }
        const { task } = await getTask()
        return { wait, goalStatus: task.goalStatus }
      },
      ({ wait, goalStatus }) => {
        assert.ok(!wait?.error_code, `Event delivery failed: ${JSON.stringify(wait)}`)
        return completed.has(phase) && goalStatus === 'complete'
      },
      'The event must wake and complete the original Goal',
      30000
    )
    await waitForValue(
      getSequence,
      snapshot => completed.has(QUEUED_AFTER_SUBSCRIPTION) && snapshot.steps.length === 0,
      'The queued message must run and leave the queue after the subscription resumes its Goal',
      modelResponseTimeoutMs
    )
    assert.equal((await getTask()).task.threadId, initial.task.threadId)
  }

  async function verifyRestrictedCodexEventWakeup(control) {
    phase = 'restricted_codex'
    const taskId = 'restricted-codex-event-wakeup'
    const marker = `${MARKER}_${phase}`
    const prompt = `${marker} 项目自动化受限会话订阅文档变化。`
    const origin = { type: 'project_automation', projectStore: 'local', executionId: 1 }
    const created = await rpc(control, 'runtime.tasks.create', {
      taskId,
      workspacePath,
      runtime: 'codex',
      message: prompt,
      modelSelection: {
        modelName: DEFAULT_MODEL_ID,
        modelType: 'runtime',
        options: { codexProviderId: MODEL_PROVIDER_ID, codexProviderType: 'custom' },
      },
      executionRequest: {
        task_id: taskId,
        subtask_id: `${taskId}-initial`,
        user_id: 9001,
        prompt,
        new_session: true,
        origin,
        bot: [{ shell_type: 'Codex' }],
        model_config: { model_id: DEFAULT_MODEL_ID, model_provider: MODEL_PROVIDER_ID },
      },
    })
    assert.equal(created.accepted, true, JSON.stringify(created))
    const getTask = () => rpc(control, 'runtime.tasks.get', { taskId })
    const initial = await waitForValue(
      getTask,
      result => result.task?.threadId && !result.task.running && result.task.status === 'done',
      'Restricted Codex conversation must finish arming its scoped subscription',
      modelResponseTimeoutMs
    )
    const armed = await waitForValue(
      () => readConversationEventReceipt(executorHome, taskId, marker),
      receipt => receipt?.status === 'armed' && receipt,
      'Restricted Codex scoped subscription must be persisted as armed',
      uiTimeoutMs
    )
    assert.equal(armed.sessionEngine, 'Codex')
    assert.equal(armed.sessionId, initial.task.threadId)
    assert.equal(armed.errorCode, null)
    assert.equal(
      readPersistedRuntimeWorkTask(executorHome, taskId)?.runtime_handle?.origin?.type,
      'project_automation'
    )

    events.push(
      event('restricted-codex-event', `${marker}_EVENT_RECEIVED`, 'restricted-automation-doc')
    )
    await saveEvents()
    const delivered = await waitForValue(
      () => {
        const receipt = readConversationEventReceipt(executorHome, taskId, marker)
        if (receipt?.status === 'needs_attention' || receipt?.status === 'error') {
          assert.fail(`Restricted Codex event delivery failed: ${JSON.stringify(receipt)}`)
        }
        return receipt?.status === 'delivered' && completed.has(phase) ? receipt : null
      },
      Boolean,
      'Restricted Codex conversation must wake up in its original native thread',
      30000
    )
    assert.equal(delivered.errorCode, null)
    assert.equal(delivered.sessionEngine, 'Codex')
    assert.equal(delivered.sessionId, initial.task.threadId)
    const after = await waitForValue(
      getTask,
      result => !result.task?.running && result.task?.status === 'done',
      'Restricted Codex woken turn must complete cleanly',
      modelResponseTimeoutMs
    )
    assert.equal(
      after.task.threadId,
      initial.task.threadId,
      'Restricted Codex event wakeup must stay on the original native thread'
    )
    assert.equal(
      readPersistedRuntimeWorkTask(executorHome, taskId)?.runtime_handle?.origin?.type,
      'project_automation',
      'Restricted Codex wakeup must preserve its restricted origin'
    )
    return taskId
  }

  return {
    appEnvironment: {
      ...source.appEnvironment,
      ...(controlContextOnly
        ? { WEWORK_E2E_CONTROL_MCP_IDLE_TTL_MS: String(CONTROL_MCP_IDLE_TTL_MS) }
        : {}),
    },
    async prepareApp(context) {
      await source.prepareApp(context, [failedChecks])
      // The real gh transport fixture uses Unix sockets on macOS and a TLS proxy on Linux.
      if (options.checkpoint === 'conversation-event-wakeup' && process.platform !== 'win32') {
        mergeStory = await createMergeStory({ ...options, rpc }, MARKER + '_merge')
        await mergeStory.prepareApp(context)
      }
    },
    async handleHttp(request, response, url) {
      if (
        !active ||
        request.method !== 'POST' ||
        !['/responses', '/v1/responses'].includes(url.pathname)
      )
        return false
      const body = await readRequestBody(request)
      if (handleEmptyReplyPrediction(body, response)) return true
      if (!modelRequestTexts(body).includes(MARKER)) return false
      modelRequests++
      if (phase === 'resumed_goal' && resumedGoalDeadline) {
        const deadline = resumedGoalDeadline
        resumedGoalDeadline = undefined
        await deadline
        // Age the native client's idle credential while real Goal inference is in flight.
        await delay(CONTROL_MCP_IDLE_TTL_MS + 100)
      }
      if (
        phase === 'owner' &&
        !ownerResponse &&
        modelRequestTexts(body).includes(`${MARKER}_owner_CONTINUE`)
      ) {
        ownerResponse = () => {
          const id = `conversation-owner-${++sequence}`
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.end(
            createSse([responseCreated(id), ...modelEvents(body, phase), responseCompleted(id)])
          )
        }
        return true
      }
      if (
        phase === 'workflow' &&
        !busyStarted &&
        modelRequestTexts(body).includes(`${MARKER}_workflow_BUSY_HOLD`)
      ) {
        assert.deepEqual(latestWaitingSubscriptions(body), [
          {
            subscription_key: MARKER + '_workflow',
            source: { providerId: PROVIDER, kind: 'record', id: 'archive-record' },
            status: 'armed',
          },
        ])
        busyStarted = true
        const id = `conversation-busy-${++sequence}`
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(createSse([responseCreated(id)]))
        busyResponse = { response, id }
        return true
      }
      if (
        phase === 'workflow' &&
        modelRequestTexts(body).includes(MARKER + '_workflow_EVENT_RECEIVED')
      ) {
        assert.deepEqual(latestWaitingSubscriptions(body), [], 'Delivery must clear the last wait')
      }
      const held = phase === 'human' ? human.intercept(modelRequestTexts(body), response) : null
      if (held) return held
      const id = `conversation-event-${++sequence}`
      const queuedAfterSubscription = modelRequestTexts(body).includes(QUEUED_AFTER_SUBSCRIPTION)
      if (queuedAfterSubscription) {
        assert.ok(completed.has('resumed_goal'), 'The queued message overtook the Goal')
        completed.add(QUEUED_AFTER_SUBSCRIPTION)
      }
      const modelOutput = queuedAfterSubscription
        ? [assistantMessage('The queued message ran after the subscribed Goal.')]
        : phase === 'resumed_goal_seed'
          ? [assistantMessage('Ready to resume a Goal.')]
          : phase === 'merge'
            ? mergeStory.respond(body)
            : modelEvents(body, phase)
      const goalCompletion =
        phase === 'goal' &&
        modelOutput.find(({ item }) =>
          item?.content?.some(part => part.text?.includes(`${MARKER}_goal_DONE`))
        )
      if (goalCompletion) {
        goalCompletionItemId = goalCompletion.item.id
        const progress = assistantMessage('正在处理收到的文档事件。')
        progress.item.phase = 'commentary'
        modelOutput.unshift(progress)
        // Simulate model latency so this resumed turn has whole seconds to display.
        await delay(1200)
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(createSse([responseCreated(id), ...modelOutput, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      await control.command('ensureLocalModelCatalogReady', 'body', {
        timeoutMs: workbenchReadyTimeoutMs,
      })
      await setNativeCatalogOverride(
        control,
        DEFAULT_MODEL_ID,
        {
          experimental_supported_tools: ['request_user_input_async'],
        },
        workbenchReadyTimeoutMs
      )
      await source.install(control)
      if (controlContextOnly) return verifyResumedGoalControlContext(control)
      await createSingleRootLocalProject(control, workspacePath, 'conversation-events')
      await selectE2EModel(control, DEFAULT_MODEL_ID, DEFAULT_MODEL_LABEL)
      active = true
      let originalAddress
      try {
        phase = 'preexisting_checks'
        const marker = `${MARKER}_${phase}`
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
          value: `${marker} 订阅这次提交的 PR 检查结果。`,
        })
        await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, { enabled: true })
        await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
        const assistant = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`
        await control.command('waitFor', assistant, {
          text: `${marker}_WAITING`,
          timeoutMs: modelResponseTimeoutMs,
        })
        const snapshot = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
        originalAddress = snapshot.workbench.currentRuntimeTask
        assert.ok(originalAddress?.taskId)
        const getTask = () => rpc(control, 'runtime.tasks.get', { address: originalAddress })
        const initialThread = (await getTask()).task.threadId
        assert.ok(initialThread)
        await control.command('waitFor', assistant, {
          text: `${marker}_DONE`,
          timeoutMs: 30000,
        })
        assert.equal((await getTask()).task.threadId, initialThread)
        const delivery = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="connection-event-message"]`
        await control.command('waitFor', delivery, { text: 'PR 检查结果', timeoutMs: uiTimeoutMs })
        assert.ok(completed.has(phase))

        phase = 'recovery'
        const recoveryMarker = `${MARKER}_${phase}`
        const status = '[data-testid="connection-event-status"]'
        const retry = '[data-testid="connection-event-refresh"]'
        await source.publishRecovery(
          { failure: { code: 'request_timeout', retryAfterMs: 15000 } },
          [failedChecks]
        )
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
          value: `${recoveryMarker} 等待发布文档变化，然后继续目标。`,
        })
        await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, { enabled: true })
        await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
        await control.command('waitFor', status, {
          text: '正在恢复事件监听',
          timeoutMs: modelResponseTimeoutMs,
        })
        await control.command('waitFor', retry, { visible: false, timeoutMs: 3000 })
        const blockedGoal = await rpc(control, 'runtime.tasks.goal.get', {
          address: originalAddress,
        })
        assert.equal(blockedGoal.goal.status, 'blocked')

        await source.publishRecovery({ events: [] }, [failedChecks])
        await control.command('waitFor', status, {
          text: '等待事件，到达后自动继续',
          timeoutMs: 25000,
        })

        await source.publishRecovery({ failure: { code: 'connector_auth_required' } }, [
          failedChecks,
        ])
        await control.command('waitFor', status, {
          text: '连接需要重新授权',
          timeoutMs: 25000,
        })
        await control.command('waitFor', retry, { enabled: true, timeoutMs: 3000 })
        await source.publishRecovery(
          { failure: { code: 'connector_auth_required' }, requiresRefresh: true, events: [] },
          [failedChecks]
        )
        await control.command('click', retry)
        await control.command('waitFor', status, {
          text: '等待事件，到达后自动继续',
          timeoutMs: 10000,
        })
        assert.equal(
          (await rpc(control, 'runtime.tasks.goal.get', { address: originalAddress })).goal.status,
          'blocked'
        )
        await source.publishRecovery(
          { events: [event('recovered', `${recoveryMarker}_EVENT_RECEIVED`)] },
          [failedChecks]
        )
        await control.command('waitFor', assistant, {
          text: `${recoveryMarker}_DONE`,
          timeoutMs: 30000,
        })
        assert.equal((await getTask()).task.threadId, initialThread)
        await waitForValue(
          () => rpc(control, 'runtime.tasks.goal.get', { address: originalAddress }),
          result => result.goal?.status === 'complete',
          'The recovered event must complete the original Goal',
          10000
        )

        phase = 'timer'
        await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
          value: `${MARKER}_timer 请在 0.05 分钟后唤醒当前会话。`,
        })
        await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, { enabled: true })
        await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
        await control.command('waitFor', assistant, {
          text: `${MARKER}_timer_DONE`,
          timeoutMs: modelResponseTimeoutMs,
        })
        assert.equal((await getTask()).task.threadId, initialThread)

        for (const story of [
          'ordinary',
          'review_feedback',
          'workflow',
          'workflow_conflict',
          'timeout',
          'goal',
          'human',
          'cancel',
          'owner',
          'pause',
        ]) {
          phase = story
          await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
            value: `${MARKER}_${phase} ${['ordinary', 'review_feedback', 'workflow', 'workflow_conflict'].includes(phase) ? '' : '请创建持续目标，'}请订阅文档变化并在变化后继续。`,
          })
          await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, { enabled: true })
          await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
          if (phase === 'timeout') {
            await control.command('waitFor', assistant, {
              text: `${MARKER}_timeout_RENEWED`,
              timeoutMs: modelResponseTimeoutMs,
            })
            events.push(event('after-timeout', `${MARKER}_timeout_EVENT_RECEIVED`))
            await saveEvents()
            await control.command('waitFor', assistant, {
              text: `${MARKER}_timeout_DONE`,
              timeoutMs: modelResponseTimeoutMs,
            })
            const resumed = await rpc(control, 'runtime.tasks.get', { address: originalAddress })
            assert.equal(resumed.task.threadId, initialThread)
            continue
          }
          if (phase === 'human') {
            assert.ok(originalAddress)
            await waitForValue(
              () => rpc(control, 'runtime.tasks.get', { address: originalAddress }),
              result => result.task.interactionStatus === 'awaitingUserReply',
              'The real native question must be pending before the human-wait story proceeds',
              modelResponseTimeoutMs
            )
            await control.command(
              'waitFor',
              `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="request-user-input-card"]`,
              { timeoutMs: modelResponseTimeoutMs }
            )
          }
          await control.command(
            'waitFor',
            `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
            { text: `${MARKER}_${phase}_WAITING`, timeoutMs: modelResponseTimeoutMs }
          )
          await control.command('waitFor', '[data-testid="connection-event-status"]', {
            text: '发布文档',
          })
          if (phase === 'workflow' || phase === 'workflow_conflict') {
            const toggle = '[data-testid="connection-event-condition-toggle"]'
            await control.command('waitFor', toggle, { visible: true, enabled: true })
            await control.command('click', toggle)
            await control.command('waitFor', '[data-testid="connection-event-condition"]', {
              text: phase === 'workflow' ? '或' : '合并冲突',
              visible: true,
            })
          }
          const debug = JSON.parse(await control.command('getWorkbenchDebugSnapshot', 'body'))
          const address = debug.workbench.currentRuntimeTask
          assert.ok(address?.taskId)
          if (!originalAddress) originalAddress = address
          assert.equal(address.taskId, originalAddress.taskId)
          assert.equal(address.workspacePath, originalAddress.workspacePath)
          if (phase === 'workflow') {
            await control.command(
              'waitFor',
              `[data-testid="runtime-local-task-event-${address.taskId}"][data-state="waiting"]`,
              { visible: true, timeoutMs: uiTimeoutMs }
            )
          }
          const getTask = () => rpc(control, 'runtime.tasks.get', { address })
          await waitForValue(
            getTask,
            result => !result.task.running,
            'Subscription setup must finish its model turn',
            modelResponseTimeoutMs
          )
          if (phase === 'human') await human.prepare(control, getTask)
          const requestsBefore = modelRequests
          const before = await getTask()
          if (phase === 'workflow' || phase === 'workflow_conflict') {
            const waits = before.task.runtimeHandle?.connectionEventSubscriptions ?? []
            assert.equal(
              waits.filter(wait => ['preparing', 'armed', 'pending'].includes(wait.status)).length,
              1,
              'Alternative Git outcomes use one active wait in the original task'
            )
          }
          await captureScreenshot(control, `conversation-event-${phase}-waiting.png`)
          if (phase === 'goal') {
            const goal = await rpc(control, 'runtime.tasks.goal.get', { address })
            assert.equal(goal.goal.status, 'blocked')
            assert.equal(goal.goal.tokenBudget, 20000)
            await control.command('waitFor', '[data-testid="goal-status-bar"]', {
              text: '等待事件',
            })
            assert.equal(typeof restartDesktopApp, 'function')
            const restartAt = Date.now()
            await restartDesktopApp()
            await control.command(
              'waitFor',
              `[data-testid="runtime-local-task-row-${address.taskId}"]`,
              { timeoutMs: workbenchReadyTimeoutMs }
            )
            await control.command(
              'click',
              `[data-testid="runtime-local-task-row-${address.taskId}"]`
            )
            await control.command('waitFor', '[data-testid="connection-event-status"]', {
              text: '发布文档',
            })
            const restored = await rpc(control, 'runtime.tasks.goal.get', { address })
            assert.equal(restored.goal.status, 'blocked')
            assert.equal(restored.goal.createdAt, goal.goal.createdAt)
            assert.equal(restored.goal.tokenBudget, goal.goal.tokenBudget)
            await waitForValue(
              getTask,
              result =>
                result.task.runtimeHandle?.connectionEventSubscriptions?.some(
                  item =>
                    item.subscription_key === `${MARKER}_${phase}` &&
                    !item.error_code &&
                    item.last_collected_at >= restartAt
                ),
              'Restarted connection host must successfully collect before healthy recovery is recorded',
              30000
            )
            const direct = await getTask()
            const listed = await rpc(control, 'runtime.tasks.list', {})
            const summarized = value => {
              const task = find(value, item => item.taskId === address.taskId && item.runtimeHandle)
              return task
                ? {
                    taskId: task.taskId,
                    revision: task.executionState?.revision,
                    subscriptions: task.runtimeHandle.connectionEventSubscriptions?.map(item => ({
                      status: item.status,
                      hasError: Boolean(item.error_code),
                      lastCollectedAt: item.last_collected_at,
                    })),
                  }
                : null
            }
            await writeFile(
              join(resultDir, 'event-recovery-projections.json'),
              JSON.stringify({ direct: summarized(direct), listed: summarized(listed) }, null, 2)
            )
            await control.command('waitFor', '[data-testid="connection-event-status"]', {
              text: '等待事件，到达后自动继续',
            })
            await captureScreenshot(control, 'conversation-event-goal-restored.png')
          }
          if (phase === 'cancel') {
            await control.command('click', '[data-testid="cancel-connection-event-subscription"]')
            await waitForValue(
              getTask,
              result =>
                !result.task.runtimeHandle?.connectionEventSubscriptions?.some(
                  item => item.subscription_key === `${MARKER}_${phase}`
                ),
              'Native cancellation must remove the exact subscription',
              uiTimeoutMs
            )
            await control.command('waitFor', '[data-testid="connection-event-status"]', {
              visible: false,
            })
            await captureScreenshot(control, 'conversation-event-cancelled.png')
            const goalBefore = await rpc(control, 'runtime.tasks.goal.get', { address })
            assert.equal(
              goalBefore.goal.status,
              'blocked',
              'Cancelling a watch must not resume or pause its Goal'
            )
            await restartDesktopApp()
            await control.command(
              'waitFor',
              `[data-testid="runtime-local-task-row-${address.taskId}"]`,
              { timeoutMs: workbenchReadyTimeoutMs }
            )
            await control.command(
              'click',
              `[data-testid="runtime-local-task-row-${address.taskId}"]`
            )
            await control.command(
              'waitFor',
              `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
              { text: `${MARKER}_${phase}_WAITING`, timeoutMs: modelResponseTimeoutMs }
            )
            await control.command('waitFor', '[data-testid="connection-event-status"]', {
              visible: false,
            })
            await control.command('waitFor', '[data-testid="goal-status-bar"]', {
              text: '受阻',
            })
            assert.ok(
              !(await getTask()).task.runtimeHandle?.connectionEventSubscriptions?.some(
                item => item.subscription_key === `${MARKER}_${phase}`
              ),
              'A cancelled watch must remain cancelled after a real desktop restart'
            )
            await captureScreenshot(control, 'conversation-event-cancelled-after-restart.png')
            events.push(event(`${phase}-event`, `${MARKER}_${phase}_EVENT_RECEIVED`))
            await saveEvents()
            // Verify a full collection interval after the event that used to match.
            const deadline = Date.now() + 17000
            while (Date.now() < deadline) {
              assert.equal(
                modelRequests,
                requestsBefore,
                'A cancelled watch must never wake the model'
              )
              await new Promise(resolve => setTimeout(resolve, 100))
            }
            const goalAfter = await rpc(control, 'runtime.tasks.goal.get', { address })
            assert.equal(goalAfter.goal.status, goalBefore.goal.status)
            assert.equal(goalAfter.goal.createdAt, goalBefore.goal.createdAt)
            assert.equal((await getTask()).task.threadId, before.task.threadId)
            cancellationEvidence = {
              taskId: address.taskId,
              threadId: before.task.threadId,
              modelRequestsBefore: requestsBefore,
              modelRequestsAfter: modelRequests,
              goalStatusBefore: goalBefore.goal.status,
              goalStatusAfter: goalAfter.goal.status,
              goalCreatedAtBefore: goalBefore.goal.createdAt,
              goalCreatedAtAfter: goalAfter.goal.createdAt,
              cancelledAfterRestart: true,
            }
            await rpc(control, 'runtime.tasks.goal.clear', { address })
            continue
          }
          if (phase === 'owner') {
            await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
              value: `${MARKER}_owner_CONTINUE`,
            })
            await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, {
              enabled: true,
              timeoutMs: uiTimeoutMs,
            })
            await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
            try {
              await waitForValue(
                () => rpc(control, 'runtime.tasks.goal.get', { address }),
                result => ownerResponse && result.goal?.status === 'active',
                'A user follow-up must reactivate the original event-blocked Goal',
                modelResponseTimeoutMs
              )
            } finally {
              ownerResponse?.()
            }
            await control.command(
              'waitFor',
              `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
              { text: `${MARKER}_owner_DONE`, timeoutMs: modelResponseTimeoutMs }
            )
            continue
          }
          if (phase === 'pause') {
            await control.command('click', '[data-testid="pause-goal-button"]')
            await control.command('waitFor', '[data-testid="connection-event-status"]', {
              visible: false,
            })
          }
          // A negative observation window verifies that unrelated events and a
          // user pause never start model turns. This is not a UI readiness delay.
          events.push(event(`${phase}-ignored`, 'Unrelated document signal', 'unrelated-document'))
          if (phase === 'review_feedback') {
            const success = event('review-settled-ci', 'Already confirmed CI success')
            success.external = {
              eventType: 'tracked.status',
              headSha: PREEXISTING_CHECKS_HEAD,
              objectKind: 'settled_ci_probe',
              payload: {
                headRefOid: PREEXISTING_CHECKS_HEAD,
                statusCheckRollup: { state: 'SUCCESS' },
              },
            }
            events.push(success)
          }
          if (phase === 'workflow_conflict') {
            const stale = event('workflow-conflict-stale', 'Conflict on a stale head')
            stale.external.payload.head_sha = 'b'.repeat(40)
            events.push(stale)
          }
          if (phase === 'workflow') {
            for (const patch of [
              { id: 9 },
              { head_sha: 'b'.repeat(40) },
              { status: 'in_progress' },
              { conclusion: 'cancelled' },
            ]) {
              const ignored = event(
                `workflow-ignored-${JSON.stringify(patch)}`,
                'Nonmatching workflow state'
              )
              Object.assign(ignored.external.payload, patch)
              events.push(ignored)
            }
          }
          await saveEvents()
          if (phase === 'review_feedback') {
            await waitForValue(
              getTask,
              result =>
                result.task.runtimeHandle?.connectionEventSubscriptions?.some(
                  item =>
                    item.subscription_key === `${MARKER}_${phase}` &&
                    item.resource_events?.some(
                      event =>
                        event.topicId === PREEXISTING_CHECKS_TOPIC &&
                        event.external?.objectKind === 'settled_ci_probe'
                    )
                ),
              'The real collector must capture the previously confirmed CI success',
              30000
            )
          }
          if (phase === 'workflow' || phase === 'workflow_conflict') {
            const savedAt = Date.now()
            await waitForValue(
              getTask,
              result =>
                result.task.runtimeHandle?.connectionEventSubscriptions?.some(
                  item =>
                    item.subscription_key === `${MARKER}_${phase}` &&
                    !item.error_code &&
                    item.last_collected_at >= savedAt
                ),
              'The host must collect this saved workflow batch before the negative observation',
              30000
            )
          }
          if (phase !== 'pause') {
            await waitForValue(
              getTask,
              result =>
                result.task.runtimeHandle?.connectionEventSubscriptions?.some(
                  item =>
                    item.subscription_key === `${MARKER}_${phase}` && item.observed_events >= 1
                ),
              'The host must process the unrelated event before the negative observation',
              30000
            )
          }
          if (phase === 'review_feedback') {
            assert.equal(
              (await getTask()).task.runtimeHandle?.connectionEventSubscriptions?.find(
                item => item.subscription_key === `${MARKER}_${phase}`
              )?.status,
              'armed'
            )
            assert.equal(
              modelRequests,
              requestsBefore,
              'Confirmed CI success must keep the review wait armed'
            )
          }
          const deadline = Date.now() + (phase === 'pause' ? 17000 : 1500)
          while (Date.now() < deadline) {
            assert.equal(modelRequests, requestsBefore, 'Waiting must not poll through model turns')
            await new Promise(resolve => setTimeout(resolve, 100))
          }
          let busyTurnId
          if (phase === 'workflow') {
            await control.command('fill', ACTIVE_COMPOSER_SELECTOR, {
              value: `${MARKER}_workflow_BUSY_HOLD`,
            })
            await control.command('waitFor', ACTIVE_SEND_BUTTON_SELECTOR, { enabled: true })
            await control.command('press', ACTIVE_COMPOSER_SELECTOR, { key: 'Enter' })
            busyTurnId = await waitForValue(
              getTask,
              result => busyStarted && result.task.running && result.task.executionState?.turnId,
              'A real model turn must remain active while the event is delivered',
              modelResponseTimeoutMs
            )
          }
          const match = event(`${phase}-event`, `${MARKER}_${phase}_EVENT_RECEIVED`)
          events.push(match, match)
          await saveEvents()
          if (phase === 'workflow') {
            await waitForValue(
              async () =>
                readConversationEventReceipt(executorHome, address.taskId, `${MARKER}_workflow`),
              receipt => receipt?.status === 'delivered' && Boolean(receipt.operationId),
              'The running turn must accept the matching event',
              30000
            )
            releaseBusy()
          }
          if (phase === 'human')
            await human.verifyPending(
              control,
              address,
              getTask,
              requestsBefore,
              () => modelRequests
            )
          if (phase === 'pause') {
            const deadline = Date.now() + 17000
            while (Date.now() < deadline) {
              assert.equal(
                modelRequests,
                requestsBefore,
                'A user pause must suppress event wakeups'
              )
              await new Promise(resolve => setTimeout(resolve, 100))
            }
            await captureScreenshot(control, 'conversation-event-paused.png')
            break
          }
          await control.command(
            'waitFor',
            `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="message-assistant"]`,
            { text: `${MARKER}_${phase}_DONE`, timeoutMs: 30000 }
          )
          if (phase === 'goal') {
            assert.ok(goalCompletionItemId, 'The woken Goal must have a distinct native result')
            const duration = `${assistant}:has([data-runtime-item-id="${goalCompletionItemId}"]) [data-testid="final-processing-toggle"] [data-testid="processing-duration-label"]`
            await control.command('waitFor', duration, { timeoutMs: uiTimeoutMs })
            assert.match(
              await control.command('getText', duration),
              /^(?:用时|Worked for)\s*[1-9]\d*/,
              'The completed event-woken turn must show nonzero processing time'
            )
          }
          const after = await getTask()
          assert.equal(
            after.task.threadId,
            before.task.threadId,
            'The event must resume the original native thread'
          )
          if (busyTurnId) {
            assert.equal(
              after.task.executionState.turnId ?? after.task.executionState.latestTurnId,
              busyTurnId,
              'Native guidance must deliver the event within the running turn'
            )
          }
          await control.command('waitFor', '[data-testid="connection-event-status"]', {
            visible: false,
          })
          const deliveryNote = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="connection-event-message"]`
          await control.command('waitFor', deliveryNote, { text: '发布文档' })
          const deliveryText = await control.command('getText', deliveryNote)
          assert.match(deliveryText, /发布文档/)
          assert.doesNotMatch(deliveryText, /Wework connection event delivery|"events"\s*:/)
          await captureScreenshot(control, `conversation-event-${phase}-resumed.png`)
          assert.ok(completed.has(phase))
          if (['goal', 'human'].includes(phase)) {
            const goal = await rpc(control, 'runtime.tasks.goal.get', { address })
            assert.equal(goal.goal.status, 'complete')
            assert.equal(goal.goal.tokenBudget, 20000)
          }
          if (phase === 'human') await human.cleanup(control)
          if (phase === 'workflow') await verifyWorkflowReplay(control, getTask, match)
        }
        const restrictedCodexTaskId = await verifyRestrictedCodexEventWakeup(control)
        phase = 'merge'
        const githubProtocolWakeups = await mergeStory?.verify(control)
        await writeFile(
          join(resultDir, 'conversation-event-evidence.json'),
          JSON.stringify(
            {
              modelRequests,
              phases: [...completed],
              taskId: originalAddress.taskId,
              restrictedCodexTaskId,
              githubProtocolWakeups,
              cancellationEvidence,
            },
            null,
            2
          )
        )
      } finally {
        releaseBusy()
        await human.cleanup(control)
      }
    },
    cleanup() {
      releaseBusy()
      human.release()
      return mergeStory?.cleanup()
    },
    diagnostics() {
      return { phase, modelRequests, questionOutput }
    },
  }
}
