import { createHash, randomUUID } from 'node:crypto'
import { imapSession, smtpTransport, mailError } from './email-client.js'

export const DEFAULT_ACCOUNT_PAGE_LIMIT = 50
export const MAX_ACCOUNT_PAGE_LIMIT = 100
export const MAX_STORED_EMAIL_LENGTH = 1024
const MAX_RAW_SEARCH_QUERY_LENGTH = 2048
const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/
const LEAPFROG_YIELD_SEEKS = 64
const LEAPFROG_YIELD_BUDGET_MS = 2

export function publicAccount({ password: _password, ...metadata }) {
  return metadata
}

export function normalizeEmailSearchKey(value) {
  if (typeof value !== 'string') return ''
  return value
    .trim()
    .normalize('NFC')
    .toLowerCase()
    .replace(/i\u0307/g, 'i')
    .replace(/\u03c2/g, '\u03c3')
    .normalize('NFC')
}

export function accountIdentityKey(account) {
  return JSON.stringify([
    account.email,
    account.username,
    account.imap.host,
    account.imap.port,
    account.imap.secure,
  ])
}

export function extractAccountSearchGrams(emailSearch) {
  const cps = Array.from(emailSearch)
  const grams = new Set()
  for (let i = 0; i < cps.length; i++) {
    const c1 = cps[i]
    grams.add(c1)
    if (i + 1 < cps.length) {
      const c2 = c1 + cps[i + 1]
      grams.add(c2)
      if (i + 2 < cps.length) {
        grams.add(c2 + cps[i + 2])
      }
    }
  }
  return [...grams]
}

export function parseEmailSearchQuery(query) {
  if (typeof query !== 'string') return { kind: 'empty', needle: '' }
  const trimmed = query.trim()
  if (!trimmed) return { kind: 'empty', needle: '' }
  if (trimmed.length > MAX_RAW_SEARCH_QUERY_LENGTH) {
    return { kind: 'oversized', needle: '' }
  }
  const needle = normalizeEmailSearchKey(trimmed)
  if (!needle) return { kind: 'empty', needle: '' }
  if (needle.length > MAX_STORED_EMAIL_LENGTH) {
    return { kind: 'oversized', needle: '' }
  }
  return { kind: 'needle', needle }
}

export function selectQuerySearchGrams(needle) {
  const cps = Array.from(needle)
  if (cps.length === 0) return []
  if (cps.length <= 3) return [needle]
  const selected = []
  const seen = new Set()
  const addTrigram = start => {
    const trigram = cps[start] + cps[start + 1] + cps[start + 2]
    if (!seen.has(trigram)) {
      seen.add(trigram)
      selected.push(trigram)
    }
  }
  for (let i = 0; i <= cps.length - 3; i += 3) {
    addTrigram(i)
  }
  addTrigram(cps.length - 3)
  return selected
}

export function searchQueryDigest(needle) {
  return createHash('sha256').update(needle, 'utf8').digest('base64url').slice(0, 16)
}

/**
 * Leapfrog intersection over sorted posting lists with O(log n) seeks per gram,
 * adaptive rarest-first pivot promotion, periodic event-loop yielding, and
 * resumption strictly after the previous page cursor with zero repeated scanning.
 */
export async function leapfrogSearch({
  grams,
  startPos,
  limit,
  signal,
  deadlineAt,
  seek,
  verifyAt,
}) {
  const matched = []
  if (grams.length === 0) return matched
  const activeGrams = grams.slice()
  const gramCount = activeGrams.length
  let candidate = startPos
  let seeksSinceYield = 0
  let sliceStartedAt = performance.now()

  const maybeYield = async () => {
    seeksSinceYield++
    if (
      seeksSinceYield >= LEAPFROG_YIELD_SEEKS ||
      performance.now() - sliceStartedAt >= LEAPFROG_YIELD_BUDGET_MS
    ) {
      checkNotExpired(signal, deadlineAt)
      await new Promise(resolve => setImmediate(resolve))
      checkNotExpired(signal, deadlineAt)
      seeksSinceYield = 0
      sliceStartedAt = performance.now()
    }
  }

  while (matched.length < limit) {
    checkNotExpired(signal, deadlineAt)
    await maybeYield()
    let pos = seek(activeGrams[0], candidate)
    if (pos === undefined) break
    let pivot = 1
    let confirmed = 1
    while (confirmed < gramCount) {
      await maybeYield()
      const gram = activeGrams[pivot]
      const next = seek(gram, pos)
      if (next === undefined) {
        pos = undefined
        break
      }
      if (next === pos) {
        confirmed++
        pivot = (pivot + 1) % gramCount
      } else {
        if (pivot !== 0) {
          activeGrams[pivot] = activeGrams[0]
          activeGrams[0] = gram
        }
        pos = next
        confirmed = 1
        pivot = 1 % gramCount
      }
    }
    if (pos === undefined) break
    const verified = verifyAt(pos)
    if (verified !== null) matched.push(verified)
    candidate = pos + 1
  }
  return matched
}

