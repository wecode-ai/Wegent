import { describe, expect, it, vi } from 'vitest'
import { recalculateXlsxInWorker } from './xlsx-preview-client'
import { skippedRecalcReport, type SpreadsheetRecalcResult } from './xlsx-preview-report'

class FakeWorker {
  onmessage: ((event: MessageEvent<SpreadsheetRecalcResult>) => void) | null = null
  onerror: (() => void) | null = null
  onmessageerror: (() => void) | null = null
  postMessage = vi.fn()
  terminate = vi.fn()
}

function start(signal = new AbortController().signal) {
  const worker = new FakeWorker()
  const createWorker = vi.fn(() => worker as unknown as Worker)
  const file = new File(['workbook'], 'a.xlsx')
  return { worker, createWorker, file, result: recalculateXlsxInWorker(file, signal, createWorker) }
}

describe('recalculateXlsxInWorker', () => {
  it('returns the worker result and releases the worker', async () => {
    const { worker, file, result } = start()
    const answer: SpreadsheetRecalcResult = {
      file: new File(['fresh'], 'a.xlsx'),
      report: { ...skippedRecalcReport(), status: 'checked', recalculatedFormulas: 2 },
      timings: { parseMs: 1, evaluateMs: 2, packMs: 3 },
    }

    expect(worker.postMessage).toHaveBeenCalledWith(file)
    worker.onmessage?.({ data: answer } as MessageEvent<SpreadsheetRecalcResult>)

    await expect(result).resolves.toBe(answer)
    expect(worker.terminate).toHaveBeenCalledOnce()
  })

  it('terminates the worker as soon as the preview is closed or refreshed', async () => {
    const controller = new AbortController()
    const { worker, result } = start(controller.signal)

    controller.abort()

    expect(worker.terminate).toHaveBeenCalledOnce()
    await expect(result).rejects.toBe(controller.signal.reason)
  })

  it('starts no worker for a request that was already cancelled', async () => {
    const { createWorker, result } = start(AbortSignal.abort())

    await expect(result).rejects.toThrow()
    expect(createWorker).not.toHaveBeenCalled()
  })

  it('shows the original file as not checked when the worker crashes', async () => {
    const { worker, file, result } = start()

    worker.onerror?.()

    const { file: shown, report } = await result
    expect(shown).toBe(file)
    expect(report.status).toBe('skipped')
    expect(worker.terminate).toHaveBeenCalledOnce()
  })
})
