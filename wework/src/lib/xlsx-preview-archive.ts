import type JSZip from 'jszip'

/** Documented by JSZip but missing from its type declarations. */
interface StringStream {
  on(event: 'data', listener: (chunk: string) => void): StringStream
  on(event: 'error', listener: (error: Error) => void): StringStream
  on(event: 'end', listener: () => void): StringStream
  pause(): StringStream
  resume(): StringStream
}

type StreamingPart = JSZip.JSZipObject & { internalStream(type: 'string'): StringStream }

/** Characters still allowed for the parts of one workbook. */
export interface TextBudget {
  remaining: number
}

/**
 * Reads a package part as text and gives up while decompressing once the budget
 * is spent, so a small archive cannot expand into gigabytes first.
 */
export function readPartText(part: JSZip.JSZipObject, budget: TextBudget): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = []
    const stream = (part as StreamingPart).internalStream('string')
    stream
      .on('data', chunk => {
        budget.remaining -= chunk.length
        if (budget.remaining >= 0) {
          chunks.push(chunk)
          return
        }
        chunks.length = 0
        stream.pause()
        reject(new Error('Workbook text exceeds the preview limit'))
      })
      .on('error', reject)
      .on('end', () => resolve(chunks.join('')))
      .resume()
  })
}
