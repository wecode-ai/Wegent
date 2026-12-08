// SPDX-License-Identifier: Apache-2.0

export const RESOURCE_METRICS = ['mysqlStatements', 'mysqlRowsExamined', 'redisCommands']

export function parseRedisUsage(info, samples) {
  const identity = /^run_id:(\w+)\r?$/m.exec(info)?.[1]
  const commands = Object.fromEntries(
    [...info.matchAll(/^cmdstat_(\S+?):calls=(\d+),/gm)].map(([, command, calls]) => [
      command,
      Number(calls),
    ])
  )
  if (!identity || !/^# Commandstats\r?$/m.test(info)) {
    throw new Error('Redis INFO did not return server identity and command statistics')
  }
  return { identity, commands, samples }
}

function increment(before, after, label) {
  if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || after < before) {
    throw new Error(
      `Invalid or reset resource counter: ${label} (before=${before}, after=${after})`
    )
  }
  return after - before
}

function totalsByDigest(rows) {
  const totals = new Map()
  for (const { digest, statementPattern, statements, rowsExamined, firstTableFullScans } of rows) {
    const total = totals.get(digest) ?? {
      digest,
      statementPattern,
      statements: 0,
      rowsExamined: 0,
      firstTableFullScans: 0,
    }
    total.statements += increment(0, statements, `COUNT_STAR ${digest}`)
    total.rowsExamined += increment(0, rowsExamined, `SUM_ROWS_EXAMINED ${digest}`)
    total.firstTableFullScans += increment(0, firstTableFullScans, `SUM_SELECT_SCAN ${digest}`)
    totals.set(digest, total)
  }
  return totals
}

function binaryPreparedUsage(before, after) {
  if (!before || !after) return
  const counters = ['statements', 'rowsExamined', 'firstTableFullScans']
  // The supplemental measurement can be unavailable even when digests are valid.
  if (
    counters.some(
      key =>
        !Number.isSafeInteger(before[key]) ||
        !Number.isSafeInteger(after[key]) ||
        before[key] < 0 ||
        after[key] < before[key]
    )
  ) {
    return
  }
  return Object.fromEntries(counters.map(key => [key, after[key] - before[key]]))
}

export function measureResourceUsage(before, after) {
  if (
    before.redis.identity !== after.redis.identity ||
    before.mysql.processId !== after.mysql.processId
  ) {
    throw new Error('Database service restarted during the resource measurement')
  }
  if (before.mysql.lost !== 0 || after.mysql.lost !== 0) {
    throw new Error('MySQL Performance Schema lost statement digests')
  }
  const previous = totalsByDigest(before.mysql.digests)
  const digests = []
  for (const row of totalsByDigest(after.mysql.digests).values()) {
    const old = previous.get(row.digest)
    const statements = increment(old?.statements ?? 0, row.statements, `COUNT_STAR ${row.digest}`)
    const rowsExamined = increment(
      old?.rowsExamined ?? 0,
      row.rowsExamined,
      `SUM_ROWS_EXAMINED ${row.digest}`
    )
    if (statements || rowsExamined) {
      digests.push({
        digest: row.digest,
        statementPattern: row.statementPattern,
        statements,
        rowsExamined,
        firstTableFullScans: increment(
          old?.firstTableFullScans ?? 0,
          row.firstTableFullScans,
          `SUM_SELECT_SCAN ${row.digest}`
        ),
      })
    }
    previous.delete(row.digest)
  }
  if (previous.size > 0) throw new Error('MySQL statement digest counters disappeared')

  const samples = increment(before.redis.samples, after.redis.samples, 'Redis sampler')
  const commands = {}
  for (const command of new Set([
    ...Object.keys(before.redis.commands),
    ...Object.keys(after.redis.commands),
  ])) {
    const count = increment(
      (before.redis.commands[command] ?? 0) + (command === 'info' ? samples : 0),
      after.redis.commands[command] ?? 0,
      command
    )
    if (count) commands[command] = count
  }
  return {
    mysqlStatements: digests.reduce((total, row) => total + row.statements, 0),
    mysqlRowsExamined: digests.reduce((total, row) => total + row.rowsExamined, 0),
    redisCommands: Object.values(commands).reduce((total, count) => total + count, 0),
    mysqlBinaryPrepared: binaryPreparedUsage(
      before.mysql.binaryPrepared,
      after.mysql.binaryPrepared
    ),
    digests,
    commands,
  }
}

const LOCAL_BUDGET = Object.freeze(
  Object.fromEntries(
    RESOURCE_METRICS.map(metric => [metric, Object.freeze({ expected: 0, max: 0 })])
  )
)

export function validateResourceBudget(budget, id) {
  if (budget === 'local') return
  if (
    !budget ||
    typeof budget.reason !== 'string' ||
    !budget.reason.trim() ||
    !['observe', 'enforce'].includes(budget.mode) ||
    Object.keys(budget).length !== RESOURCE_METRICS.length + 2 ||
    RESOURCE_METRICS.some(metric => {
      const limit = budget[metric]
      return (
        !limit ||
        Object.keys(limit).length !== 2 ||
        !Number.isSafeInteger(limit.expected) ||
        !Number.isSafeInteger(limit.max) ||
        limit.expected < 0 ||
        limit.max < limit.expected
      )
    })
  ) {
    throw new Error(`Invalid or missing resourceBudget for desktop checkpoint: ${id}`)
  }
}

export function summarizeResourceBudget(budget, actual, usesCloud) {
  if (usesCloud && budget === 'local') {
    throw new Error('A checkpoint with a local resource budget started cloud services')
  }
  const limits = usesCloud ? budget : LOCAL_BUDGET
  const metrics = Object.fromEntries(
    RESOURCE_METRICS.map(metric => {
      const { expected, max } = limits[metric]
      return [
        metric,
        { expected, max, actual: actual[metric], difference: actual[metric] - expected },
      ]
    })
  )
  const exceeded = RESOURCE_METRICS.filter(metric => metrics[metric].actual > metrics[metric].max)
  return { metrics, exceeded, enforced: !usesCloud || budget.mode === 'enforce' }
}
