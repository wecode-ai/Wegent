import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import { readMcpToolOutput } from './mcp-tool-results.mjs'
import {
  assistantMessage,
  createSse,
  mcpToolRequestEvents,
  modelMessageText,
  requestContainsToolOutput,
  responseCompleted,
  responseCreated,
} from './response-protocol.mjs'
import { testId } from './plugin-regression-fixture.mjs'
import { waitForValue } from './wait.mjs'

// The local assistant needs no cloud account.
const userId = 0
const NAME = 'Standalone assistant schedule'
const REQUEST = 'Create the standalone schedule for the local assistant.'
const WORK = 'ASSISTANT_STANDALONE_SCHEDULE_WORK'
const CREATE = 'assistant-standalone-schedule-create'

async function sandboxOfLatestTurn(codexHome, threadId) {
  const sessions = join(codexHome, 'sessions')
  const entries = await readdir(sessions, { recursive: true, withFileTypes: true })
  const rollout = entries.find(entry => entry.isFile() && entry.name.endsWith(`${threadId}.jsonl`))
  if (!rollout) return null
  const text = await readFile(join(rollout.parentPath, rollout.name), 'utf8')
  const turns = text
    .slice(0, text.lastIndexOf('\n'))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(event => event.type === 'turn_context')
  return turns.at(-1)?.payload.sandbox_policy?.type ?? null
}

/** An assistant creates a standalone schedule with the real tool; only the model is simulated. */
export function createAssistantStandaloneSchedule({
  executorHome,
  uiTimeoutMs,
  modelResponseTimeoutMs,
}) {
  const codexHome = join(executorHome, 'codex')
  let workRequests = 0
  return {
    handleModel(body, response) {
      const input = Array.isArray(body.input) ? body.input : []
      const message = modelMessageText(input.findLast(item => item.role === 'user'))
      let id
      let events
      if (message.includes(WORK)) {
        id = `assistant-standalone-work-${++workRequests}`
        events = [assistantMessage('Scheduled work finished.')]
      } else if (message.includes(REQUEST)) {
        id = CREATE
        if (requestContainsToolOutput(body, CREATE)) {
          const result = JSON.parse(readMcpToolOutput(body, CREATE))
          assert.ok(result.automation?.id, JSON.stringify(result))
          events = [assistantMessage('Schedule created.')]
        } else {
          events = mcpToolRequestEvents(body, {
            toolName: 'create_automation',
            directToolName: 'mcp__wework_control__create_automation',
            argumentsValue: {
              name: NAME,
              prompt: WORK,
              schedule: { type: 'interval', value: 1, unit: 'days' },
              timezone: 'UTC',
              enabled: false,
              conversation_mode: 'independent',
            },
            searchCallId: `${CREATE}-search`,
            toolCallId: CREATE,
          }).events
        }
      } else return false
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.end(createSse([responseCreated(id), ...events, responseCompleted(id)]))
      return true
    },
    async verify(control) {
      const rpc = (method, params) => requestExecutor(control, method, params, uiTimeoutMs)
      const settings = await rpc('runtime.stand_in.personal.get', { userId })
      const catalog = await rpc('runtime.runner.catalog', {})
      const selected = catalog.models.find(item => item.runtime === 'codex' && item.is_default)
      assert.ok(selected, 'Expected a default Codex model for the local assistant')
      const { runtime, provider, model_id } = selected
      await rpc('runtime.stand_in.personal.save', {
        userId,
        settings: {
          ...settings,
          primary: {
            prompt: '',
            preferences: '',
            ...settings.primary,
            enabled: true,
            model: { runtime, provider, model_id },
          },
        },
      })
      const assistant = await rpc('runtime.stand_in.conversation', {
        userId,
        message: REQUEST,
        options: { modelOptions: { permissionMode: 'full-access' } },
      })
      const schedule = await waitForValue(
        () => rpc('runtime.automations.list', {}),
        ({ items }) => items.find(item => item.name === NAME),
        'The assistant did not create its standalone schedule',
        modelResponseTimeoutMs
      )
      assert.equal(schedule.taskRequest.type, 'wework_control')
      assert.equal(schedule.taskRequest.sourceTaskId, assistant.taskId)
      // The end of the assistant's own turn also refreshes the page. Let it pass first.
      await waitForValue(
        async () => (await rpc('runtime.tasks.get', { taskId: assistant.taskId })).task,
        ({ executionState }) => executionState?.phase === 'idle',
        'The assistant did not finish its turn',
        modelResponseTimeoutMs
      )
      await rpc('runtime.automations.run_now', { automationId: schedule.id })
      const run = await waitForValue(
        () => rpc('runtime.automation_runs.list', { automationId: schedule.id }),
        ({ items }) => items.find(item => ['succeeded', 'failed'].includes(item.status)),
        'The standalone assistant schedule did not settle',
        modelResponseTimeoutMs
      )
      assert.equal(run.status, 'succeeded', JSON.stringify(run))
      assert.notEqual(run.taskId, assistant.taskId, 'The run must start its own task')
      assert.equal(workRequests, 1)
      // Nothing on the page started this task: it must be listed and announced on its own.
      await control.command('waitFor', testId(`runtime-local-task-row-${run.taskId}`), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      const bell = testId('wework-notifications-button')
      await control.command('click', bell)
      await control.command('clickWhenEnabled', testId('wework-notifications-category-tasks'))
      await control.command('waitFor', testId(`wework-notification-task-${run.taskId}`), {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      await control.command('click', bell)

      const { task } = await rpc('runtime.tasks.get', { taskId: run.taskId })
      assert.notEqual(task.runtimeHandle?.origin?.type, 'stand_in_identity')
      // The assistant runs with full access here, but its saved permission is the read-only default.
      const { task: source } = await rpc('runtime.tasks.get', { taskId: assistant.taskId })
      for (const [name, threadId, expected] of [
        ['assistant', source.threadId, 'danger-full-access'],
        ['scheduled task', task.threadId, 'read-only'],
      ]) {
        assert.ok(threadId, `The ${name} must have a Codex thread`)
        const sandbox = await waitForValue(
          () => sandboxOfLatestTurn(codexHome, threadId),
          Boolean,
          `Codex did not record the sandbox of the ${name}`,
          uiTimeoutMs
        )
        assert.equal(sandbox, expected, `Unexpected Codex sandbox for the ${name}`)
      }
      await rpc('runtime.automations.delete', { automationId: schedule.id })
    },
  }
}
