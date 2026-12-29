import type { AccountCursor, AccountPage } from '../shared/browser-passwords.js'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { systemSecretProtection, type SecretProtection } from './secret-protection.js'
import {
  passwordOrigin,
  type Login,
  type PasswordPreferences,
  type SavedAccount,
} from '../shared/browser-passwords.js'

type Row = { id: string; origin: string; login: string; secret: string; revision: string }
export class DuplicateAccount extends Error {}
export class StaleAccount extends Error {}

function validate({ username, password }: Login) {
  if (
    typeof username !== 'string' ||
    !username.trim() ||
    username.length > 1024 ||
    typeof password !== 'string' ||
    !password ||
    password.length > 8192
  )
    throw new Error('Invalid login')
}

// Only the keyed index is deterministic. Each encrypted field is bound to its account and site.
export class BrowserPasswordStore {
  private readonly db: DatabaseSync
  private clearGeneration = 0
  private indexKey?: Promise<Buffer>
  constructor(
    directory: string,
    private readonly profile: string,
    private readonly protection: SecretProtection = systemSecretProtection
  ) {
    const db = new DatabaseSync(join(directory, 'browser-passwords.sqlite'), { timeout: 250 })
    try {
      db.exec(`PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS preferences(profile TEXT PRIMARY KEY, save INTEGER NOT NULL DEFAULT 1, fill INTEGER NOT NULL DEFAULT 1, key TEXT);
        CREATE TABLE IF NOT EXISTS excluded(profile TEXT NOT NULL, origin TEXT NOT NULL, PRIMARY KEY(profile,origin));
        CREATE TABLE IF NOT EXISTS credentials(
          profile TEXT NOT NULL, origin TEXT NOT NULL, id TEXT NOT NULL, account TEXT NOT NULL,
          login TEXT NOT NULL, secret TEXT NOT NULL, revision TEXT NOT NULL, created INTEGER NOT NULL,
          updated INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(profile,id), UNIQUE(profile,origin,account));
        CREATE INDEX IF NOT EXISTS site_accounts ON credentials(profile,origin,used DESC,id DESC);
        CREATE INDEX IF NOT EXISTS listed_accounts ON credentials(profile,origin,id);
      `)
      db.prepare('INSERT OR IGNORE INTO preferences(profile) VALUES(?)').run(profile)
      this.db = db
    } catch (error) {
      db.close()
      throw error
    }
  }

  close() {
    this.db.close()
    this.indexKey = undefined
  }

  preferences(): PasswordPreferences {
    const row = this.db
      .prepare('SELECT save,fill FROM preferences WHERE profile=?')
      .get(this.profile)!
    return { save: !!row.save, fill: !!row.fill }
  }
  configure(prefs: PasswordPreferences) {
    if (typeof prefs.save !== 'boolean' || typeof prefs.fill !== 'boolean')
      throw new Error('Invalid preference')
    this.db
      .prepare('UPDATE preferences SET save=?,fill=? WHERE profile=?')
      .run(+prefs.save, +prefs.fill, this.profile)
  }
  exclude(origin: string, exclude: boolean) {
    this.db
      .prepare(
        exclude
          ? 'INSERT OR IGNORE INTO excluded VALUES(?,?)'
          : 'DELETE FROM excluded WHERE profile=? AND origin=?'
      )
      .run(this.profile, passwordOrigin(origin))
  }
  canSave(origin: string) {
    return (
      this.preferences().save &&
      !this.db
        .prepare('SELECT 1 FROM excluded WHERE profile=? AND origin=?')
        .get(this.profile, origin)
    )
  }
  excluded(after = '') {
    const sites = this.db
      .prepare('SELECT origin FROM excluded WHERE profile=? AND origin>? ORDER BY origin LIMIT 21')
      .all(this.profile, after)
      .map(row => String(row.origin))
    const next = sites.length > 20 ? sites[19] : undefined
    return { sites: sites.slice(0, 20), next, paged: !!after }
  }
  remove(id: string, expected: string) {
    const { origin, revision } = this.row(id)
    if (revision !== expected) throw new StaleAccount()
    if (
      !this.db.prepare('DELETE FROM credentials WHERE profile=? AND id=?').run(this.profile, id)
        .changes
    )
      throw new StaleAccount()
    return origin
  }
  clear() {
    this.db.prepare('DELETE FROM credentials WHERE profile=?').run(this.profile)
    this.clearGeneration++
  }
  used(id: string) {
    this.db
      .prepare('UPDATE credentials SET used=? WHERE profile=? AND id=?')
      .run(Date.now(), this.profile, id)
  }

