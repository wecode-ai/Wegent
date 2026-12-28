import { createHash, randomUUID } from 'node:crypto'
import { imapSession, smtpTransport, mailError } from './email-client.js'
import { createOrderedBTree } from './email-ordered-btree.js'

const { isValidEmail } = await import('@wegent/dsh-plugin-runtime/email-helpers').catch(error => {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
  return import('../plugin-runtime/email-helpers.js')
})

export const DEFAULT_ACCOUNT_PAGE_LIMIT = 50
export const MAX_ACCOUNT_PAGE_LIMIT = 100
export const MAX_STORED_EMAIL_LENGTH = 1024
export const DEFAULT_MAX_SEARCH_CANDIDATES = 256
export const DEFAULT_MAX_SEARCH_SEEKS = 4096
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
 * Bounded leapfrog intersection over sorted posting lists with O(log n) seeks per gram,
 * adaptive rarest-first pivot promotion, per-call candidate/seek caps, periodic event-loop
 * yielding, and cursor resumption strictly after checked positions.
 */
export async function leapfrogSearch({
  grams,
  startPos,
  limit,
  maxCandidates = Math.max(limit * 8, DEFAULT_MAX_SEARCH_CANDIDATES),
  maxSeeks = Math.max(grams.length * 4, maxCandidates * 16, DEFAULT_MAX_SEARCH_SEEKS),
  signal,
  deadlineAt,
  seek,
  verifyAt,
}) {
  const matched = []
  if (grams.length === 0 || limit <= 0) {
    return { items: matched, hasMore: false, nextPos: undefined }
  }
  const activeGrams = grams.slice()
  const gramCount = activeGrams.length
  const candidateLimit = Math.max(1, maxCandidates)
  const seekLimit = Math.max(gramCount + 1, maxSeeks)
  let candidate = startPos
  let candidatesChecked = 0
  let seeks = 0
  let seeksSinceYield = 0
  let sliceStartedAt = performance.now()
  let lastMatchedPos
  let lastConfirmedPos
  let resumeBeforePos
  let exhausted = false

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

  while (matched.length < limit + 1) {
    checkNotExpired(signal, deadlineAt)
    if (candidatesChecked >= candidateLimit || seeks >= seekLimit) {
      break
    }
    await maybeYield()
    seeks++
    let pos = seek(activeGrams[0], candidate)
    if (pos === undefined) {
      exhausted = true
      break
    }
    let pivot = 1
    let confirmed = 1
    while (confirmed < gramCount) {
      if (seeks >= seekLimit && (pos > startPos || lastConfirmedPos !== undefined)) {
        resumeBeforePos = pos
        pos = undefined
        break
      }
      await maybeYield()
      seeks++
      const gram = activeGrams[pivot]
      const next = seek(gram, pos)
      if (next === undefined) {
        exhausted = true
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
    if (exhausted || resumeBeforePos !== undefined || pos === undefined) break
    candidatesChecked++
    lastConfirmedPos = pos
    const verified = verifyAt(pos)
    if (verified !== null) {
      if (matched.length === limit) {
        return { items: matched, hasMore: true, nextPos: lastMatchedPos }
      }
      matched.push(verified)
      lastMatchedPos = pos
    }
    candidate = pos + 1
  }

  if (exhausted) {
    return { items: matched, hasMore: false, nextPos: undefined }
  }
  const resumeAfterPos =
    resumeBeforePos !== undefined
      ? Math.max(startPos, resumeBeforePos - 1)
      : (lastConfirmedPos ?? startPos)
  if (seek(activeGrams[0], resumeAfterPos + 1) === undefined) {
    return { items: matched, hasMore: false, nextPos: undefined }
  }
  return { items: matched, hasMore: true, nextPos: resumeAfterPos }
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
  if (!isValidEmail(email)) throw mailError()
  return {
    email,
    username: text('username').trim(),
    password: text('password'),
    imap: server(input.imap),
    smtp: server(input.smtp),
  }
}

function encodeDesktopSearchCursor(digest, seq) {
  return Buffer.from(JSON.stringify(['dg', digest, seq]), 'utf8').toString('base64url')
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
      !Number.isSafeInteger(parsed[2]) ||
      parsed[2] < 0
    )
      throw mailError('email_invalid_configuration')
    return parsed[2]
  } catch (error) {
    if (error?.code === 'email_invalid_configuration') throw error
    throw mailError('email_invalid_configuration')
  }
}

