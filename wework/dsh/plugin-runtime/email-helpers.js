const EMAIL_PATTERN = /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/
const HEADER_ID_PATTERN = /^<[^<>\s]{1,996}>$/
const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_PAGE_SIZE = 20

export function isValidEmail(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 1024 &&
    !/\p{Cc}/u.test(value) &&
    EMAIL_PATTERN.test(value)
  )
}

function parseDisplayName(raw) {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/\p{Cc}/u.test(trimmed)) return null
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    let result = ''
    let escaped = false
    for (let i = 1; i < trimmed.length - 1; i++) {
      const ch = trimmed[i]
      if (escaped) {
        result += ch
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        return null
      } else {
        result += ch
      }
    }
    if (escaped) return null
    return result.trim()
  }
  if (/[,;<>"]/.test(trimmed)) return null
  return trimmed
}

export function parseSingleAddress(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const address = typeof raw.address === 'string' ? raw.address.trim() : ''
    if (!isValidEmail(address)) return null
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (/\p{Cc}/u.test(name)) return null
    return { address, name }
  }
  if (typeof raw !== 'string' || /\p{Cc}/u.test(raw)) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const angleMatch = /^(.*)<([^<>]+)>$/.exec(trimmed)
  if (angleMatch) {
    const address = angleMatch[2].trim()
    if (!isValidEmail(address)) return null
    const name = parseDisplayName(angleMatch[1])
    if (name === null) return null
    return { address, name }
  }
  if (!isValidEmail(trimmed)) return null
  return { address: trimmed, name: '' }
}

export function parseHeaderIds(raw) {
  const inputs = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  const ids = []
  const seen = new Set()
  for (const item of inputs) {
    if (typeof item !== 'string') continue
    for (const token of item.trim().split(/\s+/)) {
      if (HEADER_ID_PATTERN.test(token) && !seen.has(token)) {
        seen.add(token)
        ids.push(token)
      }
    }
  }
  return ids
}

export function normalizeMessageTime(raw) {
  if (raw instanceof Date) {
    const time = raw.getTime()
    return Number.isFinite(time) ? new Date(time).toISOString() : null
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null
    const ms = raw >= 1e9 && raw < 1e11 ? raw * 1000 : raw
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) ? date.toISOString() : null
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    let ms
    if (/^\d{10}$/.test(trimmed)) ms = Number(trimmed) * 1000
    else if (/^\d{13}$/.test(trimmed)) ms = Number(trimmed)
    else ms = Date.parse(trimmed)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  return null
}

export function readEmailWindow(
  { since, trainingUntil, limit = DEFAULT_PAGE_SIZE } = {},
  {
    now = Date.now(),
    maxRangeDays = 7,
    defaultRangeDays = 1,
    maxLimit = DEFAULT_PAGE_SIZE,
    createError = () =>
      Object.assign(new Error('email_read_range_invalid'), { code: 'email_read_range_invalid' }),
  } = {}
) {
  const start = since === undefined ? now - defaultRangeDays * DAY_MS : Date.parse(since)
  const end = trainingUntil === undefined ? now : Date.parse(trainingUntil)
  if (
    (since !== undefined && typeof since !== 'string') ||
    (trainingUntil !== undefined && typeof trainingUntil !== 'string') ||
    !Number.isFinite(start) ||
    (trainingUntil === undefined && start < now - maxRangeDays * DAY_MS) ||
    !Number.isFinite(end) ||
    end > now ||
    start > end ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > maxLimit
  )
    throw createError()
  const earliest = Math.min(end, Math.max(start, now - maxRangeDays * DAY_MS))
  return {
    requestedStart: start,
    since: new Date(earliest),
    until: new Date(end),
    limit,
    review: trainingUntil !== undefined,
  }
}

export function formatEmailReviewRow(mail, row, ownEmail, limit = DEFAULT_PAGE_SIZE) {
  const nativeId = parseHeaderIds(mail?.messageId)[0] ?? null
  const id = nativeId ?? row.id
  const parent = parseHeaderIds(mail?.inReplyTo)[0] ?? null
  const references = parseHeaderIds(mail?.references)
  const topic = references[0] ?? parent ?? id
  // An email envelope is not proof that a message was sent by the mailbox owner.
  const fromAddress = typeof row.from === 'string' ? row.from : ''
  const candidate =
    Boolean(nativeId) &&
    typeof ownEmail === 'string' &&
    ownEmail.length > 0 &&
    fromAddress.toLowerCase() === ownEmail.toLowerCase()
  const safeLimit = Number.isSafeInteger(limit) && limit >= 1 ? limit : DEFAULT_PAGE_SIZE
  const budget = Math.min(20000, Math.floor(24000 / safeLimit))
  const text = typeof row.text === 'string' ? row.text : ''
  return {
    id,
    at: row.at,
    text: text.slice(0, budget),
    truncated: Boolean(row.truncated) || text.length > budget,
    author: candidate ? 'accountCandidate' : 'unknown',
    conversationId: topic,
    topicId: topic,
    quotedMessageId: parent,
  }
}
