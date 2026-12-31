import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDesktopScenario as createExistingScenario } from './coordination-arrangements.scenario.mjs'
import { requestExecutor } from '../modules/executor-rpc.mjs'
import { until } from '../modules/plugin-regression-fixture.mjs'
import { openAssistantSchedules } from '../modules/workbench-navigation.mjs'
import {
  assistantMessage,
  createSse,
  isReplyPredictionRequest,
  readRequestBody,
  responseCompleted,
  responseCreated,
} from '../modules/response-protocol.mjs'

const USER = 9001
const MARKER = 'CALENDAR_SERIAL_QUEUE_WORK'
const AUTOMATION = 'calendar-serialized-deadlines'
const PERSONAL_AUTOMATION = 'personal-schedule-after-restart'
const PERSONAL_PROMPT = 'Review the linked project after restart'
const WORKSPACE_PROJECT = 'arrangement-recovery-workspace'

const REJECTED = 'calendar-rejected-options'
const UNCERTAIN = 'calendar-journal-unavailable'
const SUPERSEDED = 'calendar-cancelled-latest'
const JOURNAL_FAILURE = 'Calendar command journal write interrupted'

function seedDeadlines(state, automationId, runs) {
  for (const offset of [2000, 1000]) {
    const id =
      runs.length === 0 && automationId === UNCERTAIN
        ? `interrupted-journal-write-${randomUUID()}${randomUUID()}`
        : randomUUID()
    const at = new Date(Date.now() - offset).toISOString()
    const run = {
      id,
      automationId,
      scheduledFor: at,
      trigger: 'scheduled',
      status: 'pending',
      taskId: null,
      error: null,
      createdAt: at,
      updatedAt: at,
      coordination: {
        userId: USER,
        roleId: '@primary',
        automationVersion: state.automations[automationId].version,
        taskId: `stand-in-arrangement-${USER}-${id}`,
      },
    }
    state.runs.push(run)
    runs.push(run)
  }
}

