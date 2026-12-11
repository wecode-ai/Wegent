import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { imapSession, smtpTransport, mailError } from './email-client.js'
import { createMasterKeyVault } from './email-storage.js'
import {
  accountIdentityKey,
  normalizePageLimit,
  validateAccount,
  verifyAccountCredentials,
} from './email-accounts.js'

const DB_FILENAME = 'email-accounts.sqlite'
const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS email_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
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

function assertAccountId(id) {
  if (typeof id !== 'string' || !ACCOUNT_ID_PATTERN.test(id) || id === '.' || id.includes('..'))
    throw mailError('email_account_missing')
  return id
}

function encodeCursor(createdAt, id) {
  return Buffer.from(JSON.stringify([createdAt, id]), 'utf8').toString('base64url')
}

function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return null
  if (typeof cursor !== 'string' || cursor.length > 512)
    throw mailError('email_invalid_configuration')
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      !Number.isSafeInteger(parsed[0]) ||
      typeof parsed[1] !== 'string' ||
      !ACCOUNT_ID_PATTERN.test(parsed[1])
    )
      throw mailError('email_invalid_configuration')
    return { createdAt: parsed[0], id: parsed[1] }
  } catch (error) {
    if (error?.code === 'email_invalid_configuration') throw error
    throw mailError('email_invalid_configuration')
  }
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
 * with O(log n) lookups, keyset pagination, per-account serialization, and strict AbortSignal checks.
 */
export function createCloudEmailAccounts(rootDir, network = { imapSession, smtpTransport }) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw mailError('email_storage_unavailable')
  }
  const vault = createMasterKeyVault(rootDir)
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
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;')
    db.exec(SCHEMA_SQL)
    database = db
    statements = {
      getById: db.prepare('SELECT * FROM email_accounts WHERE id = ?'),
      getMetaById: db.prepare(
        `SELECT id, email, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure, identity_key, created_at
         FROM email_accounts WHERE id = ?`
      ),
      getMetaByIdentity: db.prepare(
        `SELECT id, email, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure, identity_key, created_at
         FROM email_accounts WHERE identity_key = ?`
      ),
      insert: db.prepare(
        `INSERT INTO email_accounts (
           id, email, username, imap_host, imap_port, imap_secure,
           smtp_host, smtp_port, smtp_secure, identity_key,
           secret_iv, secret_tag, secret_data, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),
      updateById: db.prepare(
        `UPDATE email_accounts
         SET email = ?, username = ?, imap_host = ?, imap_port = ?, imap_secure = ?,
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
      listFirstFiltered: db.prepare(
        `SELECT id, email, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure, created_at
         FROM email_accounts
         WHERE lower(email) LIKE ? ESCAPE '\\'
         ORDER BY created_at ASC, id ASC
         LIMIT ?`
      ),
      listAfterFiltered: db.prepare(
        `SELECT id, email, username, imap_host, imap_port, imap_secure,
                smtp_host, smtp_port, smtp_secure, created_at
         FROM email_accounts
         WHERE (created_at > ? OR (created_at = ? AND id > ?))
           AND lower(email) LIKE ? ESCAPE '\\'
         ORDER BY created_at ASC, id ASC
         LIMIT ?`
      ),
    }
    return statements
  }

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

  function runTransaction(fn, signal) {
    ensureDatabase()
    database.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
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

  async function listPage({ cursor, limit, query } = {}, signal) {
    signal?.throwIfAborted()
    const pageLimit = normalizePageLimit(limit)
    const parsedCursor = decodeCursor(cursor)
    const stmts = ensureDatabase()
    const trimmed = typeof query === 'string' ? query.trim().toLowerCase() : ''
    let rows
    if (trimmed) {
      const escaped = `%${trimmed.replace(/[\\%_]/g, '\\$&')}%`
      rows = parsedCursor
        ? stmts.listAfterFiltered.all(
            parsedCursor.createdAt,
            parsedCursor.createdAt,
            parsedCursor.id,
            escaped,
            pageLimit + 1
          )
        : stmts.listFirstFiltered.all(escaped, pageLimit + 1)
    } else {
      rows = parsedCursor
        ? stmts.listAfter.all(
            parsedCursor.createdAt,
            parsedCursor.createdAt,
            parsedCursor.id,
            pageLimit + 1
          )
        : stmts.listFirst.all(pageLimit + 1)
    }
    signal?.throwIfAborted()
    const hasMore = rows.length > pageLimit
    const pageRows = hasMore ? rows.slice(0, pageLimit) : rows
    const nextCursor = hasMore
      ? encodeCursor(pageRows.at(-1).created_at, pageRows.at(-1).id)
      : undefined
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

  async function commitUpdate(id, account, identityKey, requireIdentityMatch, signal) {
    return withAccountLock(id, async () => {
      signal?.throwIfAborted()
      const sealed = await vault.seal(secretAad(id), account.password)
      signal?.throwIfAborted()
      try {
        return runTransaction(() => {
          signal?.throwIfAborted()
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
        }, signal)
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        if (error?.code && String(error.code).startsWith('email_')) throw error
        throw mailError('email_storage_unavailable')
      }
    })
  }

  return {
    get,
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
    async save(input, signal) {
      signal?.throwIfAborted()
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
      await verifyAccountCredentials(account, network, signal)
      const identityKey = accountIdentityKey(account)
      if (input.id) {
        const id = await commitUpdate(input.id, account, identityKey, true, signal)
        return { id }
      }
      const existing = stmts.getMetaByIdentity.get(identityKey)
      if (existing) {
        const id = await commitUpdate(existing.id, account, identityKey, false, signal)
        return { id }
      }
      const newId = randomUUID()
      const sealed = await vault.seal(secretAad(newId), account.password)
      signal?.throwIfAborted()
      try {
        runTransaction(() => {
          signal?.throwIfAborted()
          ensureDatabase().insert.run(
            newId,
            account.email,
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
        }, signal)
        return { id: newId }
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        // Handle concurrent insert of the exact same mailbox identity cleanly.
        const raced = ensureDatabase().getMetaByIdentity.get(identityKey)
        if (raced) {
          const id = await commitUpdate(raced.id, account, identityKey, false, signal)
          return { id }
        }
        if (error?.code && String(error.code).startsWith('email_')) throw error
        throw mailError('email_storage_unavailable')
      }
    },
    async remove({ id }, signal) {
      signal?.throwIfAborted()
      assertAccountId(id)
      return withAccountLock(id, async () => {
        signal?.throwIfAborted()
        try {
          runTransaction(() => {
            signal?.throwIfAborted()
            ensureDatabase().deleteById.run(id)
          }, signal)
        } catch (error) {
          if (signal?.aborted) throw signal.reason ?? error
          if (error?.code && String(error.code).startsWith('email_')) throw error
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
