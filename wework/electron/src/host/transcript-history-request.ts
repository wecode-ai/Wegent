import type { AccountHistoryRequest } from './wework-sync-request.js'

export const MAX_ENCRYPTED_SEGMENT_BYTES = 256 * 1024 * 1024 + 33

export type HistoryRequest = (input: AccountHistoryRequest) => Promise<unknown>

export function record(input: unknown): Record<string, unknown> {
  if (!input || Array.isArray(input) || typeof input !== 'object') {
    throw new Error('Invalid synchronized history data')
  }
  return input as Record<string, unknown>
}

export function positiveInteger(input: unknown): number {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 1) {
    throw new Error('Invalid synchronized history number')
  }
  return input
}

export function text(input: unknown, max: number): string {
  if (typeof input !== 'string' || !input || input.length > max) {
    throw new Error('Invalid synchronized history identifier')
  }
  return input
}

export function address(input: unknown): string {
  const id = text(input, 100)
  if (id === '.' || id === '..' || /(?:[/\\]|\p{Cc})/u.test(id)) {
    throw new Error('Invalid synchronized history identifier')
  }
  return id
}

export async function response(
  request: HistoryRequest,
  input: AccountHistoryRequest,
  allowMissing = false
) {
  const result = record(await request(input))
  if (allowMissing && result.status === 404) return null
  if (result.status !== 200) throw new Error('Could not load synchronized history')
  return result.body
}

export async function readEncryptionKey(
  request: HistoryRequest,
  transcriptId: string,
  allowMissing?: boolean
) {
  const result = await response(
    request,
    { path: `/wework-transcripts/${encodeURIComponent(transcriptId)}/encryption-key` },
    allowMissing
  )
  if (result === null) return null
  const encryption = record(result)
  if (encryption.algorithm !== 'aes-256-gcm') {
    throw new Error('Cloud history uses an unsupported encryption algorithm')
  }
  return text(encryption.key, 44)
}