// Fail only the first uncertain command's real SQLite transaction. Its distinctive
// task ID length selects the sealed owner (12-byte nonce and 16-byte tag) without
// reading keys, changing a receipt or interfering with the other arrangements.
function withQueue(home, statement) {
  const db = new DatabaseSync(join(home, 'runtime-work', 'turn-queue-v2.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(statement)
  } finally {
    db.close()
  }
}

function installJournalFault(home, taskId) {
  withQueue(
    home,
    `CREATE TRIGGER calendar_admission_fault BEFORE INSERT ON records
    WHEN NEW.kind = 3 AND length(NEW.owner) = ${Buffer.byteLength(taskId) + 12 + 16}
    BEGIN SELECT RAISE(ABORT, '${JOURNAL_FAILURE}'); END`
  )
}

function receipt(rpc, run) {
  return rpc('runtime.tasks.commands.get', {
    taskId: run.coordination.taskId,
    commandId: `arrangement-run:${run.id}`,
    userId: USER,
  })
}

/** Reuse the existing recovery checkpoint and hold only its model service. */
export function createDesktopScenario(options) {
  const existing = createExistingScenario(options)
  let calls = 0
  let releaseFirst
  let failureDiagnostics
  return {
    ...existing,
    diagnostics() {
      return { calls, failureDiagnostics }
    },
    async handleHttp(request, response, url) {
      if (request.method !== 'POST' || !['/responses', '/v1/responses'].includes(url.pathname))
        return false
      const body = await readRequestBody(request)
      if (await existing.handleHttp(request, response, url)) return true
      const input = JSON.stringify(body.input ?? [])
      const serialized = input.includes(MARKER)
      if (isReplyPredictionRequest(body) || (!serialized && !input.includes(PERSONAL_PROMPT)))
        return false
      const id = serialized ? `serialized-calendar-${++calls}` : 'personal-schedule-run'
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      const finish = () =>
        response.end(
          createSse([
            responseCreated(id),
            assistantMessage('本轮安排已完成'),
            responseCompleted(id),
          ])
        )
      if (serialized && calls === 1) releaseFirst = finish
      else finish()
      return true
    },
    async verify(control) {
      await existing.verify(control)
      const rpc = (method, params = {}) =>
        requestExecutor(control, method, params, options.uiTimeoutMs)
      const initial = await rpc('runtime.stand_in.personal.get', { userId: USER })
      const catalog = await rpc('runtime.runner.catalog')
      const model = catalog.models.find(row => row.runtime === 'codex' && row.is_default)
      assert.ok(model)
      const runs = []
      const rejected = []
      const uncertain = []
      const superseded = []
      let faultInstalled = false
      const interruptedRunId = randomUUID()
      try {
        await rpc('runtime.stand_in.personal.save', {
          userId: USER,
          settings: {
            ...initial,
            primary: {
              ...initial.primary,
              enabled: true,
              prompt: '',
              preferences: '',
              model,
              workspace: {
                projectKey: 'arrangement-recovery-workspace',
                workspacePath: options.workspacePath,
                executionMode: 'current_workspace',
              },
              calendar: {
                policy: {
                  automatic: true,
                  askBeforeAct: true,
                  immediate: true,
                },
              },
            },
          },
        })
        for (const [id, taskOptions] of [
          [AUTOMATION, {}],
          [REJECTED, { modelOptions: { summary: 'unsupported-summary' } }],
          [UNCERTAIN, {}],
          [SUPERSEDED, {}],
        ]) {
          await rpc('runtime.automations.create', {
            automation: {
              id,
              version: 0,
              name: '同一安排逐轮执行',
              prompt: MARKER,
              enabled: true,
              timezone: 'UTC',
              schedule: { type: 'interval', value: 1, unit: 'hours' },
              conversationMode: 'independent',
              taskRequest: {
                standInOwner: { userId: USER, roleId: '@primary' },
                standInCalendar: {},
              },
              taskPayload: { runtime: 'codex', title: '同一安排逐轮执行', ...taskOptions },
            },
          })
        }
        await rpc('runtime.automations.create', {
          automation: {
            id: PERSONAL_AUTOMATION,
            version: 0,
            name: '恢复项目定时任务',
            prompt: 'Review the linked project',
            enabled: true,
            timezone: 'UTC',
            schedule: { type: 'one_time', execute_at: '2099-01-01T00:00:00Z' },
            taskRequest: {
              deviceId: 'local-device',
              runtime: 'codex',
              message: 'Review the linked project',
              runtimeProjectKey: WORKSPACE_PROJECT,
            },
            taskPayload: { runtime: 'codex', title: '恢复项目定时任务' },
          },
        })
        await options.restartDesktopApp({
          afterStop: async () => {
            const path = join(options.executorHome, 'runtime-work', 'automations.json')
            const state = JSON.parse(await readFile(path, 'utf8'))
            seedDeadlines(state, AUTOMATION, runs)
            seedDeadlines(state, REJECTED, rejected)
            seedDeadlines(state, UNCERTAIN, uncertain)
            seedDeadlines(state, SUPERSEDED, superseded)
            const [older, latest] = superseded
            const earlier = new Date(Date.parse(latest.createdAt) - 3_600_000).toISOString()
            Object.assign(older, { scheduledFor: earlier, createdAt: earlier, updatedAt: earlier })
            latest.status = 'cancelled'
            state.automations[SUPERSEDED].lastRunAt = latest.createdAt
            installJournalFault(options.executorHome, uncertain[0].coordination.taskId)
            faultInstalled = true
            const interruptedAt = new Date(Date.now() - 60_000).toISOString()
            state.runs.push({
              id: interruptedRunId,
              automationId: PERSONAL_AUTOMATION,
              scheduledFor: interruptedAt,
              trigger: 'scheduled',
              status: 'running',
              taskId: 'interrupted-unowned-task',
              createdAt: interruptedAt,
              updatedAt: interruptedAt,
            })
            await writeFile(path, JSON.stringify(state))
          },
        })
        await until(
          () => rpc('runtime.automation_runs.list'),
          result =>
            calls === 1 &&
            result.items.some(run => run.id === runs[0].id && run.status === 'running'),
          'The first real calendar execution did not reach its model',
          options.modelResponseTimeoutMs + options.uiTimeoutMs
        )
        // Discovery enqueues all due occurrences even when the background worker admits one per pass.
        await rpc('runtime.coordination.contexts')
        const failures = await until(
          () => rpc('runtime.automation_runs.list'),
          ({ items }) =>
            [...rejected, uncertain[0]].every(expected =>
              items.some(item => item.id === expected.id && item.status === 'needs_attention')
            ),
          'Both rejected deadlines must settle while the interrupted command retains its claim',
          options.uiTimeoutMs
        )
        const skipped = failures.items.find(row => row.id === superseded[0].id)
        assert.equal(skipped.status, 'skipped')
        assert.equal(skipped.taskId, null)
        assert.equal(failures.items.find(row => row.id === superseded[1].id).status, 'cancelled')
        await assert.rejects(receipt(rpc, superseded[0]), { rpcCode: 'not_found' })
        for (const expected of rejected) {
          const item = failures.items.find(row => row.id === expected.id)
          assert.equal(item.taskId, null)
          assert.equal(item.error, 'Unsupported reasoning summary')
          await assert.rejects(receipt(rpc, expected), { rpcCode: 'not_found' })
        }
        const interrupted = failures.items.find(row => row.id === uncertain[0].id)
        assert.equal(interrupted.taskId, uncertain[0].coordination.taskId)
        assert.match(interrupted.error, new RegExp(JOURNAL_FAILURE))
        await assert.rejects(receipt(rpc, uncertain[0]), { rpcCode: 'not_found' })
        withQueue(options.executorHome, 'DROP TRIGGER calendar_admission_fault')
        faultInstalled = false
        // A second snapshot while the first model is held must retain the next deadline.
        const contexts = await rpc('runtime.coordination.contexts', {})
        const context = contexts.contexts.find(row => row.id === `personal:${USER}`)
        assert.ok(context)
        const snapshot = await rpc('runtime.coordination.snapshot', {
          contextId: context.id,
          revision: context.revision,
        })
        assert.ok(
          !snapshot.events.some(
            event => event.kind === 'calendar' && JSON.parse(event.sourceKey)[0].id === UNCERTAIN
          ),
          'An unconfirmed calendar must not offer the next deadline to the router'
        )
        const blocked = await rpc('runtime.automation_runs.list', {})
        assert.equal(blocked.items.find(run => run.id === runs[1].id).status, 'pending')
        assert.equal(blocked.items.find(run => run.id === uncertain[1].id).status, 'pending')
        assert.equal(calls, 1, 'The same arrangement must not execute overlapping model turns')
        releaseFirst()
        releaseFirst = null
        await until(
          () => rpc('runtime.automation_runs.list'),
          result =>
            runs.every(expected =>
              result.items.some(run => run.id === expected.id && run.status === 'succeeded')
            ),
          'Both preserved deadlines must finish in order after the first execution releases',
          options.modelResponseTimeoutMs + options.uiTimeoutMs
        )
        for (const run of runs) {
          const command = await receipt(rpc, run)
          assert.equal(command.state, 'settled')
          assert.equal(command.taskId, run.coordination.taskId)
        }
        const retained = await rpc('runtime.automation_runs.list', { automationId: UNCERTAIN })
        assert.equal(retained.items.find(row => row.id === uncertain[1].id).status, 'pending')
        await assert.rejects(receipt(rpc, uncertain[1]), { rpcCode: 'not_found' })
        assert.equal(calls, 2, 'Each deadline must execute exactly once')

        const schedules = await openAssistantSchedules(control, options.uiTimeoutMs)
        const inSchedules = id => `${schedules} [data-testid="${id}"]`
        const scheduledItem = inSchedules(`automation-open-${PERSONAL_AUTOMATION}`)
        const projectPicker = inSchedules('automation-project-select')
        const saveButton = inSchedules('automation-save-button')
        await control.command('waitFor', scheduledItem, { visible: true })
        const assistantItem = inSchedules(`automation-open-${AUTOMATION}`)
        assert.equal(
          Number(await control.command('getElementCount', assistantItem)),
          0,
          'Scheduled must not expose a calendar entry outside the active assistant directory'
        )
        await control.command('clickWhenEnabled', scheduledItem)
        const interruptedStatus = inSchedules(`automation-run-status-${interruptedRunId}`)
        await control.command('waitFor', interruptedStatus, { text: '需要关注' })
        await control.command('scrollIntoView', interruptedStatus)
        await options.captureScreenshot(control, 'automation-interrupted-run.png')
        await control.command('waitFor', projectPicker, { text: 'Arrangement workspace' })
        await control.command('fill', inSchedules('automation-prompt-input'), {
          value: PERSONAL_PROMPT,
        })
        await control.command('clickWhenEnabled', saveButton)
        await control.command('waitFor', saveButton, { visible: false })
        await control.command('waitFor', projectPicker, { text: 'Arrangement workspace' })
        await control.command('click', inSchedules('automation-detail-close'))
        await control.command('clickWhenEnabled', scheduledItem)
        await control.command('waitFor', projectPicker, { text: 'Arrangement workspace' })
        await control.command('scrollIntoView', projectPicker)
        await options.captureScreenshot(control, 'automation-reopened-project.png')
        const saved = await rpc('runtime.automations.get', { automationId: PERSONAL_AUTOMATION })
        assert.equal(saved.automation.taskRequest.runtimeProjectKey, WORKSPACE_PROJECT)

        const actionsId = `automation-detail-actions-${PERSONAL_AUTOMATION}`
        const actions = inSchedules(actionsId)
        const menu = `[data-testid="${actionsId}-menu"]`
        await control.command('clickWhenEnabled', actions)
        await control.command('waitFor', menu, { visible: true, timeoutMs: 5000 })
        const [triggerBounds] = JSON.parse(await control.command('getElementMetrics', actions))
        const [menuBounds] = JSON.parse(await control.command('getElementMetrics', menu))
        assert.ok(
          triggerBounds && menuBounds && menuBounds.top > triggerBounds.bottom,
          'The scheduled actions menu must open below its trigger'
        )
        await control.command('clickWhenEnabled', '[data-testid="automation-run-now-button"]')
        await control.command('waitFor', inSchedules('automation-run-history'), {
          text: '已完成',
          timeoutMs: options.modelResponseTimeoutMs,
        })
        const personalRuns = await rpc('runtime.automation_runs.list', {
          automationId: PERSONAL_AUTOMATION,
        })
        const manualRun = personalRuns.items.find(run => run.trigger === 'manual')
        assert.ok(manualRun?.taskId, 'The personal schedule must create a workbench task')
        const openRun = inSchedules(`automation-run-open-${manualRun.id}`)
        await control.command('scrollIntoView', openRun)
        await control.command('clickWhenEnabled', openRun, { timeoutMs: 5000 })
        const assistant = '[data-testid="assistant-message-content"]'
        await control.command('waitFor', assistant, { text: '本轮安排已完成', timeoutMs: 10000 })
        const { location } = JSON.parse(await control.command('snapshot', 'body'))
        assert.equal(new URL(location).searchParams.get('taskId'), manualRun.taskId)
      } catch (error) {
        failureDiagnostics = {
          runs: await rpc('runtime.automation_runs.list'),
          processing: await rpc('runtime.stand_in.processing.status', { userId: USER }),
        }
        throw error
      } finally {
        releaseFirst?.()
        if (faultInstalled) withQueue(options.executorHome, 'DROP TRIGGER calendar_admission_fault')
        await rpc('runtime.automations.delete', { automationId: REJECTED })
        await rpc('runtime.automations.delete', { automationId: UNCERTAIN })
        await rpc('runtime.automations.delete', { automationId: SUPERSEDED })
        await rpc('runtime.automations.delete', { automationId: AUTOMATION })
        await rpc('runtime.automations.delete', { automationId: PERSONAL_AUTOMATION })
        const latest = await rpc('runtime.stand_in.personal.get', { userId: USER })
        await rpc('runtime.stand_in.personal.save', {
          userId: USER,
          settings: { ...initial, version: latest.version },
        })
      }
    },
  }
}
