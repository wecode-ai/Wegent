import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function readFailureSummary(result) {
  if (result.cleanupError) return result.cleanupError
  if (result.watchdogError) return result.watchdogError
  if (result.resultDir) {
    try {
      const failure = await readFile(join(result.resultDir, 'failure.txt'), 'utf8')
      const firstLine = failure.split(/\r?\n/, 1)[0]?.trim()
      if (firstLine) return firstLine
    } catch {
      // Fall back to captured stderr when failure evidence was not written.
    }
  }
  const lines = result.stderrTail
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  return (
    lines.findLast(line => /^\[desktop-e2e-keyring\] failure\b/.test(line)) ??
    lines.at(-1) ??
    'No failure details were emitted'
  )
}

// Process status alone cannot prove a scenario passed when assertion evidence
// was persisted. Recorded failures must never pass CI.
export async function rejectRecordedCheckpointFailure(result) {
  if (result.code !== 0 || !result.resultDir) return result
  try {
    await readFile(join(result.resultDir, 'failure.txt'), 'utf8')
    return { ...result, code: 1 }
  } catch (error) {
    if (error.code === 'ENOENT') return result
    throw error
  }
}
