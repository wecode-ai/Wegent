export const PORTABLE_TURN_FORMAT: string

export function readPortablePreview(input: {
  transcriptId: string
  encryptedPreview: string
  encryptionKey: string
}): string

export function readPortableSegment(input: {
  transcriptId: string
  sequence: number
  turnId: string
  format: string
  sha256: string
  sizeBytes: number
  bytes: Uint8Array
  encryptionKey: string
}): {
  userText: string
  assistantText: string
  status: 'completed' | 'failed' | 'cancelled'
}
