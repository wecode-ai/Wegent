import { randomUUID } from 'node:crypto'
import { imapSession, smtpTransport, mailError } from './email-client.js'

const LEGACY_ACCOUNTS_KEY = 'accounts'
const INDEX_KEY = 'account-index'
const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/

function accountKey(id) {
  if (typeof id !== 'string' || !ACCOUNT_ID_PATTERN.test(id) || id === '.' || id.includes('..'))
    throw mailError('email_account_missing')
  return `account-${id}`
}

function publicAccount({ password: _password, ...metadata }) {
  return metadata
}

function accountIdentityKey(account) {
  return JSON.stringify([account.email, account.username, account.imap.host, account.imap.port])
}

function normalizeIndex(raw) {
  if (!raw) return { accounts: {}, byIdentity: {} }
  const parsed = JSON.parse(raw)
  if (parsed && typeof parsed.accounts === 'object' && typeof parsed.byIdentity === 'object') {
    return parsed
  }
  const accounts = parsed && typeof parsed === 'object' ? parsed : {}
  const byIdentity = {}
  for (const [id, entry] of Object.entries(accounts)) {
    if (entry && typeof entry === 'object') byIdentity[accountIdentityKey(entry)] = id
  }
  return { accounts, byIdentity }
}

export function createEmailAccounts(storage, network = { imapSession, smtpTransport }) {
  const accountQueues = new Map()
  let indexQueue = Promise.resolve()
  let migrationPromise

  // Strict lock ordering across all operations: accountQueue(id) -> indexQueue (never inverted).
  function withIndexLock(action) {
    const result = indexQueue.then(action)
    indexQueue = result.catch(() => {})
    return result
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

  async function readIndex() {
    return normalizeIndex(await storage.get(INDEX_KEY))
  }

  async function writeIndex(index) {
    await storage.set(INDEX_KEY, JSON.stringify(index))
  }

  async function readAccount(id) {
    const raw = await storage.get(accountKey(id))
    if (!raw) throw mailError('email_account_missing')
    return JSON.parse(raw)
  }

  function ensureMigrated() {
    migrationPromise ??= withIndexLock(async () => {
      const legacyRaw = await storage.get(LEGACY_ACCOUNTS_KEY)
      if (!legacyRaw) return
      const legacy = JSON.parse(legacyRaw)
      const index = await readIndex()
      for (const [id, record] of Object.entries(legacy)) {
        if (!record || typeof record !== 'object') continue
        const normalized = { ...record, id }
        const metadata = publicAccount(normalized)
        await storage.set(accountKey(id), JSON.stringify(normalized))
        index.accounts[id] = metadata
        index.byIdentity[accountIdentityKey(metadata)] = id
      }
      await writeIndex(index)
      await storage.delete(LEGACY_ACCOUNTS_KEY)
    }).catch(error => {
      migrationPromise = undefined
      throw error
    })
    return migrationPromise
  }

  async function updateExistingAccount(id, account, requireIdentityMatch, signal) {
    return withAccountLock(id, async () => {
      signal?.throwIfAborted()
      return withIndexLock(async () => {
        signal?.throwIfAborted()
        const index = await readIndex()
        const existing = Object.hasOwn(index.accounts, id) ? index.accounts[id] : null
        if (!existing) throw mailError('email_account_missing')
        const targetIdentity = accountIdentityKey(account)
        if (
          requireIdentityMatch &&
          (accountIdentityKey(existing) !== targetIdentity ||
            JSON.stringify(existing.imap) !== JSON.stringify(account.imap))
        )
          throw mailError('email_account_identity_changed')
        const normalized = { ...account, id }
        const metadata = publicAccount(normalized)
        await storage.set(accountKey(id), JSON.stringify(normalized))
        delete index.byIdentity[accountIdentityKey(existing)]
        index.accounts[id] = metadata
        index.byIdentity[targetIdentity] = id
        await writeIndex(index)
        return id
      })
    })
  }

  const get = async (id, signal) => {
    signal?.throwIfAborted()
    await ensureMigrated()
    signal?.throwIfAborted()
    return readAccount(id)
  }

  return {
    get,
    async use(id, action, signal) {
      signal?.throwIfAborted()
      await ensureMigrated()
      return withAccountLock(id, async () => {
        signal?.throwIfAborted()
        return action(await readAccount(id))
      })
    },
    async list(signal) {
      signal?.throwIfAborted()
      await ensureMigrated()
      signal?.throwIfAborted()
      const index = await readIndex()
      return Object.values(index.accounts)
    },
    async save(input, signal) {
      signal?.throwIfAborted()
      const account = validateAccount(input)
      await ensureMigrated()
      if (input.id) await readAccount(input.id)
      // Validate both protocols before replacing a working account.
      await network.imapSession(
        account,
        client => client.mailboxOpen('INBOX', { readOnly: true }),
        signal
      )
      signal?.throwIfAborted()
      const smtp = await network.smtpTransport(account, signal)
      const abortSmtp = () => smtp.close()
      signal?.addEventListener('abort', abortSmtp, { once: true })
      try {
        signal?.throwIfAborted()
        await smtp.verify()
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        throw mailError('email_smtp_failed')
      } finally {
        signal?.removeEventListener('abort', abortSmtp)
        smtp.close()
      }
      signal?.throwIfAborted()
      if (input.id) {
        const id = await updateExistingAccount(input.id, account, true, signal)
        return { id }
      }
      const targetIdentity = accountIdentityKey(account)
      const created = await withIndexLock(async () => {
        signal?.throwIfAborted()
        const index = await readIndex()
        const existingId = Object.hasOwn(index.byIdentity, targetIdentity)
          ? index.byIdentity[targetIdentity]
          : null
        if (existingId && Object.hasOwn(index.accounts, existingId)) {
          return { existingId }
        }
        const id = randomUUID()
        const normalized = { ...account, id }
        const metadata = publicAccount(normalized)
        await storage.set(accountKey(id), JSON.stringify(normalized))
        index.accounts[id] = metadata
        index.byIdentity[targetIdentity] = id
        await writeIndex(index)
        return { id }
      })
      if (created.existingId) {
        const id = await updateExistingAccount(created.existingId, account, false, signal)
        return { id }
      }
      return { id: created.id }
    },
    async remove({ id }, signal) {
      signal?.throwIfAborted()
      await ensureMigrated()
      accountKey(id)
      return withAccountLock(id, async () => {
        signal?.throwIfAborted()
        await withIndexLock(async () => {
          signal?.throwIfAborted()
          const index = await readIndex()
          const existing = Object.hasOwn(index.accounts, id) ? index.accounts[id] : null
          if (existing) {
            delete index.byIdentity[accountIdentityKey(existing)]
            delete index.accounts[id]
          }
          await storage.delete(accountKey(id))
          await writeIndex(index)
        })
      })
    },
  }
}

function validateAccount(input) {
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