export function normalizePageLimit(limit) {
  if (limit === undefined || limit === null) return DEFAULT_ACCOUNT_PAGE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ACCOUNT_PAGE_LIMIT)
    throw mailError('email_invalid_configuration')
  return limit
}

export function normalizeLookupIds(ids) {
  if (!Array.isArray(ids) || ids.length > MAX_ACCOUNT_PAGE_LIMIT)
    throw mailError('email_invalid_configuration')
  const unique = []
  const seen = new Set()
  for (const raw of ids) {
    if (
      typeof raw !== 'string' ||
      !ACCOUNT_ID_PATTERN.test(raw) ||
      raw === '.' ||
      raw.includes('..')
    )
      throw mailError('email_invalid_configuration')
    if (!seen.has(raw)) {
      seen.add(raw)
      unique.push(raw)
    }
  }
  return unique
}

export function checkNotExpired(signal, deadlineAt) {
  signal?.throwIfAborted()
  if (deadlineAt !== undefined && performance.now() >= deadlineAt) {
    throw mailError('connection_timeout')
  }
}

export async function verifyAccountCredentials(account, network, signal, deadlineAt) {
  checkNotExpired(signal, deadlineAt)
  // Validate both protocols before replacing a working account.
  await network.imapSession(
    account,
    client => client.mailboxOpen('INBOX', { readOnly: true }),
    signal
  )
  checkNotExpired(signal, deadlineAt)
  const smtp = await network.smtpTransport(account, signal)
  const abortSmtp = () => smtp.close()
  signal?.addEventListener('abort', abortSmtp, { once: true })
  try {
    checkNotExpired(signal, deadlineAt)
    await smtp.verify()
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    if (error?.code === 'connection_timeout') throw error
    throw mailError('email_smtp_failed')
  } finally {
    signal?.removeEventListener('abort', abortSmtp)
    smtp.close()
  }
  checkNotExpired(signal, deadlineAt)
}

export function validateAccount(input) {
  const text = key => {
    const value = input[key]
    if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\r\n\0]/.test(value))
      throw mailError()
    return value
  }
  const server = value => {
    if (
      !value ||
      typeof value.host !== 'string' ||
      !/^[a-zA-Z0-9.-]+$/.test(value.host) ||
      !Number.isInteger(value.port) ||
      value.port < 1 ||
      value.port > 65535 ||
      typeof value.secure !== 'boolean'
    )
      throw mailError()
    return { host: value.host, port: value.port, secure: value.secure }
  }
  const email = text('email').trim()
  if (!/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(email)) throw mailError()
  return {
    email,
    username: text('username').trim(),
    password: text('password'),
    imap: server(input.imap),
    smtp: server(input.smtp),
  }
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function upperBoundById(sorted, cursorId) {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (sorted[mid].id <= cursorId) low = mid + 1
    else high = mid
  }
  return low
}

function lowerBoundNumber(sorted, target) {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (sorted[mid] < target) low = mid + 1
    else high = mid
  }
  return low < sorted.length ? sorted[low] : undefined
}

function encodeDesktopSearchCursor(digest, id) {
  return Buffer.from(JSON.stringify(['dg', digest, id]), 'utf8').toString('base64url')
}

