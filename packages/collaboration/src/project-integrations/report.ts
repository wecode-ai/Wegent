import { IntegrationError, type RunMode, type RunReport } from './contract'

export function newReport(mode: RunMode): RunReport {
  return {
    mode,
    at: Date.now(),
    outcome: 'started',
    steps: [],
    issues: 0,
    records: 0,
    sent: 0,
    waiting: 0,
    pending: 0,
    declined: 0,
  }
}

export function failure(error: unknown) {
  if (error instanceof IntegrationError) return error
  if (error instanceof Error && error.name === 'TimeoutError') return new IntegrationError('limit')
  return new IntegrationError('offline')
}

export function recordFailure(report: RunReport, error: unknown) {
  const reason = failure(error)
  if (reason.code === 'unconfirmed') report.eventId = reason.source
  const stopped = error instanceof Error && error.name === 'AbortError'
  report.outcome = stopped ? 'stopped' : 'failed'
  if (!stopped) report.error = reason.code
}
