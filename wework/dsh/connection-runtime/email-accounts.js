import { randomUUID } from 'node:crypto'
import { imapSession, smtpTransport, mailError } from './email-client.js'

export const DEFAULT_ACCOUNT_PAGE_LIMIT = 50
export const MAX_ACCOUNT_PAGE_LIMIT = 100

export function publicAccount({ password: _password, ...metadata }) {
  return metadata
}

export function accountIdentityKey(account) {
  return JSON.stringify([account.email, account.username, account.imap.host, account.imap.port])
}

export function normalizePageLimit(limit) {
  if (limit === undefined || limit === null) return DEFAULT_ACCOUNT_PAGE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_ACCOUNT_PAGE_LIMIT)
    throw mailError('email_invalid_configuration')
  return limit
}

export async function verifyAccountCredentials(account, network, signal) {
  signal?.throwIfAborted()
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

/**
 * Desktop account store backed by Electron `weworkSecureStorage`.
 * Preserves the single `accounts` storage key so desktop rollbacks remain readable.
 */
export function createEmailAccounts(storage, network = { imapSession, smtpTransport }) {
  let pending = Promise.resolve()
  const read = async () => JSON.parse((await storage.get('accounts')) || '{}')
  const mutate = (action, signal) => {
    const result = pending.then(async () => {
      signal?.throwIfAborted()
      const accounts = await read()
      signal?.throwIfAborted()
      const value = await action(accounts)
      signal?.throwIfAborted()
      await storage.set('accounts', JSON.stringify(accounts))
      return value
    })
    pending = result.catch(() => {})
    return result
  }
  const get = async (id, signal) => {
    signal?.throwIfAborted()
    const accounts = await read()
    signal?.throwIfAborted()
    const account = Object.hasOwn(accounts, id) ? accounts[id] : null
    if (!account) throw mailError('email_account_missing')
    return account
  }
  const list = async signal => {
    signal?.throwIfAborted()
    const accounts = await read()
    signal?.throwIfAborted()
    return Object.values(accounts).map(publicAccount)
  }
  return {
    get,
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
      const pageLimit = normalizePageLimit(limit)
      const all = (await list(signal)).sort((a, b) => a.id.localeCompare(b.id))
      const needle = typeof query === 'string' ? query.toLowerCase() : ''
      const filtered = needle
        ? all.filter(account => account.email.toLowerCase().includes(needle))
        : all
      const startIndex = cursor ? filtered.findIndex(account => account.id > cursor) : 0
      const slice = startIndex === -1 ? [] : filtered.slice(startIndex, startIndex + pageLimit + 1)
      const hasMore = slice.length > pageLimit
      const items = hasMore ? slice.slice(0, pageLimit) : slice
      const nextCursor = hasMore ? items.at(-1).id : undefined
      return { items, hasMore, ...(nextCursor ? { nextCursor } : {}) }
    },
    async save(input, signal) {
      signal?.throwIfAborted()
      const account = validateAccount(input)
      if (input.id) await get(input.id, signal)
      await verifyAccountCredentials(account, network, signal)
      const id = await mutate(accounts => {
        if (input.id && !accounts[input.id]) throw mailError('email_account_missing')
        if (
          input.id &&
          (accounts[input.id].email !== account.email ||
            accounts[input.id].username !== account.username ||
            JSON.stringify(accounts[input.id].imap) !== JSON.stringify(account.imap))
        )
          throw mailError('email_account_identity_changed')
        const existing = Object.values(accounts).find(
          value =>
            value.email === account.email &&
            value.username === account.username &&
            value.imap.host === account.imap.host &&
            value.imap.port === account.imap.port
        )
        const id = input.id ?? existing?.id ?? randomUUID()
        accounts[id] = { ...account, id }
        return id
      }, signal)
      return { id }
    },
    remove({ id }, signal) {
      signal?.throwIfAborted()
      return mutate(accounts => {
        delete accounts[id]
      }, signal)
    },
  }
}
