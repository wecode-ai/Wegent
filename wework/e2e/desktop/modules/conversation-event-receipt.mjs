import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

export function readConversationEventReceipt(executorHome, taskId, subscriptionKey) {
  const database = new DatabaseSync(
    join(executorHome, 'runtime-work', 'conversation-event-subscriptions.sqlite'),
    { readOnly: true }
  )
  try {
    database.exec('PRAGMA busy_timeout=250')
    return database
      .prepare(
        `SELECT status, json_extract(value, '$.operation_id') AS operationId
         FROM records
         WHERE section='operations' AND task=? AND json_extract(value, '$.subscription_key')=?`
      )
      .get(taskId, subscriptionKey)
  } finally {
    database.close()
  }
}
