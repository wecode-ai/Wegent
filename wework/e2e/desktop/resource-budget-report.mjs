// SPDX-License-Identifier: Apache-2.0

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CHECKPOINT_RESOURCE_BUDGETS } from './checkpoints.mjs'
import { measureResourceUsage, summarizeResourceBudget } from './resource-usage.mjs'

export async function startResourceBudget(checkpoint, cloudEnvironment, resultDir) {
  const budget = CHECKPOINT_RESOURCE_BUDGETS.get(checkpoint)
  if (!budget) throw new Error(`Missing resource budget for ${checkpoint}`)
  const path = join(resultDir, `resource-budget-${checkpoint}.json`)
  const record = async report =>
    writeFile(path, `${JSON.stringify({ checkpoint, ...report }, null, 2)}\n`, 'utf8')
  const snapshots = {}
  const capture = async action => {
    try {
      return await action()
    } catch (error) {
      await record({ status: 'invalid', budget, error: String(error), snapshots })
      throw error
    }
  }

  const samplingStartedAt = performance.now()
  snapshots.before = await capture(async () => {
    if (cloudEnvironment && budget === 'local') {
      throw new Error(`${checkpoint} started cloud services with a local resource budget`)
    }
    return cloudEnvironment?.snapshotResourceUsage()
  })
  const startedAt = performance.now()
  return async ({ failed = false } = {}) => {
    const finishedAt = performance.now()
    const result = await capture(async () => {
      snapshots.after = await cloudEnvironment?.snapshotResourceUsage()
      const actual = cloudEnvironment
        ? measureResourceUsage(snapshots.before, snapshots.after)
        : { mysqlStatements: 0, mysqlRowsExamined: 0, redisCommands: 0 }
      const summary = summarizeResourceBudget(budget, actual, Boolean(cloudEnvironment))
      await record({
        status: failed ? 'partial' : 'measured',
        durationMs: Math.round(finishedAt - startedAt),
        samplingDurationMs: Math.round(
          startedAt - samplingStartedAt + performance.now() - finishedAt
        ),
        budget,
        ...summary,
        mysqlServerVersion: snapshots.after?.mysql.serverVersion,
        mysqlPreparedStatementDigests: actual.mysqlPreparedStatementDigests,
        digests: actual.digests,
        commands: actual.commands,
      })
      return summary
    })
    if (result.exceeded.length && !failed) {
      const message = `Desktop E2E resource budget exceeded for ${checkpoint}: ${result.exceeded.join(', ')}. See ${path}`
      if (result.enforced) throw new Error(message)
      console.warn(message)
    }
  }
}
