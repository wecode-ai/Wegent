// SPDX-License-Identifier: Apache-2.0
import { DatabaseSync } from 'node:sqlite'
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const hash = (value) => createHash('sha256').update(value).digest()
export function sessionStore(
  site,
  client,
  request,
  directory = join(homedir(), '.wegent-capsule'),
) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(
    join(directory, hash(site + ' ' + client).toString('hex') + '.sqlite'),
  )
  db.exec(
    'CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, data BLOB, until INTEGER); CREATE INDEX IF NOT EXISTS expiry ON sessions(until)',
  )
  const read = db.prepare('SELECT data FROM sessions WHERE id=? AND until>?')
  const write = db.prepare('INSERT OR REPLACE INTO sessions VALUES (?,?,?)')
  const remove = db.prepare('DELETE FROM sessions WHERE id=?')
  const cleanup = db.prepare(
    'DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE until<=? ORDER BY until LIMIT 16)',
  )
  const pending = new Map()
  const key = (id) => hash('lookup ' + id).toString('hex')
  // Only the browser holds the random secret needed to decrypt this session.
  function set(id, value) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', hash(id), iv)
    const bytes = Buffer.concat([
      iv,
      cipher.update(JSON.stringify(value)),
      cipher.final(),
      cipher.getAuthTag(),
    ])
    cleanup.run(Date.now())
    write.run(key(id), bytes, value.until)
  }
  function get(id) {
    if (!id) return
    const data = read.get(key(id), Date.now())?.data
    if (!data) return
    const cipher = createDecipheriv('aes-256-gcm', hash(id), data.slice(0, 12))
    cipher.setAuthTag(data.slice(-16))
    return JSON.parse(
      Buffer.concat([cipher.update(data.slice(12, -16)), cipher.final()]).toString(),
    )
  }
  async function refresh(id, session) {
    const response = await request('/token', {
      grant_type: 'refresh_token',
      refresh_token: session.tokens.refresh_token,
    })
    if (!response.ok) {
      if (response.status === 400 && (await response.json()).error === 'invalid_grant') {
        remove.run(key(id))
        return
      }
      throw Error('Refresh unavailable')
    }
    const tokens = await response.json()
    if (!get(id)) return
    const updated = {
      ...session,
      tokens,
      accessUntil: Date.now() + tokens.expires_in * 1000,
    }
    set(id, updated)
    return updated
  }
  return {
    get,
    set,
    delete: (id) => remove.run(key(id)),
    close: () => db.close(),
    async active(id) {
      const session = get(id)
      if (!session?.tokens || session.accessUntil > Date.now() + 15000) return session
      if (!pending.has(id))
        pending.set(
          id,
          refresh(id, session).finally(() => pending.delete(id)),
        )
      return pending.get(id)
    },
  }
}
