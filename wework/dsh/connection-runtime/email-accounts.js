import { randomUUID } from 'node:crypto'
import { imapSession, smtpTransport, mailError } from './email-client.js'

export const DEFAULT_ACCOUNT_PAGE_LIMIT = 50
export const MAX_ACCOUNT_PAGE_LIMIT = 100
const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/

export function publicAccount({ password: _password, ...metadata }) {
  return metadata
}

export function normalizeEmailSearchKey(value) {
  return typeof value === 'string' ? value.trim().normalize('NFKC').toLowerCase() : ''
}

export function accountIdentityKey(account) {
  return JSON.stringify([
    normalizeEmailSearchKey(account.email),
    account.username,
    account.imap.host.toLowerCase(),
    account.imap.port,
  ])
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

function lowerBoundByEmailEntry(sorted, key, id) {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const cmp = compareStrings(sorted[mid].searchKey, key)
    if (cmp < 0 || (cmp === 0 && (id === null ? false : sorted[mid].id <= id))) low = mid + 1
    else high = mid
  }
  return low
}

function buildDesktopCache(accounts) {
  const byId = new Map()
  const sortedById = []
  const sortedByEmail = []
  for (const [id, account] of Object.entries(accounts)) {
    byId.set(id, account)
    const pub = publicAccount(account)
    sortedById.push(pub)
    sortedByEmail.push({
      searchKey: normalizeEmailSearchKey(account.email),
      id,
      account: pub,
    })
  }
  sortedById.sort((a, b) => compareStrings(a.id, b.id))
  sortedByEmail.sort(
    (a, b) => compareStrings(a.searchKey, b.searchKey) || compareStrings(a.id, b.id)
  )
  return { raw: accounts, byId, sortedById, sortedByEmail }
}

/**
 * Desktop account store backed by Electron `weworkSecureStorage`.
 * Preserves the single `accounts` storage key so desktop rollbacks remain readable,
 * while maintaining an in-memory sorted index so pagination avoids re-reading and
 * re-sorting the entire store on every page.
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
      const value = await action(nextAccounts)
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

  const lookupByIds = async (ids, signal) => {
    signal?.throwIfAborted()
    const normalized = normalizeLookupIds(ids)
    if (!normalized.length) return []
    const loaded = await ensureLoaded(signal)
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
    async listPage({ cursor, limit, query } = {}, signal) {
      signal?.throwIfAborted()
      const pageLimit = normalizePageLimit(limit)
      const loaded = await ensureLoaded(signal)
      const needle = normalizeEmailSearchKey(query)
      if (!needle) {
        const startIndex = cursor ? upperBoundById(loaded.sortedById, cursor) : 0
        const slice = loaded.sortedById.slice(startIndex, startIndex + pageLimit + 1)
        const hasMore = slice.length > pageLimit
        const items = hasMore ? slice.slice(0, pageLimit) : slice
        const nextCursor = hasMore ? items.at(-1).id : undefined
        return { items, hasMore, ...(nextCursor ? { nextCursor } : {}) }
      }
      // Indexed prefix scan via sorted normalized email keys for 1-2 char queries,
      // and consistent Unicode-normalized substring matching for longer queries.
      if (needle.length < 3) {
        let startKey = needle
        let startId = null
        if (cursor) {
          try {
            const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
            if (
              !Array.isArray(parsed) ||
              parsed.length !== 3 ||
              parsed[0] !== 'p' ||
              typeof parsed[1] !== 'string' ||
              typeof parsed[2] !== 'string'
            )
              throw mailError('email_invalid_configuration')
            startKey = parsed[1]
            startId = parsed[2]
          } catch (error) {
            if (error?.code === 'email_invalid_configuration') throw error
            throw mailError('email_invalid_configuration')
          }
        }
        const matched = []
        for (
          let i = lowerBoundByEmailEntry(loaded.sortedByEmail, startKey, startId);
          i < loaded.sortedByEmail.length;
          i++
        ) {
          const entry = loaded.sortedByEmail[i]
          if (!entry.searchKey.startsWith(needle)) break
          matched.push(entry)
          if (matched.length > pageLimit) break
        }
        const hasMore = matched.length > pageLimit
        const pageEntries = hasMore ? matched.slice(0, pageLimit) : matched
        const nextCursor = hasMore
          ? Buffer.from(
              JSON.stringify(['p', pageEntries.at(-1).searchKey, pageEntries.at(-1).id]),
              'utf8'
            ).toString('base64url')
          : undefined
        return {
          items: pageEntries.map(entry => entry.account),
          hasMore,
          ...(nextCursor ? { nextCursor } : {}),
        }
      }
      const matched = []
      const startIndex = cursor ? upperBoundById(loaded.sortedById, cursor) : 0
      for (let i = startIndex; i < loaded.sortedById.length; i++) {
        const account = loaded.sortedById[i]
        if (!normalizeEmailSearchKey(account.email).includes(needle)) continue
        matched.push(account)
        if (matched.length > pageLimit) break
      }
      const hasMore = matched.length > pageLimit
      const items = hasMore ? matched.slice(0, pageLimit) : matched
      const nextCursor = hasMore ? items.at(-1).id : undefined
      return { items, hasMore, ...(nextCursor ? { nextCursor } : {}) }
    },
    async save(input, signal, { deadlineAt } = {}) {
      checkNotExpired(signal, deadlineAt)
      const account = validateAccount(input)
      if (input.id) await get(input.id, signal)
      await verifyAccountCredentials(account, network, signal, deadlineAt)
      const id = await mutate(
        accounts => {
          if (input.id && !accounts[input.id]) throw mailError('email_account_missing')
          if (
            input.id &&
            (accounts[input.id].email !== account.email ||
              accounts[input.id].username !== account.username ||
              JSON.stringify(accounts[input.id].imap) !== JSON.stringify(account.imap))
          )
            throw mailError('email_account_identity_changed')
          const identityKey = accountIdentityKey(account)
          const existing = Object.values(accounts).find(
            value => accountIdentityKey(value) === identityKey
          )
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
