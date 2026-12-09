import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Reject only the team write in the isolated executor database. The renderer,
// IPC handler and storage transaction still execute their production paths.
export async function verifyTeamWriteRecovery({
  control,
  executorHome,
  userId,
  click,
  read,
  testId,
  uiTimeoutMs,
  action,
}) {
  const db = new DatabaseSync(join(executorHome, 'data/tasks.sqlite'))
  const before = (await read()).teams
  try {
    db.exec(`CREATE TRIGGER reject_test_team_write BEFORE UPDATE OF metadata ON loop_items
      WHEN OLD.resource_type = 'personal_stand_in'
        AND json_extract(OLD.metadata,'$.userId') = ${Number(userId)}
        AND json_extract(NEW.metadata,'$.teams') IS NOT json_extract(OLD.metadata,'$.teams')
      BEGIN SELECT RAISE(ABORT, 'Team write unavailable'); END`)
    await click(action)
    await control.command('waitFor', testId('stand-in-teams-dialog') + ' [role="alert"]', {
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    assert.deepEqual((await read()).teams, before)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS reject_test_team_write')
    db.close()
  }
}
