import assert from 'node:assert/strict'
import { requestExecutor } from './executor-rpc.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'
import { waitForCompletedOwnerTaskThread } from './runtime-task-evidence.mjs'
import {
  assistantMessage,
  createSse,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'

const PREFIX = 'WEWORK_GOAL_CONCURRENCY_'
const REPLACEMENT_REPLY = 'Goal replacement finished after the delayed cancellation'

export function createGoalConcurrencyVerification({ workspacePath, uiTimeoutMs }) {
  const requests = []
  const replacementRequests = new Set()
  const releases = []
  let replacementSurvivedLateCancel = false
  const taskIds = ['goal-concurrency-owner', 'goal-concurrency-waiter']
  const rpc = (control, method, params) => requestExecutor(control, method, params, uiTimeoutMs)
  return {
    async handleBody(body, response) {
      const text = JSON.stringify(body.input ?? [])
      const taskId = taskIds.find(id => text.includes(`${PREFIX}${id}`))
      if (!taskId) return false
      const index = requests.length
      const held = new Promise(resolve => releases.push(resolve))
      requests.push(taskId)
      const replacement = text.includes(`${PREFIX}${taskIds[0]}_replacement`)
      if (replacement) replacementRequests.add(index)
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.write(createSse([responseCreated(`goal-concurrency-${index}`)]))
      response.flushHeaders()
      await held
      if (!response.destroyed)
        response.end(
          createSse([
            assistantMessage(replacement ? REPLACEMENT_REPLY : 'Turn finished'),
            responseCompleted(`goal-concurrency-${index}`),
          ])
        )
      return true
    },
    cleanup() {
      for (const release of releases) release()
    },
    diagnostics() {
      return {
        requests,
        replacementRequests: [...replacementRequests],
        replacementSurvivedLateCancel,
      }
    },
    async verify(control, { request = rpc.bind(null, control), userId = 9001 } = {}) {
      const original = await request('runtime.settings.get', {})
      const catalog = await request('runtime.runner.catalog', {})
      const model = catalog.models.find(value => value.runtime === 'codex' && value.is_default)
      assert.ok(model)
      const capacity = () => request('runtime.capacity.get', {})
      const waitForCompletedThread = taskId =>
        waitForCompletedOwnerTaskThread(
          async id => (await request('runtime.tasks.get', { taskId: id })).task,
          taskId,
          uiTimeoutMs
        )
      const waitRequests = count =>
        waitForValue(
          async () => requests,
          current => current.length >= count,
          `Goal concurrency fixture did not reach ${count} model requests`,
          uiTimeoutMs
        )
      const acceptedTasks = new Set()
      const submit = async (method, taskId, suffix, extra = {}) => {
        const prompt = `${PREFIX}${taskId}_${suffix}`
        const result = await request(method, {
          taskId,
          title: prompt,
          workspacePath,
          runtime: 'codex',
          message: prompt,
          clientUserMessageId: `${taskId}-${suffix}-user`,
          executionRequest: {
            task_id: taskId,
            subtask_id: `${taskId}-${suffix}`,
            user_id: userId,
            prompt,
            // Exercise policy reload while preserving native Goal continuation semantics.
            system_prompt: `Goal concurrency fixture ${suffix}`,
            new_session: method === 'runtime.tasks.create',
            bot: [{ shell_type: 'Codex', name: 'Goal concurrency verification' }],
            model_config: {
              model_id: model.local_model_id,
              model_provider: model.provider,
              runtime_config: { codex: { use_user_config: true, configured: true } },
            },
          },
          ...extra,
        })
        assert.equal(result.accepted, true)
        acceptedTasks.add(taskId)
        return result
      }
      let verificationFailed = false
      let goalSetRequested = false
      try {
        await request('runtime.settings.update', { maxConcurrentTasks: 1 })
        const ownerTask = await submit('runtime.tasks.create', taskIds[0], 'initial')
        await waitRequests(1)
        goalSetRequested = true
        const goal = await request('runtime.tasks.goal.set', {
          taskId: taskIds[0],
          objective: `${PREFIX}${taskIds[0]}`,
          status: 'active',
        })
        assert.equal(goal.success, true)
        await submit('runtime.tasks.create', taskIds[1], 'initial')
        assert.equal((await capacity()).categories.personal.queued, 1)
        releases[0]()
        await waitRequests(2)
        assert.deepEqual(
          requests,
          [taskIds[0], taskIds[0]],
          'A Goal created during a turn released its slot while native continuation was still running'
        )
        const continuing = await capacity()
        assert.deepEqual(continuing.categories.personal.active_task_ids, [taskIds[0]])
        assert.equal(continuing.categories.personal.queued, 1)
        await waitForValue(
          () => request('runtime.tasks.running_count', {}),
          state => state.runningCount === 0,
          'Native continuation must retain capacity independently of local request control',
          uiTimeoutMs
        )
        const completed = await request('runtime.tasks.goal.set', {
          taskId: taskIds[0],
          status: 'complete',
        })
        assert.equal(completed.success, true)
        releases[1]()
        await waitRequests(3)
        assert.deepEqual(requests, [taskIds[0], taskIds[0], taskIds[1]])
        releases[2]()
        for (const taskId of taskIds) await waitForCompletedThread(taskId)
        await waitForValue(
          capacity,
          state => state.active === 0 && state.queued === 0,
          'Goal concurrency fixture did not release capacity',
          uiTimeoutMs
        )

        // Interrupting a Goal must not leave native work outside scheduler ownership.
        await submit('runtime.tasks.send', taskIds[0], 'goal', {
          initialGoal: { objective: `${PREFIX}${taskIds[0]}`, status: 'active' },
        })
        await waitRequests(4)
        await submit('runtime.tasks.send', taskIds[1], 'waiter')
        const interrupted = await submit(
          'runtime.tasks.interrupt_and_send',
          taskIds[0],
          'replacement'
        )
        assert.equal(interrupted.status, 'queued')
        await waitRequests(5)
        const expected = [taskIds[0], taskIds[0], taskIds[1], taskIds[0], taskIds[1]]
        // This observation window proves no native continuation races the held waiter.
        const deadline = Date.now() + 1000
        while (Date.now() < deadline) {
          assert.deepEqual(
            requests,
            expected,
            'An interrupted Goal continued outside the concurrency limit'
          )
          assert.deepEqual((await capacity()).categories.personal.active_task_ids, [taskIds[1]])
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        releases[4]()
        await waitRequests(6)
        const finished = await request('runtime.tasks.goal.set', {
          taskId: taskIds[0],
          status: 'complete',
        })
        assert.equal(finished.success, true)
        // Cold resume may run the Goal before the explicitly submitted input.
        // Identify actual input delivery rather than assuming a platform's turn count.
        const replacementIndex = await waitForValue(
          async () => {
            for (let index = expected.length; index < requests.length; index++) {
              if (!replacementRequests.has(index)) releases[index]()
            }
            return [...replacementRequests].find(index => index >= expected.length)
          },
          index => typeof index === 'number',
          'The queued replacement input never reached the real model',
          uiTimeoutMs
        )
        assert.deepEqual(requests.slice(0, expected.length), expected)
        assert.ok(requests.slice(expected.length).every(taskId => taskId === taskIds[0]))
        assert.equal(
          replacementRequests.size,
          1,
          'The replacement input was submitted more than once'
        )
        assert.deepEqual((await capacity()).categories.personal.active_task_ids, [taskIds[0]])
        const delayedCancel = {
          taskId: taskIds[0],
          clientUserMessageId: `${taskIds[0]}-goal-user`,
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await request('runtime.tasks.cancel', delayedCancel)
          assert.equal(result.accepted, true, result.error)
        }
        releases[replacementIndex]()
        for (const taskId of taskIds) await waitForCompletedThread(taskId)
        await waitForValue(
          capacity,
          state => state.active === 0 && state.queued === 0,
          'Interrupted Goal did not release capacity',
          uiTimeoutMs
        )
        const transcript = await request('runtime.tasks.transcript', {
          address: { deviceId: ownerTask.deviceId, taskId: taskIds[0] },
          refresh: true,
        })
        const replacementUserId = `${taskIds[0]}-replacement-user`
        const affectedUserIds = [delayedCancel.clientUserMessageId, replacementUserId]
        assert.deepEqual(
          transcript.messages
            .filter(
              message =>
                message.role === 'user' && affectedUserIds.includes(message.clientUserMessageId)
            )
            .map(message => message.clientUserMessageId),
          affectedUserIds,
          'The interrupted and replacement inputs must keep distinct native transcript identities'
        )
        assert.equal(
          transcript.messages.filter(
            message => message.role === 'assistant' && message.content === REPLACEMENT_REPLY
          ).length,
          1,
          'The replacement must finish exactly once after a repeated cancellation of the old input'
        )
        replacementSurvivedLateCancel = true
      } catch (error) {
        verificationFailed = true
        throw error
      } finally {
        for (const release of releases) release()
        const clearGoal = async () => {
          const taskId = taskIds[0]
          const result = await request('runtime.tasks.goal.clear', { taskId })
          assert.equal(result.success, true, `Goal cleanup for ${taskId}: ${result.error ?? ''}`)
        }
        const cleared = await Promise.allSettled(goalSetRequested ? [clearGoal()] : [])
        const cancelled = await Promise.allSettled(
          [...acceptedTasks].map(taskId => request('runtime.tasks.cancel', { taskId }))
        )
        const restored = await Promise.allSettled([request('runtime.settings.update', original)])
        const errors = [...cleared, ...cancelled, ...restored]
          .filter(result => result.status === 'rejected')
          .map(result => result.reason)
        if (errors.length) {
          const error = new AggregateError(errors, 'Goal concurrency fixture cleanup failed')
          if (!verificationFailed) throw error
          console.error(error)
        }
      }
    },
  }
}
