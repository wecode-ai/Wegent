import type { HttpClient } from './http'
import type { UnifiedSkill, User } from '@/types/api'

interface Listing {
  id: number
  name: string
  display_name: string
  description?: string
  publisher_user_name?: string
  publisher_namespace: string
  publisher_user_id: number
  is_installed: boolean
  current_version: { version: string; updated_at?: string }
}
export type SkillCatalogEntry = Pick<
  UnifiedSkill,
  | 'id'
  | 'namespace'
  | 'name'
  | 'displayName'
  | 'description'
  | 'author'
  | 'version'
  | 'updated_at'
  | 'bindShells'
> & {
  origin: 'personal' | 'team' | 'official' | 'published'
  official: boolean
  downloadHint: 'likely' | 'restricted' | 'check'
}
export type SkillSourceView = 'available' | 'market'
export interface SkillSourcePage {
  items: SkillCatalogEntry[]
  next?: string
}
type Viewer = Pick<User, 'id' | 'role'>
type Available = UnifiedSkill & {
  is_group_shared?: boolean
  availability?: { in_my_default?: boolean }
}

// Discovery and web installation are not download grants. Keep preview available
// even when a personal listing has no visible binding (e.g. a group may grant access).
function downloadHint(
  viewer: Viewer,
  owner: number,
  namespace: string,
  bound?: boolean
): SkillCatalogEntry['downloadHint'] {
  if (owner === viewer.id || bound || (owner === 0 && viewer.role === 'admin')) return 'likely'
  if (namespace !== 'default' || bound !== false || (owner === 0 && !viewer.role)) return 'check'
  return 'restricted'
}

export function createWegentSkillSource(
  client: Pick<HttpClient, 'get' | 'getBlob'>,
  account: string,
  viewer: Viewer
) {
  // Reuse only the last available page. Marketplace browsing must not trigger
  // additional lookups or downloads to fill missing shell metadata.
  type ShellMetadata = Pick<
    SkillCatalogEntry,
    'name' | 'namespace' | 'version' | 'updated_at' | 'bindShells' | 'downloadHint'
  >
  let available = new Map<number, ShellMetadata>()
  function listingEntry(item: Listing): SkillCatalogEntry {
    const known = available.get(item.id)
    const sameRevision =
      known &&
      known.namespace === item.publisher_namespace &&
      known.name === item.name &&
      known.version === item.current_version.version &&
      known.updated_at === item.current_version.updated_at
    const hint = downloadHint(
      viewer,
      item.publisher_user_id,
      item.publisher_namespace,
      item.is_installed
    )
    return {
      id: item.id,
      name: item.name,
      displayName: item.display_name,
      namespace: item.publisher_namespace,
      description: item.description ?? '',
      author: item.publisher_user_name,
      version: item.current_version.version,
      updated_at: item.current_version.updated_at,
      origin: 'published',
      official: item.publisher_user_id === 0,
      bindShells: sameRevision ? known.bindShells : undefined,
      // A unified group grant may not appear as a personal marketplace install.
      downloadHint:
        hint === 'restricted' && sameRevision && known.downloadHint === 'likely' ? 'check' : hint,
    }
  }
  return {
    account,
    async list(
      view: SkillSourceView,
      cursor: string,
      keyword: string,
      signal: AbortSignal
    ): Promise<SkillSourcePage> {
      const options = { signal, cache: 'no-store' as const }
      if (view === 'market') {
        const params = new URLSearchParams({ resource_type: 'skill', limit: '30' })
        if (cursor) params.set('cursor', cursor)
        if (keyword) params.set('keyword', keyword)
        const result = await client.get<{ items: Listing[]; next_cursor?: string }>(
          `/resource-library/listings?${params}`,
          options
        )
        return {
          items: result.items.map(listingEntry),
          next: result.next_cursor || undefined,
        }
      }
      const skip = Number(cursor || 0)
      const rows = await client.get<Available[]>(
        `/v1/kinds/skills/unified?scope=all&skip=${skip}&limit=100`,
        options
      )
      const items = rows
        .filter(item => item.visible !== false && item.is_active)
        .map(
          item =>
            ({
              ...item,
              // The resource library represents an unversioned skill as 1.0.0.
              version: item.version || '1.0.0',
              official: item.is_public && item.user_id === 0,
              downloadHint: downloadHint(
                viewer,
                item.user_id,
                item.namespace,
                item.is_group_shared || item.availability?.in_my_default
              ),
              origin: item.is_public
                ? 'official'
                : item.is_group_shared || item.namespace !== 'default'
                  ? 'team'
                  : 'personal',
            }) as const
        )
      if (!signal.aborted) {
        available = new Map(
          items.map(({ id, name, namespace, version, updated_at, bindShells, downloadHint }) => [
            id,
            { name, namespace, version, updated_at, bindShells, downloadHint },
          ])
        )
      }
      return {
        items,
        next: rows.length === 100 ? String(skip + rows.length) : undefined,
      }
    },
    download(item: SkillCatalogEntry) {
      if (!Number.isSafeInteger(item.id) || item.id <= 0) throw new Error('invalid_skill_id')
      const params = new URLSearchParams({ namespace: item.namespace })
      return client.getBlob(`/v1/kinds/skills/${item.id}/download?${params}`)
    },
  }
}
export type WegentSkillSource = ReturnType<typeof createWegentSkillSource>
