import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
  SITE_PERMISSIONS,
  DEFAULT_BROWSER_DISPLAY,
  isRestrictedSchemeUrl,
  siteAccessOrigin,
  siteOrigin,
  type SitePermission,
  type SiteDecision,
  type BrowserExtensionInfo,
  type BrowserBookmark,
  type BrowserImportItem,
  type BrowserDisplayOptions,
  type BrowserRule,
} from '../shared/browser-profile.js'
import {
  bookmarkShortTermFields,
  libraryRows,
  syncLibraryShortTerms,
} from './browser-library-search.js'
import { writeBrowserStore, runBrowserStorageTask } from './browser-storage-task.js'
import { isHistoryRecordableUrl } from './browser-history-store.js'

function normalizedOrigin(value: string) {
  if (value === '*') return value
  const origin = siteOrigin(value)
  if (!origin) throw new Error('Choose a valid website.')
  return origin
}

type RuleMap = Map<string, Map<SitePermission, SiteDecision>>
type ActiveGrant = Pick<BrowserRule, 'origin' | 'permission'> & { revoke: () => void }

function effectiveRule(rules: RuleMap, origin: string, permission: SitePermission) {
  return rules.get(origin)?.get(permission) ?? rules.get('*')?.get(permission) ?? 'inherit'
}

/** Lazy, indexed storage. A failed browser database must never block the workbench startup. */
export class BrowserProfileStore {
  private database?: DatabaseSync
  private ruleQuery?: StatementSync
  private readonly decisions = new Map<string, Map<SitePermission, SiteDecision>>()
  private wildcardDecisions?: Map<SitePermission, SiteDecision>
  private revision = 0
  private preferences?: BrowserDisplayOptions

  constructor(
    private readonly directory: string,
    private readonly onRulesChanged?: () => void
  ) {}

