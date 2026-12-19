import assert from 'node:assert/strict'
import { DatabaseSync, StatementSync } from 'node:sqlite'

// Scope instrumentation to the synchronous operation, after opening and seeding
// the fixture. Classify SQL (including DML with RETURNING) independently of
// the JS method used to execute it. Unknown statement types fail the test.
export function checkSqliteBudget(t, name, budget, operation) {
  const counts = { reads: 0, writes: 0 }
  function record(sql) {
    const verb = sql.trimStart().split(/\s+/, 1)[0].toUpperCase()
    if (verb === 'SELECT') counts.reads++
    else if (['INSERT', 'UPDATE', 'DELETE', 'REPLACE'].includes(verb)) counts.writes++
    else
      assert.ok(['BEGIN', 'COMMIT', 'ROLLBACK'].includes(verb), `Unclassified SQLite verb ${verb}`)
  }
  const hooks = []
  try {
    for (const method of ['get', 'all', 'run', 'iterate']) {
      const execute = StatementSync.prototype[method]
      hooks.push(
        t.mock.method(StatementSync.prototype, method, function (...args) {
          record(this.sourceSQL)
          return execute.apply(this, args)
        })
      )
    }
    const exec = DatabaseSync.prototype.exec
    hooks.push(
      t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
        for (const statement of sql.split(';').filter(part => part.trim())) record(statement)
        return exec.call(this, sql)
      })
    )
    const result = operation()
    t.diagnostic(`${name}: ${counts.reads} SQLite reads, ${counts.writes} writes`)
    for (const kind of ['reads', 'writes']) {
      assert.ok(
        counts[kind] <= budget[kind],
        `${name}: ${counts[kind]}/${budget[kind]} SQLite ${kind}`
      )
    }
    return result
  } finally {
    for (const hook of hooks) hook.mock.restore()
  }
}
