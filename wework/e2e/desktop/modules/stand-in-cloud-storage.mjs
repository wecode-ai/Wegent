import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

export function readProfile(home, userId) {
  const database = new DatabaseSync(join(home, 'data/tasks.sqlite'), { readOnly: true })
  try {
    const row = database
      .prepare(
        "SELECT metadata FROM loop_items WHERE resource_type='personal_stand_in' AND json_extract(metadata,'$.userId')=?"
      )
      .get(userId)
    return row ? JSON.parse(row.metadata) : null
  } finally {
    database.close()
  }
}

export function readConversationIssueState(home, taskId) {
  const database = new DatabaseSync(join(home, 'data/tasks.sqlite'), { readOnly: true })
  try {
    return {
      issues: database
        .prepare(
          "SELECT id FROM loop_items WHERE resource_type='task' AND cloud_project_id='default-work-items' ORDER BY id"
        )
        .all(),
      bindings: database
        .prepare(
          "SELECT id,loop_item_id FROM loop_items WHERE resource_type='execution' AND task_id=? AND loop_item_id IS NOT NULL ORDER BY id"
        )
        .all(taskId),
    }
  } finally {
    database.close()
  }
}