  private db() {
    if (this.database) return this.database
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(join(this.directory, 'browser-profile.sqlite'), { timeout: 5000 })
    try {
      db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS permissions(
          origin TEXT NOT NULL, permission TEXT NOT NULL, decision TEXT NOT NULL, updated INTEGER NOT NULL,
          PRIMARY KEY(origin,permission));
        CREATE INDEX IF NOT EXISTS settings_by_time ON permissions(updated);
        CREATE TABLE IF NOT EXISTS bookmarks(
          id TEXT PRIMARY KEY,title TEXT NOT NULL, url TEXT NOT NULL UNIQUE,folder TEXT NOT NULL, updated INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS bookmarks_by_date_desc ON bookmarks(updated DESC, id DESC);
        CREATE TABLE IF NOT EXISTS extensions(key TEXT PRIMARY KEY,metadata TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS display(id INTEGER PRIMARY KEY,fullUrl INTEGER,deviceToolbar INTEGER,bookmarks TEXT,memoryLimit INTEGER,recordHistory INTEGER);`)
      this.database = db
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  get version() {
    return this.revision
  }

  private invalidateGrants() {
    this.revision++
    this.onRulesChanged?.()
  }

  private rulesFor(origins: Iterable<string>) {
    const result = new Map<string, Map<SitePermission, SiteDecision>>()
    const missing: string[] = []
    for (const origin of origins) {
      if (result.has(origin)) continue
      const cached = origin === '*' ? this.wildcardDecisions : this.decisions.get(origin)
      if (!cached) {
        missing.push(origin)
      } else if (origin !== '*') {
        // Refresh LRU order on cache hit.
        this.decisions.delete(origin)
        this.decisions.set(origin, cached)
      }
      result.set(origin, cached ?? new Map())
    }
    if (!missing.length) return result
    this.ruleQuery ??= this.db().prepare(
      'SELECT origin,permission,decision FROM permissions WHERE origin IN (SELECT value FROM json_each(?))'
    )
    const rows = this.ruleQuery.all(JSON.stringify(missing)) as unknown as BrowserRule[]
    for (const { origin, permission, decision } of rows) {
      result
        .get(origin)
        ?.set(permission, ['allow', 'ask', 'block'].includes(decision) ? decision : 'block')
    }
    for (const origin of missing) {
      const entry = result.get(origin)!
      if (origin === '*') {
        this.wildcardDecisions = entry
        continue
      }
      if (this.decisions.size >= 512) {
        const first = this.decisions.keys().next().value
        if (first !== undefined) this.decisions.delete(first)
      }
      this.decisions.set(origin, entry)
    }
    return result
  }

  rule(origin: string, permission: SitePermission): SiteDecision {
    const wildcard = this.wildcardDecisions
    const cached = origin === '*' ? wildcard : this.decisions.get(origin)
    if (cached && wildcard) {
      if (origin !== '*') {
        this.decisions.delete(origin)
        this.decisions.set(origin, cached)
      }
      return cached.get(permission) ?? wildcard.get(permission) ?? 'inherit'
    }
    const rules = this.rulesFor([origin, '*'])
    return effectiveRule(rules, origin, permission)
  }

  allowsDownloadFrom(origins: ReadonlySet<string>) {
    if (!origins.size) return true
    const rules = this.rulesFor(['*', ...origins])
    for (const origin of origins) {
      for (const permission of ['browse', 'download'] as const) {
        const decision = effectiveRule(rules, origin, permission)
        if (decision === 'ask' || decision === 'block') return false
      }
    }
    return true
  }

  readable<T>(items: T[], url: (item: T) => string, includeLocal = false) {
    if (!items.length) return []
    const urls = items.map(item => url(item))
    const origins = urls.map(value => siteAccessOrigin(value))
    const rules = this.rulesFor(['*', ...origins.filter((origin): origin is string => !!origin)])
    const fallback = rules.get('*')?.get('browse')
    return items.filter((_item, index) => {
      const origin = origins[index]
      if (!origin) {
        const raw = urls[index]
        if (isRestrictedSchemeUrl(raw) || !includeLocal) return false
        if (!raw || raw === 'about:blank') return true
        return fallback !== 'ask' && fallback !== 'block'
      }
      const decision = rules.get(origin)?.get('browse') ?? fallback
      return decision !== 'ask' && decision !== 'block'
    })
  }

  listRules(origin: string) {
    const scope = normalizedOrigin(origin)
    const data = this.db()
      .prepare('SELECT origin,permission,decision FROM permissions WHERE origin=? OR origin=?')
      .all(scope, '*')
    return data as unknown as BrowserRule[]
  }

  origins(after = '') {
    const rows = this.db()
      .prepare(
        "SELECT DISTINCT origin FROM permissions WHERE origin>? AND origin<>'*' ORDER BY origin LIMIT 51"
      )
      .all(after)
    return {
      items: rows.slice(0, 50).map(row => String(row.origin)),
      next: rows.length > 50 ? String(rows[49].origin) : null,
    }
  }

  setRule(rule: BrowserRule) {
    return writeBrowserStore(this.db(), () => {
      const { permission, decision } = rule
      if (
        !SITE_PERMISSIONS.includes(permission) ||
        !['inherit', 'allow', 'ask', 'block'].includes(decision)
      ) {
        throw new Error('Unknown website permission.')
      }
      const origin = normalizedOrigin(rule.origin)
      const db = this.db()
      const { changes } =
        decision === 'inherit'
          ? db
              .prepare('DELETE FROM permissions WHERE origin=? AND permission=?')
              .run(origin, permission)
          : db
              .prepare(
                `INSERT INTO permissions VALUES (?,?,?,?) ON CONFLICT(origin,permission)
               DO UPDATE SET decision=excluded.decision,updated=excluded.updated
               WHERE permissions.decision <> excluded.decision`
              )
              .run(origin, permission, decision, Date.now())
      if (!changes) return this.listRules(origin)
      if (origin === '*') this.wildcardDecisions = undefined
      else this.decisions.delete(origin)
      this.invalidateGrants()
      return this.listRules(origin)
    })
  }

  async clearRules(
    since: number,
    active: Iterable<ActiveGrant> = [],
    prerequisite?: Promise<void> | void
  ) {
    return writeBrowserStore(this.db(), async () => {
      if (prerequisite) await prerequisite
      // Resolve live grants inside the write queue. A pending import may have
      // delayed this clear while tabs navigated or started capturing.
      const grants = Array.from(active)
      const origins = grants.length && since > 0 ? ['*', ...grants.map(grant => grant.origin)] : []
      const before = this.rulesFor(origins)
      const { changes } = this.db().prepare('DELETE FROM permissions WHERE updated >= ?').run(since)
      if (!changes && since > 0) return false
      this.decisions.clear()
      this.wildcardDecisions = undefined
      this.invalidateGrants()
      const after = this.rulesFor(origins)
      for (const { origin, permission, revoke } of grants) {
        // A timed clear preserves one-time consent unless it exposes a
        // previously overridden block. A full clear also ends one-time access.
        const prior = effectiveRule(before, origin, permission)
        const current = effectiveRule(after, origin, permission)
        if (!since || (prior !== current && (prior === 'allow' || current === 'block'))) revoke()
      }
      return changes > 0
    })
  }

  display(): BrowserDisplayOptions {
    if (this.preferences) return this.preferences
    const record = this.db().prepare('SELECT * FROM display WHERE id=1').get()
    this.preferences = record
      ? {
          fullUrl: record.fullUrl === 1,
          deviceToolbar: record.deviceToolbar === 1,
          bookmarks: record.bookmarks as BrowserDisplayOptions['bookmarks'],
          memoryLimit: Number(record.memoryLimit),
          recordHistory: record.recordHistory === 1,
        }
      : DEFAULT_BROWSER_DISPLAY
    return this.preferences
  }

  setDisplay(patch: Partial<BrowserDisplayOptions>) {
    return writeBrowserStore(this.db(), () => {
      const next = { ...this.display(), ...patch }
      if (
        typeof next.fullUrl !== 'boolean' ||
        typeof next.deviceToolbar !== 'boolean' ||
        !['always', 'never', 'newTab'].includes(next.bookmarks) ||
        !Number.isSafeInteger(next.memoryLimit) ||
        typeof next.recordHistory !== 'boolean' ||
        ![0, 3, 6, 12].includes(next.memoryLimit)
      )
        throw new Error('Invalid browser display preferences.')
      this.db()
        .prepare('INSERT OR REPLACE INTO display VALUES(1,?,?,?,?,?)')
        .run(
          Number(next.fullUrl),
          Number(next.deviceToolbar),
          next.bookmarks,
          next.memoryLimit,
          Number(next.recordHistory)
        )
      this.preferences = next
      return next
    })
  }

  bookmarks(text = '', limit = 100, before?: { time: number; id: string; rowid?: number }) {
    return libraryRows<BrowserBookmark & { updated: number; rowid: number }>(
      this.db(),
      'bookmarks',
      'rowid,id,title,url,folder,updated',
      text,
      Math.min(200, Math.max(1, limit)),
      before
    )
  }

  bookmark(url: string) {
    return this.db()
      .prepare('SELECT id,url,title,folder FROM bookmarks WHERE url=?')
      .get(new URL(url).href) as unknown as BrowserBookmark | undefined
  }
  saveBookmark(bookmark: Partial<BrowserBookmark>) {
    return writeBrowserStore(this.db(), () => {
      const url = new URL(bookmark.url ?? '')
      if (!siteOrigin(url.href) || !isHistoryRecordableUrl(url.href))
        throw new Error('Choose a safe website URL.')
      const title = (bookmark.title?.trim() || url.hostname).slice(0, 512)
      const folder = (bookmark.folder?.trim() ?? '').slice(0, 256)
      const db = this.db()
      const updated = Date.now()
      db.exec('BEGIN IMMEDIATE')
      try {
        if (bookmark.id) {
          const result = db
            .prepare('UPDATE bookmarks SET title=?,url=?,folder=?,updated=? WHERE id=?')
            .run(title, url.href, folder, updated, bookmark.id)
          if (!result.changes) throw new Error('The bookmark no longer exists.')
        } else {
          db.prepare(
            `INSERT INTO bookmarks VALUES(?,?,?,?,?) ON CONFLICT(url)
        DO UPDATE SET title=excluded.title,folder=excluded.folder,updated=excluded.updated`
          ).run(randomUUID(), title, url.href, folder, updated)
        }
        const savedRow = db
          .prepare('SELECT rowid,id,url,title,folder FROM bookmarks WHERE url=?')
          .get(url.href) as unknown as (BrowserBookmark & { rowid: number }) | undefined
        const saved: BrowserBookmark = {
          id: savedRow!.id,
          url: savedRow!.url,
          title: savedRow!.title,
          folder: savedRow!.folder,
        }
        syncLibraryShortTerms(
          db,
          'bookmarks',
          Number(savedRow!.rowid),
          updated,
          bookmarkShortTermFields(saved.title, saved.url, saved.folder)
        )
        db.exec('COMMIT')
        return saved
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    })
  }

  importBookmarks(rows: BrowserImportItem[]) {
    return writeBrowserStore(this.db(), () => {
      return runBrowserStorageTask({
        kind: 'bookmarks',
        path: join(this.directory, 'browser-profile.sqlite'),
        rows,
      })
    })
  }

  removeBookmark(id: string) {
    return writeBrowserStore(this.db(), () => {
      return this.db().prepare('DELETE FROM bookmarks WHERE id=?').run(id).changes
    })
  }

  extensions() {
    return this.db()
      .prepare('SELECT key,metadata FROM extensions')
      .all()
      .flatMap(row => {
        try {
          const entry = JSON.parse(String(row.metadata)) as BrowserExtensionInfo
          if (
            !entry ||
            entry.key !== row.key ||
            typeof entry.name !== 'string' ||
            typeof entry.version !== 'string' ||
            typeof entry.enabled !== 'boolean' ||
            typeof entry.pinned !== 'boolean' ||
            typeof entry.hasPopup !== 'boolean' ||
            !Array.isArray(entry.permissions) ||
            !entry.permissions.every(name => typeof name === 'string')
          )
            return []
          return [entry]
        } catch {
          return []
        }
      })
  }

  saveExtension(item: BrowserExtensionInfo) {
    return writeBrowserStore(this.db(), () => {
      this.db()
        .prepare('INSERT OR REPLACE INTO extensions(key,metadata) VALUES(?,?)')
        .run(item.key, JSON.stringify(item))
    })
  }

  removeExtension(key: string) {
    return writeBrowserStore(this.db(), () => {
      this.db().prepare('DELETE FROM extensions WHERE key=?').run(key)
    })
  }

  close() {
    return writeBrowserStore(this.database, () => {
      this.decisions.clear()
      this.wildcardDecisions = undefined
      this.preferences = undefined
      this.ruleQuery = undefined
      this.database?.close()
      this.database = undefined
    })
  }
}
