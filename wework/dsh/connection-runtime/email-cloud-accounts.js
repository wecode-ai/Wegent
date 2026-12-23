import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { imapSession, smtpTransport, mailError } from './email-client.js'
import { createMasterKeyVault } from './email-storage.js'
import {
  accountIdentityKey,
  checkNotExpired,
  extractAccountSearchGrams,
  leapfrogSearch,
  normalizeEmailSearchKey,
  normalizeLookupIds,
  normalizePageLimit,
  parseEmailSearchQuery,
  searchQueryDigest,
  selectQuerySearchGrams,
  validateAccount,
  verifyAccountCredentials,
} from './email-accounts.js'

const DB_FILENAME = 'email-accounts.sqlite'
const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/
const DEFAULT_LOCK_RETRY_BUDGET_MS = 5000
const INITIAL_LOCK_BACKOFF_MS = 5
const MAX_LOCK_BACKOFF_MS = 100

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS email_accounts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  email_search TEXT NOT NULL,
  username TEXT NOT NULL,
  imap_host TEXT NOT NULL,
  imap_port INTEGER NOT NULL,
  imap_secure INTEGER NOT NULL,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL,
  smtp_secure INTEGER NOT NULL,
  identity_key TEXT NOT NULL UNIQUE,
  secret_iv TEXT NOT NULL,
  secret_tag TEXT NOT NULL,
  secret_data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_accounts_order
  ON email_accounts (created_at ASC, id ASC);
