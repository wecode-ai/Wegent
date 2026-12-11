import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { imapSession, smtpTransport, mailError } from './email-client.js'
import { createMasterKeyVault } from './email-storage.js'
import {
  accountIdentityKey,
  checkNotExpired,
  normalizeEmailSearchKey,
  normalizeLookupIds,
  normalizePageLimit,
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
  id TEXT PRIMARY KEY,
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
`

const SEARCH_SCHEMA_SQL = `
CREATE INDEX IF NOT EXISTS idx_email_accounts_email_search
  ON email_accounts (email_search ASC, id ASC);
CREATE VIRTUAL TABLE IF NOT EXISTS email_accounts_fts USING fts5(
  email_search,
  content='email_accounts',
  content_rowid='rowid',
  tokenize='trigram case_sensitive 1'
);
CREATE TRIGGER IF NOT EXISTS email_accounts_fts_ai AFTER INSERT ON email_accounts BEGIN
  INSERT INTO email_accounts_fts(rowid, email_search) VALUES (new.rowid, new.email_search);
END;
CREATE TRIGGER IF NOT EXISTS email_accounts_fts_ad AFTER DELETE ON email_accounts BEGIN
  INSERT INTO email_accounts_fts(email_accounts_fts, rowid, email_search)
  VALUES ('delete', old.rowid, old.email_search);
END;
CREATE TRIGGER IF NOT EXISTS email_accounts_fts_au AFTER UPDATE ON email_accounts BEGIN
  INSERT INTO email_accounts_fts(email_accounts_fts, rowid, email_search)
  VALUES ('delete', old.rowid, old.email_search);
  INSERT INTO email_accounts_fts(rowid, email_search) VALUES (new.rowid, new.email_search);
END;
`

function assertAccountId(id) {
  if (typeof id !== 'string' || !ACCOUNT_ID_PATTERN.test(id) || id === '.' || id.includes('..'))
    throw mailError('email_account_missing')
  return id
}

function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeCursor(cursor, expectedKind) {
  if (cursor === undefined || cursor === null || cursor === '') return null
  if (typeof cursor !== 'string' || cursor.length > 512)
    throw mailError('email_invalid_configuration')
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (!Array.isArray(parsed) || parsed[0] !== expectedKind)
      throw mailError('email_invalid_configuration')
    if (expectedKind === 'o') {
      if (
        parsed.length !== 3 ||
        !Number.isSafeInteger(parsed[1]) ||
        typeof parsed[2] !== 'string' ||
        !ACCOUNT_ID_PATTERN.test(parsed[2])
      )
        throw mailError('email_invalid_configuration')
      return { createdAt: parsed[1], id: parsed[2] }
    }
    if (expectedKind === 'f') {
      if (parsed.length !== 2 || !Number.isSafeInteger(parsed[1]) || parsed[1] < 0)
        throw mailError('email_invalid_configuration')
      return { rowid: parsed[1] }
    }
    if (expectedKind === 'p') {
      if (
        parsed.length !== 3 ||
        typeof parsed[1] !== 'string' ||
        typeof parsed[2] !== 'string' ||
        !ACCOUNT_ID_PATTERN.test(parsed[2])
      )
        throw mailError('email_invalid_configuration')
      return { emailSearch: parsed[1], id: parsed[2] }
    }
    throw mailError('email_invalid_configuration')
  } catch (error) {
    if (error?.code === 'email_invalid_configuration') throw error
    throw mailError('email_invalid_configuration')
  }
}

function prefixUpperBound(prefix) {
  const codePoints = Array.from(prefix, char => char.codePointAt(0))
  for (let i = codePoints.length - 1; i >= 0; i--) {
    let next = codePoints[i] + 1
    if (next === 0xd800) next = 0xe000
    if (next <= 0x10ffff) {
      return String.fromCodePoint(...codePoints.slice(0, i), next)
    }
  }
  return null
}

function ftsPhraseQuery(normalized) {
  return `"${normalized.replace(/"/g, '""')}"`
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
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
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
 * Single-account writes commit metadata and encrypted secret in one atomic SQLite transaction,
 * with non-blocking async lock retry + independent monotonic deadline checks before COMMIT,
 * O(log n) lookups, indexed Unicode search (FTS5 trigram + B-tree prefix), and keyset pagination.
 */
