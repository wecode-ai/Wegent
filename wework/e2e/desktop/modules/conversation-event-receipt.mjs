import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

function withEventStore(executorHome, read) {
  const database = new DatabaseSync(
    join(executorHome, 'runtime-work', 'conversation-event-subscriptions.sqlite'),
    { readOnly: true }
  )
  try {
    // Match the connection event store's five-second lock budget.
    database.exec('PRAGMA busy_timeout = 5000')
    return read(database)
  } finally {
    database.close()
  }
}

export function readMergeReceipts(executorHome, taskId) {
  return withEventStore(executorHome, database => {
    const records = database
      .prepare(
        `SELECT section,active,expires,json_extract(value, '$.digest') AS digest
       FROM records WHERE task=? AND section IN ('merge_failures','merge_failure_waits')`
      )
      .all(taskId)
    const failures = records.filter(row => row.section === 'merge_failures')
    if (failures.length > 1) throw new Error('Multiple receipts for the single merge wait')
    return { failure: failures[0], waits: records.length - failures.length }
  })
}

export function readConversationEventReceipt(executorHome, taskId, subscriptionKey) {
  return withEventStore(executorHome, database =>
    database
      .prepare(
        `SELECT status, json_extract(value, '$.after_sequence') AS afterSequence, json_extract(value, '$.operation_id') AS operationId,
                json_extract(value, '$.reused_operation_id') AS reusedOperationId,
                json_extract(value, '$.observation_id') AS observationId,
                json_extract(value, '$.error_code') AS errorCode,
                json_extract(value, '$.session.engine') AS sessionEngine,
                json_extract(value, '$.session.id') AS sessionId
         FROM records
         WHERE section='operations' AND task=? AND json_extract(value, '$.subscription_key')=?`
      )
      .get(taskId, subscriptionKey)
  )
}