function decodeDesktopSearchCursor(cursor, expectedDigest) {
  if (cursor === undefined || cursor === null || cursor === '') return null
  if (typeof cursor !== 'string' || cursor.length > 512)
    throw mailError('email_invalid_configuration')
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 3 ||
      parsed[0] !== 'dg' ||
      parsed[1] !== expectedDigest ||
      typeof parsed[2] !== 'string' ||
      !ACCOUNT_ID_PATTERN.test(parsed[2])
    )
      throw mailError('email_invalid_configuration')
    return parsed[2]
  } catch (error) {
    if (error?.code === 'email_invalid_configuration') throw error
    throw mailError('email_invalid_configuration')
  }
}

function buildDesktopCache(accounts) {
  const byId = new Map()
  const byIdentity = new Map()
  const sortedById = []
  for (const [id, account] of Object.entries(accounts)) {
    byId.set(id, account)
    byIdentity.set(accountIdentityKey(account), account)
    sortedById.push(publicAccount(account))
  }
  sortedById.sort((a, b) => compareStrings(a.id, b.id))
  const searchKeys = new Array(sortedById.length)
  const gramIndex = new Map()
  for (let index = 0; index < sortedById.length; index++) {
    const key = normalizeEmailSearchKey(sortedById[index].email)
    searchKeys[index] = key
    for (const gram of extractAccountSearchGrams(key)) {
      let postings = gramIndex.get(gram)
      if (!postings) {
        postings = []
        gramIndex.set(gram, postings)
      }
      postings.push(index)
    }
  }
  return { raw: accounts, byId, byIdentity, sortedById, searchKeys, gramIndex }
}

/**
 * Desktop account store backed by Electron `weworkSecureStorage`.
 * Preserves the single `accounts` storage key so desktop rollbacks remain readable,
 * while maintaining an in-memory sorted and n-gram index so pagination and search
 * avoid re-reading, re-sorting, or scanning the entire store.
 */
