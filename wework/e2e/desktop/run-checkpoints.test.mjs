import assert from 'node:assert/strict'
import test from 'node:test'

import { readFailureSummary } from './checkpoint-result.mjs'
import { runTaskFlow } from './run-checkpoints.mjs'

test(
  'watchdog expiry starts forced cleanup while a descendant holds the output pipe',
  { skip: process.platform === 'win32' },
  async () => {
    const leaderScript = [
      "const { spawn } = require('node:child_process')",
      "const child = spawn('sh', ['-c', 'trap \"\" TERM; sleep 60'], { stdio: ['ignore', 'inherit', 'inherit'] })",
      'child.unref()',
    ].join('\n')
    const result = await runTaskFlow([], { ELECTRON_RUN_AS_NODE: '1' }, 'watchdog-cleanup', {
      commandArgs: ['-e', leaderScript],
      watchdogBudgets: { totalTimeoutMs: 250, outputSilenceTimeoutMs: 250 },
    })

    assert.equal(result.code, 1)
    assert.match(result.watchdogError, /output-silence/)
  }
)

test('failed process group cleanup fails a successful checkpoint', async () => {
  const result = await runTaskFlow([], { ELECTRON_RUN_AS_NODE: '1' }, 'cleanup-failure', {
    commandArgs: ['-e', ''],
    stopGroup: () => Promise.reject(new Error('simulated cleanup failure')),
  })

  assert.equal(result.code, 1)
  assert.equal(result.cleanupError, 'process group cleanup failed: simulated cleanup failure')
  assert.equal(await readFailureSummary(result), result.cleanupError)
})
