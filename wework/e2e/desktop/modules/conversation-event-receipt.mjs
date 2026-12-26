import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

export function readConversationEventReceipt(executorHome, taskId, subscriptionKey) {
  const database = new DatabaseSync(
    join(executorHome, 'runtime-work', 'conversation-event-subscriptions.sqlite'),
    { readOnly: true }
  )
  try {
    // Match the connection event store's five-second lock budget.
    database.exec('PRAGMA busy_timeout = 5000')
    return database
      .prepare(
        `SELECT status, json_extract(value, '$.operation_id') AS operationId,
                json_extract(value, '$.reused_operation_id') AS reusedOperationId,
                json_extract(value, '$.observation_id') AS observationId,
                json_extract(value, '$.error_code') AS errorCode,
                json_extract(value, '$.session.engine') AS sessionEngine,
                json_extract(value, '$.session.id') AS sessionId
         FROM records
         WHERE section='operations' AND task=? AND json_extract(value, '$.subscription_key')=?`
      )
      .get(taskId, subscriptionKey)
  } finally {
    database.close()
  }
}