  private async loadKey() {
    const read = () =>
      this.db.prepare('SELECT key FROM preferences WHERE profile=?').get(this.profile)?.key
    let value = read()
    if (value === null) {
      const key = randomBytes(32)
      const encrypted = await this.protection.encrypt(key.toString('base64'))
      if (
        this.db
          .prepare('UPDATE preferences SET key=? WHERE profile=? AND key IS NULL')
          .run(encrypted, this.profile).changes
      )
        return key
      value = read()
    }
    if (typeof value !== 'string') throw new Error('Missing index key')
    const key = Buffer.from((await this.protection.decrypt(value)).result, 'base64')
    if (key.length !== 32) throw new Error('Invalid index key')
    return key
  }
  private async index(origin: string, username: string) {
    this.indexKey ??= this.loadKey().catch(error => {
      this.indexKey = undefined
      throw error
    })
    return createHmac('sha256', await this.indexKey)
      .update(JSON.stringify([origin, username]))
      .digest('hex')
  }
  private async unseal(row: Row, field: 'login' | 'secret'): Promise<string> {
    const [profile, origin, id, kind, value] = JSON.parse(
      (await this.protection.decrypt(row[field])).result
    )
    if (
      profile !== this.profile ||
      origin !== row.origin ||
      id !== row.id ||
      kind !== field ||
      typeof value !== 'string'
    )
      throw new Error('Invalid login binding')
    return value
  }
  private row(id: string) {
    const row = this.db
      .prepare('SELECT * FROM credentials WHERE profile=? AND id=?')
      .get(this.profile, id) as Row | undefined
    if (!row) throw new StaleAccount()
    return row
  }
  async accounts(
    origin?: string,
    after?: AccountCursor,
    search = '',
    valid = () => true
  ): Promise<AccountPage> {
    const limit = 20
    const needle = search.trim().toLowerCase()
    const accounts: SavedAccount[] = []
    const query = origin
      ? this.db.prepare(
          'SELECT id,origin,login,revision,used FROM credentials WHERE profile=? AND origin=? AND (used,id)<(?,?) ORDER BY used DESC,id DESC LIMIT 21'
        )
      : this.db.prepare(
          'SELECT id,origin,login,revision,used FROM credentials WHERE profile=? AND (origin,id)>(?,?) ORDER BY origin,id LIMIT 21'
        )
    let cursor = after
    while (valid()) {
      const rows = (origin
        ? query.all(this.profile, origin, cursor?.used ?? Number.MAX_SAFE_INTEGER, cursor?.id ?? '')
        : query.all(this.profile, cursor?.origin ?? '', cursor?.id ?? '')) as unknown as (Row & {
        used: number
      })[]
      for (const row of rows) {
        if (!valid()) throw new StaleAccount()
        if (accounts.length === limit) return { accounts, next: cursor }
        const username = await this.unseal(row, 'login')
        cursor = { id: row.id, origin: row.origin, used: row.used }
        if (
          !needle ||
          row.origin.toLowerCase().includes(needle) ||
          username.toLowerCase().includes(needle)
        )
          accounts.push({ id: row.id, revision: row.revision, origin: row.origin, username })
      }
      if (rows.length <= limit) return { accounts }
    }
    throw new StaleAccount()
  }
  async login(id: string, origin?: string, expected?: string) {
    const row = this.row(id)
    if (expected && expected !== row.revision) throw new StaleAccount()
    if (origin !== undefined && row.origin !== origin) throw new StaleAccount()
    const username = await this.unseal(row, 'login')
    const password = await this.unseal(row, 'secret')
    if (this.row(id).revision !== row.revision) throw new StaleAccount()
    return { username, password }
  }
  async match(origin: string, login: Login) {
    validate(login)
    const hash = await this.index(origin, login.username)
    const row = this.db
      .prepare('SELECT * FROM credentials WHERE profile=? AND origin=? AND account=?')
      .get(this.profile, origin, hash) as Row | undefined
    if (!row) return undefined
    return {
      id: row.id,
      revision: row.revision,
      same: (await this.unseal(row, 'secret')) === login.password,
    }
  }
  async write(
    site: string,
    login: Login,
    existing?: string,
    expected?: string,
    valid = () => true
  ) {
    validate(login)
    const generation = this.clearGeneration
    const origin = passwordOrigin(site)
    const id = existing ?? randomUUID()
    const revision = existing ? this.row(id).revision : undefined
    if (revision !== expected) throw new StaleAccount()
    const hash = await this.index(origin, login.username)
    const seal = (kind: string, value: string) =>
      this.protection.encrypt(JSON.stringify([this.profile, origin, id, kind, value]))
    const name = await seal('login', login.username)
    const secret = await seal('secret', login.password)
    if (generation !== this.clearGeneration || !valid()) throw new StaleAccount()
    const now = Date.now()
    const next = randomUUID()
    const result = revision
      ? this.db
          .prepare(
            'UPDATE OR IGNORE credentials SET account=?,login=?,secret=?,revision=?,updated=? WHERE profile=? AND origin=? AND id=? AND revision=?'
          )
          .run(hash, name, secret, next, now, this.profile, origin, id, revision)
      : this.db
          .prepare(
            'INSERT OR IGNORE INTO credentials(profile,origin,id,account,login,secret,revision,created,updated) VALUES(?,?,?,?,?,?,?,?,?)'
          )
          .run(this.profile, origin, id, hash, name, secret, next, now, now)
    if (!result.changes) {
      if (revision && this.row(id).revision !== revision) throw new StaleAccount()
      throw new DuplicateAccount()
    }
    return id
  }
}