function addGramsForSeq(gramIndex, seq, searchKey) {
  for (const gram of extractAccountSearchGrams(searchKey)) {
    let postings = gramIndex.get(gram)
    if (!postings) {
      postings = createOrderedBTree()
      gramIndex.set(gram, postings)
    }
    postings.set(seq, true)
  }
}

function removeGramsForSeq(gramIndex, seq, searchKey) {
  for (const gram of extractAccountSearchGrams(searchKey)) {
    const postings = gramIndex.get(gram)
    if (!postings) continue
    postings.delete(seq)
    if (postings.size === 0) gramIndex.delete(gram)
  }
}

function upsertDesktopCacheEntry(cache, id, account) {
  const pub = publicAccount(account)
  const searchKey = normalizeEmailSearchKey(account.email)
  const previous = cache.byId.get(id)
  if (previous) {
    const previousIdentity = accountIdentityKey(previous)
    const nextIdentity = accountIdentityKey(account)
    if (previousIdentity !== nextIdentity) {
      cache.byIdentity.delete(previousIdentity)
    }
    const seq = cache.seqById.get(id)
    const previousEntry = cache.bySeq.get(seq)
    cache.byId.set(id, account)
    cache.byIdentity.set(nextIdentity, account)
    cache.sortedById.set(id, pub)
    cache.bySeq.set(seq, { account: pub, searchKey })
    if (previousEntry && previousEntry.searchKey !== searchKey) {
      removeGramsForSeq(cache.gramIndex, seq, previousEntry.searchKey)
      addGramsForSeq(cache.gramIndex, seq, searchKey)
    }
    return
  }
  const seq = ++cache.nextSeq
  cache.byId.set(id, account)
  cache.byIdentity.set(accountIdentityKey(account), account)
  cache.seqById.set(id, seq)
  cache.bySeq.set(seq, { account: pub, searchKey })
  cache.sortedById.set(id, pub)
  addGramsForSeq(cache.gramIndex, seq, searchKey)
}

function deleteDesktopCacheEntry(cache, id) {
  const existing = cache.byId.get(id)
  if (!existing) return
  const seq = cache.seqById.get(id)
  const entry = cache.bySeq.get(seq)
  cache.byId.delete(id)
  cache.byIdentity.delete(accountIdentityKey(existing))
  cache.seqById.delete(id)
  cache.bySeq.delete(seq)
  cache.sortedById.delete(id)
  if (entry) {
    removeGramsForSeq(cache.gramIndex, seq, entry.searchKey)
  }
}

function buildDesktopCache(accounts) {
  const cache = {
    raw: accounts,
    nextSeq: 0,
    byId: new Map(),
    byIdentity: new Map(),
    seqById: new Map(),
    bySeq: new Map(),
    sortedById: createOrderedBTree(),
    gramIndex: new Map(),
  }
  for (const [id, account] of Object.entries(accounts)) {
    upsertDesktopCacheEntry(cache, id, account)
  }
  return cache
}

