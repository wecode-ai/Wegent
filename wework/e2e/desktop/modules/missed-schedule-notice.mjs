import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { requestExecutor } from './executor-rpc.mjs'
import { testId } from './plugin-regression-fixture.mjs'

const DAILY = { id: 'missed-schedule-daily', name: 'Missed daily report' }
const STOCK = { id: 'missed-schedule-stock', name: 'Missed stock check' }
// The scheduler first checks for due schedules 30 seconds after the executor starts.
const SCHEDULER_TIMEOUT_MS = 60_000

const bell = testId('wework-notifications-button')
const notice = testId('wework-notification-missed-schedules')

/** Recurring schedules missed while the app is closed are announced once after it reopens. */
export function createMissedScheduleNotice({ executorHome, restartDesktopApp, uiTimeoutMs }) {
  const statePath = join(executorHome, 'runtime-work', 'automations.json')

  // The app is closed here: moving the due time back stands in for waiting until it passes.
  const restartAfterMissing = schedules =>
    restartDesktopApp({
      afterStop: async () => {
        const state = JSON.parse(await readFile(statePath, 'utf8'))
        const missedAt = new Date(Date.now() - 10 * 60_000).toISOString()
        for (const { id } of schedules) {
          assert.ok(state.automations[id]?.nextRunAt, `Schedule ${id} was not saved`)
          state.automations[id].nextRunAt = missedAt
        }
        await writeFile(statePath, JSON.stringify(state))
      },
    })

  const readNotice = async control => {
    await control.command('waitFor', testId('wework-notifications-unread'), {
      visible: true,
      timeoutMs: SCHEDULER_TIMEOUT_MS,
    })
    await control.command('click', bell)
    await control.command('clickWhenEnabled', testId('wework-notifications-category-tasks'))
    await control.command('waitFor', notice, { visible: true, timeoutMs: SCHEDULER_TIMEOUT_MS })
    return control.command('getText', notice)
  }

  return {
    async createSchedules(control) {
      for (const { id, name } of [DAILY, STOCK]) {
        await requestExecutor(
          control,
          'runtime.automations.create',
          {
            automation: {
              id,
              version: 0,
              name,
              prompt: 'This schedule must not run.',
              enabled: true,
              timezone: 'UTC',
              schedule: { type: 'interval', value: 1, unit: 'days' },
              conversationMode: 'independent',
              taskPayload: { runtime: 'codex', title: name },
            },
          },
          uiTimeoutMs
        )
      }
    },
    restartAfterMissingBoth: () => restartAfterMissing([DAILY, STOCK]),
    async verify(control) {
      const both = await readNotice(control)
      assert.ok(both.includes(DAILY.name) && both.includes(STOCK.name), both)
      await control.command('click', notice)
      for (const { id } of [DAILY, STOCK]) {
        await control.command('waitFor', testId(`automation-row-${id}`), {
          visible: true,
          timeoutMs: uiTimeoutMs,
        })
      }

      // After another restart only the new miss is announced: the read one must not return.
      await restartAfterMissing([DAILY])
      const next = await readNotice(control)
      assert.ok(next.includes(DAILY.name), next)
      assert.ok(!next.includes(STOCK.name), `A read notice returned: ${next}`)
      await control.command('click', bell)

      for (const { id } of [DAILY, STOCK]) {
        const { items } = await requestExecutor(
          control,
          'runtime.automation_runs.list',
          { automationId: id },
          uiTimeoutMs
        )
        assert.deepEqual(
          items.map(({ status, taskId }) => ({ status, taskId: taskId ?? null })),
          Array.from({ length: id === DAILY.id ? 2 : 1 }, () => ({
            status: 'skipped',
            taskId: null,
          })),
          'A missed recurring run must stay skipped'
        )
        await requestExecutor(
          control,
          'runtime.automations.delete',
          { automationId: id },
          uiTimeoutMs
        )
      }
    },
  }
}