CREATE TABLE IF NOT EXISTS email_account_grams (
  gram TEXT NOT NULL,
  account_seq INTEGER NOT NULL,
  PRIMARY KEY (gram, account_seq)
) WITHOUT ROWID;
`

function assertAccountId(id) {
  if (typeof id !== 'string' || !ACCOUNT_ID_PATTERN.test(id) || id === '.' || id.includes('..'))
    throw mailError('email_account_missing')
  return id
}

function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeOrderCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return null
  if (typeof cursor !== 'string' || cursor.length > 512)
    throw mailError('email_invalid_configuration')
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 3 ||
      parsed[0] !== 'o' ||
      !Number.isSafeInteger(parsed[1]) ||
      typeof parsed[2] !== 'string' ||
      !ACCOUNT_ID_PATTERN.test(parsed[2])
    )
      throw mailError('email_invalid_configuration')
    return { createdAt: parsed[1], id: parsed[2] }
  } catch (error) {
    if (error?.code === 'email_invalid_configuration') throw error
    throw mailError('email_invalid_configuration')
  }
}

function decodeSearchCursor(cursor, expectedDigest) {
  if (cursor === undefined || cursor === null || cursor === '') return null
  if (typeof cursor !== 'string' || cursor.length > 512)
    throw mailError('email_invalid_configuration')
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 3 ||
      parsed[0] !== 'g' ||
      parsed[1] !== expectedDigest ||
      !Number.isSafeInteger(parsed[2]) ||
      parsed[2] < 0
    )
      throw mailError('email_invalid_configuration')
    return { seq: parsed[2] }
  } catch (error) {
    if (error?.code === 'email_invalid_configuration') throw error
    throw mailError('email_invalid_configuration')
  }
}

function isSqliteBusy(error) {
  return (
    error?.errcode === 5 ||
    error?.errcode === 6 ||
    /database is locked|database is busy/i.test(String(error?.message ?? ''))
  )
}

function waitAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? mailError('connection_timeout'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? mailError('connection_timeout'))
    }
    // Keep the outstanding transaction alive until it acquires the lock, aborts or expires.
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function rowToMetadata(row) {
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    imap: { host: row.imap_host, port: row.imap_port, secure: Boolean(row.imap_secure) },
    smtp: { host: row.smtp_host, port: row.smtp_port, secure: Boolean(row.smtp_secure) },
  }
}

function secretAad(id) {
  return `email-account-secret.${id}`
}

/**
 * Cloud/remote account store backed by per-owner SQLite (WAL) + async WebCrypto AES-256-GCM.
 * Single-account writes commit metadata, encrypted secret, and 1..3-codepoint search grams
 * in one atomic SQLite transaction, with non-blocking async lock retry + independent monotonic
 * deadline checks before COMMIT, O(log n) lookups, indexed Unicode substring search, and keyset
 * pagination without deep-page re-scanning.
 */
export function createCloudEmailAccounts(
  rootDir,
  network = { imapSession, smtpTransport },
  vaultOptions = {}
) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw mailError('email_storage_unavailable')
  }
  const accountQueues = new Map()
  let database
  let statements

  function ensureDatabase() {
    if (database) return statements
    mkdirSync(rootDir, { recursive: true, mode: 0o700 })
    const dbPath = join(rootDir, DB_FILENAME)
    const db = new DatabaseSync(dbPath)
    try {
      chmodSync(dbPath, 0o600)
    } catch {
      // Best-effort permission tightening on non-POSIX filesystems.
    }
    // busy_timeout = 0 prevents synchronous event-loop blocking during lock contention;
    // runTransaction performs async backoff with abort and monotonic deadline checks instead.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 0;')
    db.exec(SCHEMA_SQL)
    database = db
    statements = {
      hasAnyRow: db.prepare('SELECT 1 FROM email_accounts LIMIT 1'),
      getById: db.prepare('SELECT * FROM email_accounts WHERE id = ?'),
      getMetaById: db.prepare(
        `SELECT seq, id, email, email_search, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure, identity_key, created_at
         FROM email_accounts WHERE id = ?`
      ),
      getMetaBySeq: db.prepare(
        `SELECT seq, id, email, email_search, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure
         FROM email_accounts WHERE seq = ?`
      ),
      getMetaByIdentity: db.prepare(
        `SELECT seq, id, email, email_search, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure, identity_key, created_at
         FROM email_accounts WHERE identity_key = ?`
      ),
      insert: db.prepare(
        `INSERT INTO email_accounts (
           id, email, email_search, username, imap_host, imap_port, imap_secure,
           smtp_host, smtp_port, smtp_secure, identity_key,
           secret_iv, secret_tag, secret_data, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      updateById: db.prepare(
        `UPDATE email_accounts
         SET email = ?, email_search = ?, username = ?, imap_host = ?, imap_port = ?, imap_secure = ?,
             smtp_host = ?, smtp_port = ?, smtp_secure = ?, identity_key = ?,
             secret_iv = ?, secret_tag = ?, secret_data = ?
         WHERE id = ?`
      ),
      deleteById: db.prepare('DELETE FROM email_accounts WHERE id = ?'),
      insertGram: db.prepare(
        'INSERT OR IGNORE INTO email_account_grams (gram, account_seq) VALUES (?, ?)'
      ),
      deleteGram: db.prepare('DELETE FROM email_account_grams WHERE gram = ? AND account_seq = ?'),
      listFirst: db.prepare(
        `SELECT id, email, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure, created_at
         FROM email_accounts
         ORDER BY created_at ASC, id ASC
         LIMIT ?`
      ),
      listAfter: db.prepare(
        `SELECT id, email, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure, created_at
         FROM email_accounts
         WHERE (created_at, id) > (?, ?)
         ORDER BY created_at ASC, id ASC
         LIMIT ?`
      ),
      searchSingleGram: db.prepare(
        `SELECT a.seq AS seq, a.id, a.email, a.username,
                a.imap_host, a.imap_port, a.imap_secure,
                a.smtp_host, a.smtp_port, a.smtp_secure
         FROM email_account_grams g
         JOIN email_accounts a ON a.seq = g.account_seq
         WHERE g.gram = ? AND g.account_seq > ?
         ORDER BY g.account_seq ASC
         LIMIT ?`
      ),
      seekGramSeq: db.prepare(
        `SELECT account_seq
         FROM email_account_grams
         WHERE gram = ? AND account_seq >= ?
         ORDER BY account_seq ASC
         LIMIT 1`
      ),
    }
    return statements
  }

  function hasStoredAccounts() {
    return Boolean(ensureDatabase().hasAnyRow.get())
  }

  const vault = createMasterKeyVault(rootDir, {
    ...vaultOptions,
    hasExistingCiphertext: hasStoredAccounts,
  })

  function withAccountLock(id, action) {
    const previous = accountQueues.get(id) ?? Promise.resolve()
    const current = previous.then(action)
    const settled = current.catch(() => {})
    accountQueues.set(id, settled)
    void settled.finally(() => {
      if (accountQueues.get(id) === settled) accountQueues.delete(id)
    })
    return current
  }

  async function runTransaction(fn, signal, deadlineAt) {
    ensureDatabase()
    const fallbackCap = performance.now() + DEFAULT_LOCK_RETRY_BUDGET_MS
    let backoffMs = INITIAL_LOCK_BACKOFF_MS
    for (;;) {
      checkNotExpired(signal, deadlineAt)
      try {
        database.exec('BEGIN IMMEDIATE')
        break
      } catch (error) {
        if (!isSqliteBusy(error)) throw error
        const now = performance.now()
        if (deadlineAt !== undefined && now >= deadlineAt) {
          throw mailError('connection_timeout')
        }
        const cap = deadlineAt !== undefined ? deadlineAt : fallbackCap
        const remaining = cap - now
        if (remaining <= 0) {
          throw mailError(
            deadlineAt !== undefined ? 'connection_timeout' : 'email_storage_unavailable'
          )
        }
        await waitAbortable(Math.min(backoffMs, Math.max(1, Math.floor(remaining))), signal)
        backoffMs = Math.min(backoffMs * 2, MAX_LOCK_BACKOFF_MS)
      }
    }
    try {
      // Independent monotonic deadline check right after lock acquisition and right before COMMIT.
      checkNotExpired(signal, deadlineAt)
      const value = fn()
      checkNotExpired(signal, deadlineAt)
      database.exec('COMMIT')
      return value
    } catch (error) {
      try {
        database.exec('ROLLBACK')
      } catch {
        // Ignore rollback error if SQLite already rolled back.
      }
      if (signal?.aborted) throw signal.reason ?? error
      throw error
    }
  }

  function insertSearchGrams(stmts, seq, emailSearch) {
    for (const gram of extractAccountSearchGrams(emailSearch)) {
      stmts.insertGram.run(gram, seq)
    }
  }

  function deleteSearchGrams(stmts, seq, emailSearch) {
    for (const gram of extractAccountSearchGrams(emailSearch)) {
      stmts.deleteGram.run(gram, seq)
    }
  }

  async function decryptRow(row, signal) {
    signal?.throwIfAborted()
    const password = await vault.open(secretAad(row.id), {
      v: 1,
      iv: row.secret_iv,
      tag: row.secret_tag,
      data: row.secret_data,
    })
    signal?.throwIfAborted()
    return { ...rowToMetadata(row), password }
  }

  async function get(id, signal) {
    signal?.throwIfAborted()
    assertAccountId(id)
    const row = ensureDatabase().getById.get(id)
    if (!row) throw mailError('email_account_missing')
    return decryptRow(row, signal)
  }

  async function lookupByIds(ids, signal, { deadlineAt } = {}) {
    checkNotExpired(signal, deadlineAt)
    const normalized = normalizeLookupIds(ids)
    if (!normalized.length) return []
    const stmts = ensureDatabase()
    const items = []
    for (const id of normalized) {
      checkNotExpired(signal, deadlineAt)
      const row = stmts.getMetaById.get(id)
      if (row) items.push(rowToMetadata(row))
    }
    return items
  }

  async function listPage({ cursor, limit, query } = {}, signal, { deadlineAt } = {}) {
    checkNotExpired(signal, deadlineAt)
    const pageLimit = normalizePageLimit(limit)
    const parsedQuery = parseEmailSearchQuery(query)
    if (parsedQuery.kind === 'oversized') {
      if (cursor !== undefined && cursor !== null && cursor !== '')
        throw mailError('email_invalid_configuration')
      return { items: [], hasMore: false }
    }
    const stmts = ensureDatabase()
    const { needle } = parsedQuery
    if (!needle) {
      const parsed = decodeOrderCursor(cursor)
      const rows = parsed
        ? stmts.listAfter.all(parsed.createdAt, parsed.id, pageLimit + 1)
        : stmts.listFirst.all(pageLimit + 1)
      checkNotExpired(signal, deadlineAt)
      const hasMore = rows.length > pageLimit
      const pageRows = hasMore ? rows.slice(0, pageLimit) : rows
      const nextCursor = hasMore
        ? encodeCursor(['o', pageRows.at(-1).created_at, pageRows.at(-1).id])
        : undefined
      return {
        items: pageRows.map(rowToMetadata),
        hasMore,
        ...(nextCursor ? { nextCursor } : {}),
      }
    }
    const digest = searchQueryDigest(needle)
    const parsed = decodeSearchCursor(cursor, digest)
    const afterSeq = parsed?.seq ?? 0
    const needleCodePoints = Array.from(needle)
    if (needleCodePoints.length <= 3) {
      const rows = stmts.searchSingleGram.all(needle, afterSeq, pageLimit + 1)
      checkNotExpired(signal, deadlineAt)
      const hasMore = rows.length > pageLimit
      const pageRows = hasMore ? rows.slice(0, pageLimit) : rows
      const nextCursor = hasMore
        ? encodeCursor(['g', digest, Number(pageRows.at(-1).seq)])
        : undefined
      return {
        items: pageRows.map(rowToMetadata),
        hasMore,
        ...(nextCursor ? { nextCursor } : {}),
      }
    }
    const grams = selectQuerySearchGrams(needle)
    const searchResult = await leapfrogSearch({
      grams,
      startPos: afterSeq + 1,
      limit: pageLimit,
      signal,
      deadlineAt,
      seek: (gram, minSeq) => {
        const hit = stmts.seekGramSeq.get(gram, minSeq)
        return hit ? Number(hit.account_seq) : undefined
      },
      verifyAt: seq => {
        const row = stmts.getMetaBySeq.get(seq)
        return row && row.email_search.includes(needle) ? row : null
      },
    })
    checkNotExpired(signal, deadlineAt)
    const nextCursor = searchResult.hasMore
      ? encodeCursor(['g', digest, searchResult.nextPos])
      : undefined
    return {
      items: searchResult.items.map(rowToMetadata),
      hasMore: searchResult.hasMore,
      ...(nextCursor ? { nextCursor } : {}),
    }
  }

  async function list(signal) {
    const items = []
    let cursor
    for (;;) {
      const page = await listPage({ cursor, limit: 100 }, signal)
      items.push(...page.items)
      if (!page.hasMore) return items
      cursor = page.nextCursor
    }
  }

  async function commitUpdate(id, account, identityKey, requireIdentityMatch, signal, deadlineAt) {
    return withAccountLock(id, async () => {
      checkNotExpired(signal, deadlineAt)
      const sealed = await vault.seal(secretAad(id), account.password)
      checkNotExpired(signal, deadlineAt)
      const emailSearch = normalizeEmailSearchKey(account.email)
      try {
        return await runTransaction(
          () => {
            const stmts = ensureDatabase()
            const existing = stmts.getMetaById.get(id)
            if (!existing) throw mailError('email_account_missing')
            if (
              requireIdentityMatch &&
              (existing.email !== account.email ||
                existing.username !== account.username ||
                existing.imap_host !== account.imap.host ||
                existing.imap_port !== account.imap.port ||
                Boolean(existing.imap_secure) !== account.imap.secure)
            )
              throw mailError('email_account_identity_changed')
            stmts.updateById.run(
              account.email,
              emailSearch,
              account.username,
              account.imap.host,
              account.imap.port,
              account.imap.secure ? 1 : 0,
              account.smtp.host,
              account.smtp.port,
              account.smtp.secure ? 1 : 0,
              identityKey,
              sealed.iv,
              sealed.tag,
              sealed.data,
              id
            )
            if (existing.email_search !== emailSearch) {
              const seq = Number(existing.seq)
              deleteSearchGrams(stmts, seq, existing.email_search)
              insertSearchGrams(stmts, seq, emailSearch)
            }
            return id
          },
          signal,
          deadlineAt
        )
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        if (
          error?.code &&
          (String(error.code).startsWith('email_') || error.code === 'connection_timeout')
        )
          throw error
        throw mailError('email_storage_unavailable')
      }
    })
  }

  return {
    get,
    lookupByIds,
    hasStoredAccounts,
    async use(id, action, signal) {
      signal?.throwIfAborted()
      assertAccountId(id)
      return withAccountLock(id, async () => {
        signal?.throwIfAborted()
        return action(await get(id, signal))
      })
    },
    list,
    listPage,
    async save(input, signal, { deadlineAt } = {}) {
      checkNotExpired(signal, deadlineAt)
      const account = validateAccount(input)
      const stmts = ensureDatabase()
      if (input.id) {
        assertAccountId(input.id)
        const existing = stmts.getMetaById.get(input.id)
        if (!existing) throw mailError('email_account_missing')
        if (
          existing.email !== account.email ||
          existing.username !== account.username ||
          existing.imap_host !== account.imap.host ||
          existing.imap_port !== account.imap.port ||
          Boolean(existing.imap_secure) !== account.imap.secure
        )
          throw mailError('email_account_identity_changed')
      }
      await verifyAccountCredentials(account, network, signal, deadlineAt)
      const identityKey = accountIdentityKey(account)
      if (input.id) {
        const id = await commitUpdate(input.id, account, identityKey, true, signal, deadlineAt)
        return { id }
      }
      const existing = stmts.getMetaByIdentity.get(identityKey)
      if (existing) {
        const id = await commitUpdate(existing.id, account, identityKey, false, signal, deadlineAt)
        return { id }
      }
      const newId = randomUUID()
      const sealed = await vault.seal(secretAad(newId), account.password)
      checkNotExpired(signal, deadlineAt)
      const emailSearch = normalizeEmailSearchKey(account.email)
      try {
        await runTransaction(
          () => {
            const currentStmts = ensureDatabase()
            const result = currentStmts.insert.run(
              newId,
              account.email,
              emailSearch,
              account.username,
              account.imap.host,
              account.imap.port,
              account.imap.secure ? 1 : 0,
              account.smtp.host,
              account.smtp.port,
              account.smtp.secure ? 1 : 0,
              identityKey,
              sealed.iv,
              sealed.tag,
              sealed.data,
              Date.now()
            )
            insertSearchGrams(currentStmts, Number(result.lastInsertRowid), emailSearch)
          },
          signal,
          deadlineAt
        )
        return { id: newId }
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        if (error?.code === 'connection_timeout') throw error
        // Handle concurrent insert of the exact same mailbox identity cleanly.
        const raced = ensureDatabase().getMetaByIdentity.get(identityKey)
        if (raced) {
          const id = await commitUpdate(raced.id, account, identityKey, false, signal, deadlineAt)
          return { id }
        }
        if (error?.code && String(error.code).startsWith('email_')) throw error
        throw mailError('email_storage_unavailable')
      }
    },
    async remove({ id }, signal, { deadlineAt } = {}) {
      checkNotExpired(signal, deadlineAt)
      assertAccountId(id)
      return withAccountLock(id, async () => {
        checkNotExpired(signal, deadlineAt)
        try {
          await runTransaction(
            () => {
              const stmts = ensureDatabase()
              const existing = stmts.getMetaById.get(id)
              if (!existing) return
              deleteSearchGrams(stmts, Number(existing.seq), existing.email_search)
              stmts.deleteById.run(id)
            },
            signal,
            deadlineAt
          )
        } catch (error) {
          if (signal?.aborted) throw signal.reason ?? error
          if (
            error?.code &&
            (String(error.code).startsWith('email_') || error.code === 'connection_timeout')
          )
            throw error
          throw mailError('email_storage_unavailable')
        }
      })
    },
    close() {
      if (database) {
        try {
          database.close()
        } catch {
          // Ignore close error on teardown.
        }
        database = undefined
        statements = undefined
      }
    },
  }
}
