import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { waitForValue } from './wait.mjs'

// Seed the disposable volume only while its original Executor is stopped.
export function seedCalendar(home, { automationId, ids, userId }) {
  const path = join(home, 'runtime-work', 'automations.json')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  const entry = state.automations[automationId]
  const foreign = structuredClone(entry)
  foreign.id = ids.foreign
  foreign.taskRequest.standInOwner = { userId: userId + 1, roleId: '@primary' }
  state.automations[foreign.id] = foreign
  const now = Date.now()
  // Reverse storage order so the worker must consult scheduledFor.
  for (const [day, key] of ['second', 'first', 'stale', 'foreign'].entries()) {
    const id = ids[key]
    const item = key === 'foreign' ? foreign : entry
    const owner = item.taskRequest.standInOwner.userId
    const at = new Date(now - (day + 1) * 86400000).toISOString()
    state.runs.push({
      id,
      automationId: item.id,
      scheduledFor: at,
      trigger: 'scheduled',
      status: 'pending',
      createdAt: at,
      updatedAt: at,
      coordination: {
        userId: owner,
        roleId: '@primary',
        automationVersion: key === 'stale' ? item.version + 1 : item.version,
        taskId: `stand-in-arrangement-${owner}-${id}`,
      },
    })
  }
  writeFileSync(path, JSON.stringify(state))
}

export function readCalendar(home, { ids, checkpoint }) {
  const conditions = {
    queued: state => state.events.some(event => event.runId === ids.second),
    running: state => state.statuses.first === 'running' && state.statuses.second === 'pending',
    settled: state => state.statuses.first === 'succeeded' && state.statuses.second === 'succeeded',
  }
  return waitForValue(
    () => snapshot(home, ids),
    conditions[checkpoint],
    `Personal worker calendar deadlines did not reach ${checkpoint}`,
    20000
  )
}

function snapshot(home, ids) {
  const { runs } = JSON.parse(readFileSync(join(home, 'runtime-work', 'automations.json'), 'utf8'))
  const statuses = Object.fromEntries(
    Object.entries(ids).map(([key, id]) => [key, runs.find(run => run.id === id)?.status])
  )
  const db = new DatabaseSync(join(home, 'data', 'tasks.sqlite'), { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const events = db
      .prepare(
        `SELECT id, json_extract(metadata, '$.runId') AS runId,
               json_extract(metadata, '$.userId') AS owner
         FROM loop_items
        WHERE resource_type = 'stand_in_event'
          AND json_extract(metadata, '$.runId') IN (?, ?, ?, ?)
        ORDER BY created_at, id`
      )
      .all(...Object.values(ids))
    return { statuses, events }
  } finally {
    db.close()
  }
}
