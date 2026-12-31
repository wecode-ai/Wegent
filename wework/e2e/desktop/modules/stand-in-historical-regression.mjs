import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assistantMessage } from './response-protocol.mjs'

export const NEW_CASE = ['delta', 'Which export format should I use?', 'Use CSV.']

/** A format-specific improvement loses the previously demonstrated triage behavior. */
export function regressionReply(type, payload) {
  const candidate = 'Answer every request with the export format.'
  if (type === 'propose') {
    return [assistantMessage(JSON.stringify({ prompt: candidate, reason: 'Specify a format.' }))]
  }
  const baseline = 'Which operation is affected?'
  const format = 'Use CSV.'
  if (type === 'replay') {
    return [
      assistantMessage(
        JSON.stringify({ answer: payload.rolePrompt === candidate ? format : baseline })
      ),
    ]
  }
  const fresh = payload.scene === NEW_CASE[1]
  const better = fresh ? format : baseline
  assert.deepEqual(new Set([payload.A, payload.B]), new Set([baseline, format]))
  return [
    assistantMessage(
      JSON.stringify({
        winner: payload.A === better ? 'A' : 'B',
        reason: fresh ? 'The owner chose CSV.' : 'An export format does not address the delay.',
        A: null,
        B: null,
      })
    ),
  ]
}

const FOLLOW_UP = 'For that same export, should I send CSV or JSON?'

// A role conversation restates the connected request without sharing its native thread ID.
export function seedExportFollowUp(executorHome, userId, roleId) {
  const at = new Date().toISOString()
  const database = new DatabaseSync(join(executorHome, 'data', 'tasks.sqlite'))
  try {
    database.exec('PRAGMA busy_timeout = 5000')
    const insert = database.prepare(
      "INSERT INTO loop_items(id, resource_type, metadata, created_at, updated_at) VALUES (?, 'stand_in_memory', ?, ?, ?)"
    )
    for (const [index, [scene, actual, expected]] of [
      [FOLLOW_UP, 'Use JSON.', NEW_CASE[2]],
      ['The deploy queue has stalled.', 'Retry the deploy.', 'Check the queue length.'],
      ['I cannot open the report.', 'Regenerate it.', 'Check report permissions.'],
    ].entries()) {
      const id = 'learning-correction-' + index
      const memory = {
        id,
        userId,
        version: 1,
        content: expected,
        scope: { kind: 'role', roleId },
        createdAt: at,
        evidence: {
          taskId: 'stand-in-chat-' + userId + '-role-' + roleId,
          messageId: id + '-correction',
          trainingCase: {
            roleId,
            group: id,
            kind: 'correction',
            scene,
            actual,
            expected,
            expectedAuthor: 'owner',
          },
        },
      }
      insert.run(id, JSON.stringify(memory), at, at)
    }
  } finally {
    database.close()
  }
}

export function followUpReply(type, payload) {
  const reply = value => [assistantMessage(JSON.stringify(value))]
  if (type === 'propose') {
    return reply({ prompt: 'Clarify delays before diagnosing.', reason: 'Check the timing.' })
  }
  const format = [FOLLOW_UP, NEW_CASE[1]].includes(payload.scene)
  if (type === 'replay') return reply({ answer: format ? NEW_CASE[2] : 'When did it start?' })

  const duplicate = payload.scene === FOLLOW_UP && payload.otherScenes.includes(NEW_CASE[1])
  assert.ok(!payload.otherScenes.includes(FOLLOW_UP), 'Excluded scenes must not affect later cases')
  return reply({
    winner: duplicate ? 'duplicate' : 'tie',
    reason: duplicate ? 'Both requests concern the same export.' : 'Both replies are identical.',
    A: null,
    B: null,
  })
}
