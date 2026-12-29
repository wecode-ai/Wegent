export interface SpreadsheetRecalcReport {
  /** `skipped`: the workbook was not inspected (too large or unreadable). */
  status: 'checked' | 'skipped'
  recalculatedFormulas: number
  unverifiedFormulas: number
  recalculatedChartSeries: number
  unverifiedChartSeries: number
}

/** Milliseconds spent in each stage of one recalculation. */
export interface SpreadsheetRecalcTimings {
  parseMs: number
  evaluateMs: number
  packMs: number
}

export interface SpreadsheetRecalcResult {
  /** The source file itself when nothing had to be rewritten. */
  file: File
  report: SpreadsheetRecalcReport
  timings: SpreadsheetRecalcTimings
}

export function skippedRecalcReport(): SpreadsheetRecalcReport {
  return {
    status: 'skipped',
    recalculatedFormulas: 0,
    unverifiedFormulas: 0,
    recalculatedChartSeries: 0,
    unverifiedChartSeries: 0,
  }
}
