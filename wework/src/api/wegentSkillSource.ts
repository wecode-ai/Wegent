import type { HttpClient } from './http'
import type { UnifiedSkill } from '@/types/api'

interface Listing {
  id: number
  name: string
  display_name: string
  description?: string
  publisher_user_name?: string
  publisher_namespace: string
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
}
export type SkillSourceView = 'available' | 'market'
export interface SkillSourcePage {
  items: SkillCatalogEntry[]
  next?: string
}
export function createWegentSkillSource(
  client: Pick<HttpClient, 'get' | 'getBlob'>,
  account: string
) {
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
          items: result.items.map(item => ({
            id: item.id,
            name: item.name,
            displayName: item.display_name,
            namespace: item.publisher_namespace,
            description: item.description ?? '',
            author: item.publisher_user_name,
            version: item.current_version.version,
            updated_at: item.current_version.updated_at,
            origin: 'published',
          })),
          next: result.next_cursor || undefined,
        }
      }
      const skip = Number(cursor || 0)
      const rows = await client.get<(UnifiedSkill & { is_group_shared?: boolean })[]>(
        `/v1/kinds/skills/unified?scope=all&skip=${skip}&limit=100`,
        options
      )
      return {
        items: rows
          .filter(item => item.visible !== false && item.is_active)
          .map(item => ({
            ...item,
            origin: item.is_public
              ? 'official'
              : item.is_group_shared || item.namespace !== 'default'
                ? 'team'
                : 'personal',
          })),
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