export function createEmailAccounts(storage, network = { imapSession, smtpTransport }) {
  let pending = Promise.resolve()
  let cache = null
  let loadPromise = null

  async function ensureLoaded(signal) {
    signal?.throwIfAborted()
    if (cache) return cache
    if (!loadPromise) {
      loadPromise = Promise.resolve(storage.get('accounts'))
        .then(raw => {
          const parsed = JSON.parse(raw || '{}')
          cache = buildDesktopCache(parsed)
          return cache
        })
        .finally(() => {
          loadPromise = null
        })
    }
    const loaded = await loadPromise
    signal?.throwIfAborted()
    return loaded
  }

  const mutate = (action, signal, deadlineAt) => {
    const result = pending.then(async () => {
      checkNotExpired(signal, deadlineAt)
      const loaded = await ensureLoaded(signal)
      checkNotExpired(signal, deadlineAt)
      const nextAccounts = { ...loaded.raw }
      const value = await action(nextAccounts, loaded)
      checkNotExpired(signal, deadlineAt)
      try {
        await storage.set('accounts', JSON.stringify(nextAccounts))
      } catch (error) {
        cache = null
        throw error
      }
      cache = buildDesktopCache(nextAccounts)
      return value
    })
    pending = result.catch(() => {})
    return result
  }

  const get = async (id, signal) => {
    signal?.throwIfAborted()
    const loaded = await ensureLoaded(signal)
    const account = loaded.byId.get(id) ?? null
    if (!account) throw mailError('email_account_missing')
    return account
  }

  const lookupByIds = async (ids, signal, { deadlineAt } = {}) => {
    checkNotExpired(signal, deadlineAt)
    const normalized = normalizeLookupIds(ids)
    if (!normalized.length) return []
    const loaded = await ensureLoaded(signal)
    checkNotExpired(signal, deadlineAt)
    const items = []
    for (const id of normalized) {
      const account = loaded.byId.get(id)
      if (account) items.push(publicAccount(account))
    }
    return items
  }

  const list = async signal => {
    signal?.throwIfAborted()
    const loaded = await ensureLoaded(signal)
    return loaded.sortedById.slice()
  }

  return {
    get,
    lookupByIds,
    use(id, action, signal) {
      const result = pending.then(async () => {
        signal?.throwIfAborted()
        return action(await get(id, signal))
      })
      pending = result.catch(() => {})
      return result
    },
    list,
    async listPage({ cursor, limit, query } = {}, signal, { deadlineAt } = {}) {
      checkNotExpired(signal, deadlineAt)
      const pageLimit = normalizePageLimit(limit)
      const parsedQuery = parseEmailSearchQuery(query)
      if (parsedQuery.kind === 'oversized') {
        if (cursor !== undefined && cursor !== null && cursor !== '')
          throw mailError('email_invalid_configuration')
        return { items: [], hasMore: false }
      }
      const loaded = await ensureLoaded(signal)
      checkNotExpired(signal, deadlineAt)
      const { needle } = parsedQuery
      if (!needle) {
        if (
          cursor !== undefined &&
          cursor !== null &&
          cursor !== '' &&
          (typeof cursor !== 'string' || !ACCOUNT_ID_PATTERN.test(cursor))
        ) {
          throw mailError('email_invalid_configuration')
        }
        const startIndex = cursor ? upperBoundById(loaded.sortedById, cursor) : 0
        const slice = loaded.sortedById.slice(startIndex, startIndex + pageLimit + 1)
        const hasMore = slice.length > pageLimit
        const items = hasMore ? slice.slice(0, pageLimit) : slice
        const nextCursor = hasMore ? items.at(-1).id : undefined
        return { items, hasMore, ...(nextCursor ? { nextCursor } : {}) }
      }
      const digest = searchQueryDigest(needle)
      const cursorId = decodeDesktopSearchCursor(cursor, digest)
      const startIndex = cursorId ? upperBoundById(loaded.sortedById, cursorId) : 0
      const grams = selectQuerySearchGrams(needle)
      for (const gram of grams) {
        if (!loaded.gramIndex.has(gram)) return { items: [], hasMore: false }
      }
      if (grams.length > 1) {
        grams.sort((a, b) => loaded.gramIndex.get(a).length - loaded.gramIndex.get(b).length)
      }
      const singleGram = grams.length === 1 && Array.from(needle).length <= 3
      const matched = await leapfrogSearch({
        grams,
        startPos: startIndex,
        limit: pageLimit + 1,
        signal,
        deadlineAt,
        seek: (gram, minIndex) => {
          const postings = loaded.gramIndex.get(gram)
          return postings ? lowerBoundNumber(postings, minIndex) : undefined
        },
        verifyAt: index =>
          singleGram || loaded.searchKeys[index].includes(needle) ? loaded.sortedById[index] : null,
      })
      const hasMore = matched.length > pageLimit
      const items = hasMore ? matched.slice(0, pageLimit) : matched
      const nextCursor = hasMore ? encodeDesktopSearchCursor(digest, items.at(-1).id) : undefined
      return { items, hasMore, ...(nextCursor ? { nextCursor } : {}) }
    },
    async save(input, signal, { deadlineAt } = {}) {
      checkNotExpired(signal, deadlineAt)
      const account = validateAccount(input)
      if (input.id) await get(input.id, signal)
      await verifyAccountCredentials(account, network, signal, deadlineAt)
      const id = await mutate(
        (accounts, loaded) => {
          if (input.id && !accounts[input.id]) throw mailError('email_account_missing')
          if (
            input.id &&
            (accounts[input.id].email !== account.email ||
              accounts[input.id].username !== account.username ||
              JSON.stringify(accounts[input.id].imap) !== JSON.stringify(account.imap))
          )
            throw mailError('email_account_identity_changed')
          const identityKey = accountIdentityKey(account)
          const existing = loaded.byIdentity.get(identityKey)
          const targetId = input.id ?? existing?.id ?? randomUUID()
          accounts[targetId] = { ...account, id: targetId }
          return targetId
        },
        signal,
        deadlineAt
      )
      return { id }
    },
    remove({ id }, signal, { deadlineAt } = {}) {
      checkNotExpired(signal, deadlineAt)
      return mutate(
        accounts => {
          delete accounts[id]
        },
        signal,
        deadlineAt
      )
    },
  }
}
