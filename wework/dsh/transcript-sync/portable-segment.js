import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { TextDecoder } from 'node:util'

export const PORTABLE_TURN_FORMAT = 'history-turn.v1.json.aes256gcm'

const VERSION = 1
const KIND = 'history-turn'
const HEADER = Buffer.from([0x57, 0x54, 0x52, 0x4e, VERSION]) // WTRN
const NONCE_BYTES = 12
const TAG_BYTES = 16
const PAYLOAD_OFFSET = HEADER.length + NONCE_BYTES
const ENVELOPE_BYTES = PAYLOAD_OFFSET + TAG_BYTES
const MAX_PLAINTEXT_BYTES = 256 * 1024 * 1024
const MAX_ENCRYPTED_BYTES = MAX_PLAINTEXT_BYTES + ENVELOPE_BYTES
const MAX_PREVIEW_CODEPOINTS = 100
const MAX_PREVIEW_BASE64_LENGTH = 768
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled'])
const UTF8 = new TextDecoder('utf-8', { fatal: true })

function boundMetadata({ transcriptId, sequence, turnId }) {
  if (
    typeof transcriptId !== 'string' ||
    !transcriptId ||
    transcriptId.length > 100 ||
    typeof turnId !== 'string' ||
    !turnId ||
    turnId.length > 100 ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1
  ) {
    throw new Error('Invalid portable transcript segment identity')
  }
  return { transcriptId, sequence, turnId, format: PORTABLE_TURN_FORMAT }
}

function decodeKey(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key)) {
    throw new Error('Invalid portable transcript encryption key')
  }
  const bytes = Buffer.from(key, 'base64')
  if (bytes.toString('base64') !== key) {
    throw new Error('Invalid portable transcript encryption key')
  }
  return bytes
}

function aad({ transcriptId, sequence, format }) {
  return Buffer.from(`wework-transcript-segment:v1:${transcriptId}:${sequence}:${format}`, 'utf8')
}

function previewAad(transcriptId) {
  return Buffer.from(`wework-transcript-preview:v1:${transcriptId}`, 'utf8')
}

function previewText(userText) {
  const start = userText.search(/[^\s\u0085]/u)
  if (start < 0) return ''
  const preview = []
  for (const character of userText.slice(start)) {
    if (/[\r\n\u0085\u2028\u2029]/u.test(character)) break
    if (/\s/u.test(character)) {
      if (preview.at(-1) !== ' ') preview.push(' ')
    } else {
      preview.push(character)
    }
    if (preview.length === MAX_PREVIEW_CODEPOINTS) break
  }
  return preview.join('').trimEnd()
}

function seal(plaintext, key, context) {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(context)
  const ciphertext = cipher.update(plaintext)
  const final = cipher.final()
  return Buffer.concat([HEADER, nonce, ciphertext, final, cipher.getAuthTag()])
}

function unseal(envelope, key, context) {
  const nonce = envelope.subarray(HEADER.length, PAYLOAD_OFFSET)
  const tagOffset = envelope.length - TAG_BYTES
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(context)
  decipher.setAuthTag(envelope.subarray(tagOffset))
  const decrypted = decipher.update(envelope.subarray(PAYLOAD_OFFSET, tagOffset))
  decipher.final()
  return decrypted
}

export function readPortablePreview({ transcriptId, encryptedPreview, encryptionKey }) {
  if (
    typeof transcriptId !== 'string' ||
    !transcriptId ||
    transcriptId.length > 100 ||
    typeof encryptedPreview !== 'string' ||
    encryptedPreview.length > MAX_PREVIEW_BASE64_LENGTH
  ) {
    throw new Error('Invalid portable transcript preview')
  }
  const envelope = Buffer.from(encryptedPreview, 'base64')
  if (
    envelope.length <= ENVELOPE_BYTES ||
    envelope.length > MAX_PREVIEW_CODEPOINTS * 4 + ENVELOPE_BYTES ||
    envelope.toString('base64') !== encryptedPreview ||
    !envelope.subarray(0, HEADER.length).equals(HEADER)
  ) {
    throw new Error('Invalid portable transcript preview framing')
  }
  const preview = UTF8.decode(unseal(envelope, decodeKey(encryptionKey), previewAad(transcriptId)))
  if ([...preview].length > MAX_PREVIEW_CODEPOINTS || previewText(preview) !== preview) {
    throw new Error('Invalid portable transcript preview text')
  }
  return preview
}

function turnContent(turn) {
  const { userText, assistantText, status } = turn ?? {}
  if (
    typeof userText !== 'string' ||
    typeof assistantText !== 'string' ||
    !TERMINAL_STATUSES.has(status)
  ) {
    throw new Error('Invalid portable transcript turn')
  }
  return { userText, assistantText, status }
}

// Persist this descriptor and its ciphertext together before the first upload.
// Transport retries must read that record to reuse the same nonce and digest.
export function preparePortableSegment({
  transcriptId,
  sequence,
  turnId,
  turn,
  encryptionKey,
  includePreview = true,
}) {
  const metadata = boundMetadata({ transcriptId, sequence, turnId })
  const content = turnContent(turn)
  if (
    Buffer.byteLength(content.userText) + Buffer.byteLength(content.assistantText) >
    MAX_PLAINTEXT_BYTES
  ) {
    throw new Error('Portable transcript segment is too large')
  }
  const plaintext = Buffer.from(
    JSON.stringify({ kind: KIND, version: VERSION, turnId, ...content })
  )
  if (plaintext.length > MAX_PLAINTEXT_BYTES) {
    throw new Error('Portable transcript segment is too large')
  }
  const key = decodeKey(encryptionKey)
  const bytes = seal(plaintext, key, aad(metadata))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const preview = includePreview && sequence === 1 ? previewText(content.userText) : ''
  const encryptedPreview = preview
    ? seal(Buffer.from(preview), key, previewAad(transcriptId)).toString('base64')
    : undefined
  return {
    ...metadata,
    sha256,
    sizeBytes: bytes.length,
    bytes,
    ...(encryptedPreview ? { encryptedPreview } : {}),
  }
}

export function readPortableSegment(segment) {
  const metadata = boundMetadata(segment)
  const { format, sha256, sizeBytes, bytes, encryptionKey } = segment
  if (
    format !== PORTABLE_TURN_FORMAT ||
    !(bytes instanceof Uint8Array) ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= ENVELOPE_BYTES ||
    sizeBytes > MAX_ENCRYPTED_BYTES ||
    bytes.byteLength !== sizeBytes
  ) {
    throw new Error('Invalid portable transcript segment framing')
  }
  const envelope = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (!envelope.subarray(0, HEADER.length).equals(HEADER)) {
    throw new Error('Invalid portable transcript segment framing')
  }
  if (createHash('sha256').update(envelope).digest('hex') !== sha256) {
    throw new Error('Portable transcript segment digest mismatch')
  }
  const decrypted = unseal(envelope, decodeKey(encryptionKey), aad(metadata))
  let turn
  try {
    turn = JSON.parse(UTF8.decode(decrypted))
  } catch {
    throw new Error('Invalid portable transcript encoding')
  }
  if (turn?.kind !== KIND || turn.version !== VERSION || turn.turnId !== metadata.turnId) {
    throw new Error('Invalid portable transcript turn identity')
  }
  return turnContent(turn)
}
