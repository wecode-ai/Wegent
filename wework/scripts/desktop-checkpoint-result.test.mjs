import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  readFailureSummary,
  rejectRecordedCheckpointFailure,
} from '../e2e/desktop/checkpoint-result.mjs'
import {
  UPGRADE_CHECKPOINTS,
  rejectFailedReleaseCheckpoint,
} from '../e2e/desktop/upgrade-suite.mjs'

test('a zero process exit cannot hide a persisted scenario assertion failure', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wework-checkpoint-result-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const result = { code: 0, resultDir: directory, stderrTail: '', durationMs: 1 }
  assert.equal((await rejectRecordedCheckpointFailure(result)).code, 0)
  await writeFile(join(directory, 'failure.txt'), 'Issue receipt was not rendered')
  assert.equal((await rejectRecordedCheckpointFailure(result)).code, 1)
  assert.equal(
    await readFailureSummary({
      ...result,
      stderrTail: '[desktop-e2e-keyring] failure stage=store exit_status=124 daemon_alive=true',
    }),
    'Issue receipt was not rendered'
  )
})

test('a keyring readiness failure takes precedence over trailing nonfatal XKB warnings', async () => {
  const failure =
    '[desktop-e2e-keyring] failure stage=store exit_status=124 daemon_alive=true lookup_match=not_checked'
  assert.equal(
    await readFailureSummary({
      code: 1,
      resultDir: null,
      stderrTail: [
        failure,
        'The XKEYBOARD keymap compiler (xkbcomp) reports:',
        '> Warning: Could not resolve keysym XF86CameraAccessEnable',
        'Errors from xkbcomp are not fatal to the X server',
      ].join('\n'),
    }),
    failure
  )
})

test('a nonzero process status is preserved even without assertion evidence', async () => {
  const result = { code: 2, resultDir: '/missing-checkpoint', stderrTail: 'build failed' }
  assert.equal(await rejectRecordedCheckpointFailure(result), result)
})

test('a failed release pair stops before spending preparation time on further checkpoints', () => {
  for (const checkpoint of UPGRADE_CHECKPOINTS) {
    assert.throws(() => rejectFailedReleaseCheckpoint(checkpoint, { code: 1 }), /failed/)
    assert.doesNotThrow(() => rejectFailedReleaseCheckpoint(checkpoint, { code: 0 }))
  }
  assert.doesNotThrow(() => rejectFailedReleaseCheckpoint('core-task-flow', { code: 1 }))
})
