import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createDesktopScenario as serializedCalendar } from './serialized-calendar-arrangements.scenario.mjs'

const calendarId = 'calendar-serialized-deadlines'

function retainedClaim(automation, template, hoursAgo) {
  const { userId, roleId } = template.coordination
  const runId = randomUUID()
  const at = new Date(Date.now() - hoursAgo * 3600000).toISOString()
  const taskId = `stand-in-arrangement-${userId}-${runId}`
  const run = {
    ...template,
    id: runId,
    scheduledFor: at,
    createdAt: at,
    updatedAt: at,
    coordination: { ...template.coordination, taskId },
    taskId,
    status: hoursAgo === 1 ? 'succeeded' : 'failed',
  }
  const hash = createHash('sha256')
    .update(JSON.stringify([userId, ['calendar', runId]]))
    .digest('hex')
  const event = {
    id: `stand-in-event:${hash}`,
    userId,
    status: 'pending',
    createdAt: at,
    kind: 'calendar',
    roleScoped: true,
    roleIds: [roleId],
    runId,
    automationId: calendarId,
    automationVersion: automation.version,
    notBefore: at,
    title: automation.name,
    message: { id: runId, text: automation.prompt, at },
    source: { providerId: 'calendar', id: calendarId, name: automation.name },
  }
  const action = {
    id: `stand-in-action:${randomUUID()}`,
    userId,
    batchId: randomUUID(),
    createdAt: at,
    kind: 'create_work',
    arguments: { eventIds: [event.id] },
    status: 'failed',
  }
  return { run, event, action }
}

function withStore(home, operation) {
  const db = new DatabaseSync(join(home, 'data', 'tasks.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    operation(db)
  } finally {
    db.close()
  }
}

// Extend the same stopped-writer recovery boundary, without another Electron restart.
// The original scenario requires both subsequent deadlines to succeed with exactly two turns.
export function createDesktopScenario(options) {
  const claims = []
  const scenario = serializedCalendar({
    ...options,
    restartDesktopApp: restart =>
      options.restartDesktopApp({
        ...restart,
        async afterStop() {
          await restart.afterStop()
          const path = join(options.executorHome, 'runtime-work', 'automations.json')
          const state = JSON.parse(await readFile(path, 'utf8'))
          const automation = state.automations[calendarId]
          if (!automation) return
          const template = state.runs.find(
            run => run.automationId === calendarId && run.status === 'pending'
          )
          assert.ok(template)
          for (const hours of [3, 2, 1]) {
            const claim = retainedClaim(automation, template, hours)
            claims.push(claim)
            // The oldest run has already been pruned, but its failed routing intent remains.
            if (hours !== 3) state.runs.push(claim.run)
          }
          await writeFile(path, JSON.stringify(state))
          withStore(options.executorHome, db => {
            const insert = db.prepare(
              'INSERT INTO loop_items (id,resource_type,metadata,created_at,updated_at) VALUES (?,?,?,?,?)'
            )
            for (const { event, action } of claims) {
              for (const [kind, row] of [
                ['stand_in_event', event],
                ['stand_in_action', action],
              ]) {
                insert.run(row.id, kind, JSON.stringify(row), row.createdAt, row.createdAt)
              }
            }
          })
        },
      }),
  })
  return {
    ...scenario,
    async verify(control) {
      try {
        await scenario.verify(control)
        assert.equal(claims.length, 3)
        withStore(options.executorHome, db => {
          const routes =
            db.prepare(`SELECT action.id, json_extract(action.metadata,'$.status') AS status
            FROM loop_items AS action, json_each(action.metadata,'$.arguments.eventIds') AS event
            WHERE action.resource_type='stand_in_action' AND event.value=?`)
          for (const { event, action } of claims) {
            const rows = routes.all(event.id)
            assert.equal(rows.length, 1, `Calendar event ${event.id} must not be routed twice`)
            assert.equal(rows[0].id, action.id)
            assert.equal(rows[0].status, 'failed')
          }
        })
      } finally {
        if (claims.length)
          withStore(options.executorHome, db => {
            const remove = db.prepare('DELETE FROM loop_items WHERE id IN (?,?)')
            for (const { event, action } of claims) remove.run(event.id, action.id)
          })
      }
    },
  }
}