/**
 * Desktop account store backed by Electron `weworkSecureStorage`.
 * Preserves the single `accounts` storage key so desktop rollbacks remain readable,
 * while maintaining incremental B+tree sorted and n-gram indexes so single-account
 * saves and deletes update in O(L log n) without rebuilding the entire index.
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

  const mutate = (planChange, signal, deadlineAt) => {
    const result = pending.then(async () => {
      checkNotExpired(signal, deadlineAt)
      const loaded = await ensureLoaded(signal)
      checkNotExpired(signal, deadlineAt)
      const change = await planChange(loaded)
      checkNotExpired(signal, deadlineAt)
      if (!change) return undefined
      if (change.kind === 'upsert') {
        loaded.raw[change.id] = change.account
      } else if (change.kind === 'delete') {
        delete loaded.raw[change.id]
      }
      try {
        await storage.set('accounts', JSON.stringify(loaded.raw))
      } catch (error) {
        cache = null
        throw error
      }
      if (change.kind === 'upsert') {
        upsertDesktopCacheEntry(loaded, change.id, change.account)
      } else if (change.kind === 'delete') {
        deleteDesktopCacheEntry(loaded, change.id)
      }
      return change.result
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
    return loaded.sortedById.values()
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
        const slice = loaded.sortedById.rangeAfter(cursor || undefined, pageLimit + 1)
        const hasMore = slice.length > pageLimit
        const items = hasMore ? slice.slice(0, pageLimit) : slice
        const nextCursor = hasMore ? items.at(-1).id : undefined
        return { items, hasMore, ...(nextCursor ? { nextCursor } : {}) }
      }
      const digest = searchQueryDigest(needle)
      const afterSeq = decodeDesktopSearchCursor(cursor, digest) ?? 0
      const needleCodePoints = Array.from(needle)
      if (needleCodePoints.length <= 3) {
        const postings = loaded.gramIndex.get(needle)
        if (!postings) return { items: [], hasMore: false }
        const seqs = postings.keysAfter(afterSeq, pageLimit + 1)
        const hasMore = seqs.length > pageLimit
        const pageSeqs = hasMore ? seqs.slice(0, pageLimit) : seqs
        const items = pageSeqs.map(seq => loaded.bySeq.get(seq).account)
        const nextCursor = hasMore ? encodeDesktopSearchCursor(digest, pageSeqs.at(-1)) : undefined
        return { items, hasMore, ...(nextCursor ? { nextCursor } : {}) }
      }
      const grams = selectQuerySearchGrams(needle)
      for (const gram of grams) {
        if (!loaded.gramIndex.has(gram)) return { items: [], hasMore: false }
      }
      if (grams.length > 1) {
        grams.sort((a, b) => loaded.gramIndex.get(a).size - loaded.gramIndex.get(b).size)
      }
      const searchResult = await leapfrogSearch({
        grams,
        startPos: afterSeq + 1,
        limit: pageLimit,
        signal,
        deadlineAt,
        seek: (gram, minSeq) => loaded.gramIndex.get(gram)?.lowerBoundKey(minSeq),
        verifyAt: seq => {
          const entry = loaded.bySeq.get(seq)
          return entry && entry.searchKey.includes(needle) ? entry.account : null
        },
      })
      const nextCursor = searchResult.hasMore
        ? encodeDesktopSearchCursor(digest, searchResult.nextPos)
        : undefined
      return {
        items: searchResult.items,
        hasMore: searchResult.hasMore,
        ...(nextCursor ? { nextCursor } : {}),
      }
    },
    async save(input, signal, { deadlineAt } = {}) {
      checkNotExpired(signal, deadlineAt)
      const account = validateAccount(input)
      if (input.id) await get(input.id, signal)
      await verifyAccountCredentials(account, network, signal, deadlineAt)
      const id = await mutate(
        loaded => {
          const current = input.id ? loaded.byId.get(input.id) : undefined
          if (input.id && !current) throw mailError('email_account_missing')
          if (
            input.id &&
            (current.email !== account.email ||
              current.username !== account.username ||
              JSON.stringify(current.imap) !== JSON.stringify(account.imap))
          )
            throw mailError('email_account_identity_changed')
          const identityKey = accountIdentityKey(account)
          const existing = loaded.byIdentity.get(identityKey)
          const targetId = input.id ?? existing?.id ?? randomUUID()
          return {
            kind: 'upsert',
            id: targetId,
            account: { ...account, id: targetId },
            result: targetId,
          }
        },
        signal,
        deadlineAt
      )
      return { id }
    },
    remove({ id }, signal, { deadlineAt } = {}) {
      checkNotExpired(signal, deadlineAt)
      return mutate(
        loaded => (loaded.byId.has(id) ? { kind: 'delete', id, result: undefined } : null),
        signal,
        deadlineAt
      )
    },
  }
}
