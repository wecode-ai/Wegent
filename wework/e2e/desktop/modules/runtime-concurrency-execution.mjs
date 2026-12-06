import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { requestExecutor } from './executor-rpc.mjs'
import { loadMobileLocalPayloadBuilders } from './mobile-local-payload-builders.mjs'
import { DEFAULT_MODEL_ID, MODEL_API_KEY } from './shared.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'
import { waitForCompletedOwnerTaskThread } from './runtime-task-evidence.mjs'
import {
  assistantMessage,
  createSse,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'

const PREFIX = 'WEWORK_OWNER_CONCURRENCY_'

export function createConcurrencyExecutionVerification({
  workspacePath,
  uiTimeoutMs,
  submittedModelServerUrl,
}) {
  const requested = new Map()
  const releases = new Map()
  const taskIds = []
  const promptFor = (kind, index) => `${PREFIX}${kind}_${index}`
  const release = (kind, index) => releases.get(promptFor(kind, index))?.resolve()
  return {
    async handleBody(body, response) {
      const text = JSON.stringify(body.input ?? [])
      const prompt = ['personal', 'standIn', 'agent']
        .flatMap(kind => [1, 2, 'followup'].map(index => promptFor(kind, index)))
        .map(value => ({ value, position: text.lastIndexOf(value) }))
        .filter(candidate => candidate.position >= 0)
        .sort((left, right) => right.position - left.position)[0]?.value
      if (!prompt) return false
      const requestsForPrompt = (requested.get(prompt) ?? 0) + 1
      const id = `owner-concurrency-${requested.size}-${requestsForPrompt}`
      requested.set(prompt, requestsForPrompt)
      let held = releases.get(prompt)
      if (!held) {
        held = Promise.withResolvers()
        releases.set(prompt, held)
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.write(createSse([responseCreated(id)]))
      response.flushHeaders()
      await held.promise
      if (!response.destroyed)
        response.end(createSse([assistantMessage(`${prompt}_DONE`), responseCompleted(id)]))
      return true
    },
    cleanup() {
      for (const { resolve } of releases.values()) resolve()
    },
    diagnostics() {
      return {
        taskIds: [...taskIds],
        modelRequests: [...requested.keys()],
        modelRequestCounts: Object.fromEntries(requested),
      }
    },
    async verify(control, { request, userId = 9001 } = {}) {
      const origin = request ? undefined : await control.command('getLocationOrigin', 'body')
      const rpc =
        request ??
        ((method, params) => requestExecutor(control, method, params, uiTimeoutMs, { origin }))
      const taskIdFor = (kind, index) =>
        kind === 'standIn'
          ? `stand-in-chat-${userId}-role-concurrency-${index}`
          : `owner-concurrency-${kind}-${index}`
      const original = await rpc('runtime.settings.get', {})
      const settings = {
        maxConcurrentTasks: 1,
        maxConcurrentStandInTasks: 1,
        maxConcurrentAgentTasks: 1,
      }
      const capacity = () => rpc('runtime.capacity.get', {})
      const waitForCompletedThread = taskId =>
        waitForCompletedOwnerTaskThread(
          async id => (await rpc('runtime.tasks.get', { taskId: id })).task,
          taskId,
          uiTimeoutMs
        )
      const waitRequested = prompt =>
        waitForValue(
          async () => [...requested.keys()],
          values => values.includes(prompt),
          `No real model request for ${prompt}`,
          uiTimeoutMs
        )
      const catalog = await rpc('runtime.runner.catalog', {})
      const model = catalog.models.find(value => value.runtime === 'codex' && value.is_default)
      assert.ok(model, 'The concurrency fixture requires the configured real Codex model route')
      const runnerModel = {
        model_id: model.local_model_id,
        model_provider: model.provider,
        runtime_config: { codex: { use_user_config: true, configured: true } },
      }
      let followupModel = runnerModel
      if (submittedModelServerUrl) {
        const { modelInterfaceRuntimeConfig } = await loadMobileLocalPayloadBuilders()
        followupModel = modelInterfaceRuntimeConfig({
          id: 'owner-concurrency-replay',
          modelId: DEFAULT_MODEL_ID,
          displayName: 'Owner concurrency replay',
          baseUrl: new URL('/v1', submittedModelServerUrl).href,
          apiFormat: 'openai-responses',
          apiKey: MODEL_API_KEY,
        })
      }
      const personal = await rpc('runtime.stand_in.personal.get', { userId })
      try {
        await rpc('runtime.stand_in.personal.save', {
          userId,
          settings: {
            ...personal,
            roles: [
              ...personal.roles,
              ...[1, 2].map(index => ({
                id: `concurrency-${index}`,
                name: `Concurrency ${index}`,
                enabled: true,
                prompt: '',
                executionDeviceId: personal.executionDeviceId,
                tags: [],
                collaboration: {
                  enabled: false,
                  allProjects: false,
                  projects: [],
                  excludedProjects: [],
                  tags: [],
                },
              })),
            ],
          },
        })
        await rpc('runtime.settings.update', settings)
        for (const kind of ['personal', 'standIn', 'agent']) {
          for (const index of [1, 2]) {
            const taskId = taskIdFor(kind, index)
            const prompt = promptFor(kind, index)
            const origin =
              kind === 'standIn'
                ? {
                    type: 'stand_in_identity',
                    initiatedBy: 'stand_in_identity',
                    userId,
                    deviceId: personal.executionDeviceId,
                    standInId: `concurrency-${index}`,
                  }
                : kind === 'agent'
                  ? { type: 'project_automation' }
                  : null
            const created = await rpc('runtime.tasks.create', {
              taskId,
              title: prompt,
              runtime: 'codex',
              workspacePath,
              message: prompt,
              ...(index === 2 ? { origin } : {}),
              executionRequest: {
                task_id: taskId,
                subtask_id: `${taskId}-initial`,
                user_id: userId,
                prompt,
                new_session: true,
                origin,
                bot: [{ shell_type: 'Codex', name: 'Concurrency verification' }],
                model_config: runnerModel,
              },
            })
            assert.equal(created.accepted, true)
            taskIds.push(taskId)
            if (index === 1) await waitRequested(prompt)
            else {
              const state = await capacity()
              assert.equal(state.categories[kind].queued, 1)
              assert.equal(
                requested.has(prompt),
                false,
                'A saturated category started its second model turn'
              )
            }
          }
        }
        const full = await capacity()
        assert.equal(full.active, 3)
        assert.equal(full.queued, 3)
        for (const kind of ['personal', 'standIn', 'agent']) {
          assert.equal(full.categories[kind].active, 1)
          assert.equal(full.categories[kind].queued, 1)
        }
        release('standIn', 1)
        await waitRequested(promptFor('standIn', 2))
        assert.equal(requested.has(promptFor('personal', 2)), false)
        assert.equal(requested.has(promptFor('agent', 2)), false)
        await rpc('runtime.settings.update', { maxConcurrentAgentTasks: 2 })
        await waitRequested(promptFor('agent', 2))
        await rpc('runtime.settings.update', { maxConcurrentAgentTasks: 1 })
        const lowered = await capacity()
        assert.equal(
          lowered.categories.agent.active,
          2,
          'Lowering a limit interrupted an active task'
        )
        assert.equal(lowered.categories.personal.queued, 1)
        release('personal', 1)
        await waitRequested(promptFor('personal', 2))
        // After checking capacity under contention, settle each held turn with its own receipt.
        for (const kind of ['personal', 'standIn', 'agent']) {
          for (const index of [1, 2]) {
            release(kind, index)
            await waitForCompletedThread(taskIdFor(kind, index))
          }
        }
        await waitForValue(
          capacity,
          state => state.active === 0 && state.queued === 0,
          'Concurrency fixture did not settle',
          uiTimeoutMs
        )
        for (const kind of ['standIn', 'agent']) {
          const taskId = taskIdFor(kind, 1)
          const prompt = promptFor(kind, 'followup')
          const followup = {
            taskId,
            message: prompt,
            clientUserMessageId: `${taskId}-followup-user`,
            executionRequest: {
              task_id: taskId,
              subtask_id: `${taskId}-followup`,
              user_id: userId,
              prompt,
              new_session: false,
              bot: [{ shell_type: 'Codex', name: 'Concurrency verification' }],
              model_config: kind === 'standIn' ? followupModel : runnerModel,
            },
          }
          const response = await rpc('runtime.tasks.send', followup)
          assert.equal(response.accepted, true)
          await waitRequested(prompt)
          if (kind === 'standIn') {
            const inputDigest = createHash('sha256')
              .update(followup.clientUserMessageId)
              .digest('hex')
            const commandId = `stand-in-owner-input:${inputDigest}`
            const original = await rpc('runtime.tasks.commands.get', { taskId, commandId, userId })
            assert.equal(original.commandId, commandId)
            assert.ok(original.commandFingerprint, 'The first send must persist its input identity')
            const replay = await rpc('runtime.tasks.send', followup)
            assert.equal(replay.accepted, true)
            assert.equal(replay.taskId, taskId)
            assert.equal(replay.commandId, original.commandId)
            assert.equal(replay.commandFingerprint, original.commandFingerprint)
          }
          const state = await capacity()
          assert.equal(
            state.categories[kind].active,
            1,
            'A follow-up lost its original execution owner'
          )
          assert.equal(
            state.categories.personal.active,
            0,
            'A background follow-up consumed personal capacity'
          )
          release(kind, 'followup')
          await waitForCompletedThread(taskId)
          await waitForValue(
            capacity,
            current => current.active === 0 && current.queued === 0,
            'The follow-up did not release its owner capacity',
            uiTimeoutMs
          )
          assert.equal(requested.get(prompt), 1, 'A follow-up executed more than once')
        }
      } finally {
        for (const { resolve } of releases.values()) resolve()
        try {
          for (const taskId of taskIds) await rpc('runtime.tasks.cancel', { taskId })
        } finally {
          try {
            await rpc('runtime.settings.update', original)
          } finally {
            const current = await rpc('runtime.stand_in.personal.get', { userId })
            await rpc('runtime.stand_in.personal.save', {
              userId,
              settings: { ...personal, version: current.version },
            })
          }
        }
      }
    },
  }
}