export function createCloudEmailAccounts(rootDir, network = { imapSession, smtpTransport }) {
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
    const columns = db.prepare('PRAGMA table_info(email_accounts)').all()
    const hasEmailSearch = columns.some(column => column.name === 'email_search')
    let needsSearchBackfill = false
    if (!hasEmailSearch) {
      db.exec("ALTER TABLE email_accounts ADD COLUMN email_search TEXT NOT NULL DEFAULT ''")
      needsSearchBackfill = true
    }
    const ftsExists = Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'email_accounts_fts'")
        .get()
    )
    db.exec(SEARCH_SCHEMA_SQL)
    if (needsSearchBackfill) {
      const backfillSelect = db.prepare(
        "SELECT id, email FROM email_accounts WHERE email_search = ''"
      )
      const backfillUpdate = db.prepare('UPDATE email_accounts SET email_search = ? WHERE id = ?')
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const row of backfillSelect.all()) {
          backfillUpdate.run(normalizeEmailSearchKey(row.email), row.id)
        }
        db.exec('COMMIT')
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // Ignore rollback error if SQLite already rolled back.
        }
        throw error
      }
    }
    if (!ftsExists || needsSearchBackfill) {
      db.exec("INSERT INTO email_accounts_fts(email_accounts_fts) VALUES('rebuild')")
    }
    database = db
    statements = {
      hasAnyRow: db.prepare('SELECT 1 FROM email_accounts LIMIT 1'),
      getById: db.prepare('SELECT * FROM email_accounts WHERE id = ?'),
      getMetaById: db.prepare(
        `SELECT id, email, email_search, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure, identity_key, created_at
         FROM email_accounts WHERE id = ?`
      ),
      getMetaByIdentity: db.prepare(
        `SELECT id, email, email_search, username, imap_host, imap_port, imap_secure,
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
         WHERE (created_at > ? OR (created_at = ? AND id > ?))
         ORDER BY created_at ASC, id ASC
         LIMIT ?`
      ),
      searchFts: db.prepare(
        `SELECT a.rowid AS rowid, a.id, a.email, a.username,
                a.imap_host, a.imap_port, a.imap_secure,
                a.smtp_host, a.smtp_port, a.smtp_secure
         FROM email_accounts_fts f
         JOIN email_accounts a ON a.rowid = f.rowid
         WHERE email_accounts_fts MATCH ? AND f.rowid > ?
         ORDER BY f.rowid ASC
         LIMIT ?`
      ),
      searchPrefixBoundedFirst: db.prepare(
        `SELECT id, email, email_search, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure
         FROM email_accounts
         WHERE email_search >= ? AND email_search < ?
         ORDER BY email_search ASC, id ASC
         LIMIT ?`
      ),
      searchPrefixBoundedAfter: db.prepare(
        `SELECT id, email, email_search, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure
         FROM email_accounts
         WHERE email_search >= ? AND email_search < ?
           AND (email_search > ? OR (email_search = ? AND id > ?))
         ORDER BY email_search ASC, id ASC
         LIMIT ?`
      ),
      searchPrefixUnboundedFirst: db.prepare(
        `SELECT id, email, email_search, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure
         FROM email_accounts
         WHERE email_search >= ?
         ORDER BY email_search ASC, id ASC
         LIMIT ?`
      ),
      searchPrefixUnboundedAfter: db.prepare(
        `SELECT id, email, email_search, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure
         FROM email_accounts
         WHERE email_search >= ?
           AND (email_search > ? OR (email_search = ? AND id > ?))
         ORDER BY email_search ASC, id ASC
         LIMIT ?`
      ),
    }
    return statements
  }

  function hasStoredAccounts() {
    return Boolean(ensureDatabase().hasAnyRow.get())
  }

  const vault = createMasterKeyVault(rootDir, { hasExistingCiphertext: hasStoredAccounts })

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

  async function lookupByIds(ids, signal) {
    signal?.throwIfAborted()
    const normalized = normalizeLookupIds(ids)
    if (!normalized.length) return []
    const stmts = ensureDatabase()
    const items = []
    for (const id of normalized) {
      signal?.throwIfAborted()
      const row = stmts.getMetaById.get(id)
      if (row) items.push(rowToMetadata(row))
    }
    return items
  }

  async function listPage({ cursor, limit, query } = {}, signal) {
    signal?.throwIfAborted()
    const pageLimit = normalizePageLimit(limit)
    const stmts = ensureDatabase()
    const needle = normalizeEmailSearchKey(query)
    let rows
    let nextCursor
    if (!needle) {
      const parsed = decodeCursor(cursor, 'o')
      rows = parsed
        ? stmts.listAfter.all(parsed.createdAt, parsed.createdAt, parsed.id, pageLimit + 1)
        : stmts.listFirst.all(pageLimit + 1)
      signal?.throwIfAborted()
      const hasMore = rows.length > pageLimit
      const pageRows = hasMore ? rows.slice(0, pageLimit) : rows
      if (hasMore) nextCursor = encodeCursor(['o', pageRows.at(-1).created_at, pageRows.at(-1).id])
      return {
        items: pageRows.map(rowToMetadata),
        hasMore,
        ...(nextCursor ? { nextCursor } : {}),
      }
    }
    if (needle.length >= 3) {
      const parsed = decodeCursor(cursor, 'f')
      rows = stmts.searchFts.all(ftsPhraseQuery(needle), parsed?.rowid ?? 0, pageLimit + 1)
      signal?.throwIfAborted()
      const hasMore = rows.length > pageLimit
      const pageRows = hasMore ? rows.slice(0, pageLimit) : rows
      if (hasMore) nextCursor = encodeCursor(['f', Number(pageRows.at(-1).rowid)])
      return {
        items: pageRows.map(rowToMetadata),
        hasMore,
        ...(nextCursor ? { nextCursor } : {}),
      }
    }
    const parsed = decodeCursor(cursor, 'p')
    const upper = prefixUpperBound(needle)
    if (upper !== null) {
      rows = parsed
        ? stmts.searchPrefixBoundedAfter.all(
            needle,
            upper,
            parsed.emailSearch,
            parsed.emailSearch,
            parsed.id,
            pageLimit + 1
          )
        : stmts.searchPrefixBoundedFirst.all(needle, upper, pageLimit + 1)
    } else {
      rows = parsed
        ? stmts.searchPrefixUnboundedAfter.all(
            needle,
            parsed.emailSearch,
            parsed.emailSearch,
            parsed.id,
            pageLimit + 1
          )
        : stmts.searchPrefixUnboundedFirst.all(needle, pageLimit + 1)
    }
    signal?.throwIfAborted()
    const hasMore = rows.length > pageLimit
    const pageRows = hasMore ? rows.slice(0, pageLimit) : rows
    if (hasMore) nextCursor = encodeCursor(['p', pageRows.at(-1).email_search, pageRows.at(-1).id])
    return {
      items: pageRows.map(rowToMetadata),
      hasMore,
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
            ensureDatabase().insert.run(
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
              ensureDatabase().deleteById.run(id)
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
