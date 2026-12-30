import { useContext, useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { createHttpClient } from '@/api/http'
import { createPluginApi } from '@/api/plugins'
import { loadShares, type SharedSkill } from '@/api/skillSharing'
import {
  createWegentSkillSource,
  type SkillCatalogEntry,
  type SkillSourceView,
  type SkillSourcePage,
} from '@/api/wegentSkillSource'
import { canRemoveSkill, isPluginSkill, type StandaloneSkill } from '@/api/local/capabilities'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import {
  checkKey,
  hiddenByDefault,
  localCompatibility,
  type PreviewCheck,
} from './skillCompatibility'
import type { MarketLocation } from './skillMarketNavigation'
import { installation, originOf, type SkillOrigin } from './skillOrigin'

export function useSkillCloud() {
  const cloud = useContext(CloudConnectionContext)
  const api = cloud?.apiBaseUrl
  const userId = cloud?.user?.id
  const role = cloud?.user?.role
  const getToken = cloud?.getTokenForAccount
  const token = cloud?.isConnected && cloud.token
  return useMemo(() => {
    if (!api || !userId || !token) return null
    const current = () => (getToken ? getToken(api, userId) : token)
    const client = createHttpClient({
      baseUrl: api,
      getToken: current,
      redirectOnUnauthorized: false,
    })
    const account = JSON.stringify([api, userId])
    return {
      account,
      source: createWegentSkillSource(client, account, { id: userId, role }),
      api: createPluginApi(client, api),
      requireCurrent: () => {
        if (!current()) throw new Error('Account disconnected')
      },
    }
  }, [api, userId, role, getToken, token])
}
export type SkillCloud = NonNullable<ReturnType<typeof useSkillCloud>>
export interface MarketRow {
  key: string
  kind: SkillOrigin['kind']
  title: string
  description: string
  version?: string
  author?: string
  skill?: StandaloneSkill
  origin?: SkillOrigin
  managed?: boolean
  remote?: SkillCatalogEntry
  share?: SharedSkill
  compatibility?: ReturnType<typeof localCompatibility>
  access?: SkillCatalogEntry['downloadHint'] | PreviewCheck['status']
  changed?: boolean
}
export function localIndex(skills: StandaloneSkill[], home: string, projectPath: string) {
  const rows = new Map<string, MarketRow>()
  for (const skill of skills) {
    if (isPluginSkill(skill)) continue
    const origin = originOf(skill.path)
    const key = skill.path.replaceAll('\\', '/')
    rows.set(key, {
      key,
      skill,
      origin,
      managed: canRemoveSkill(skill, home, projectPath),
      kind: origin.kind,
      compatibility: origin.compatibility,
      access: origin.compatibility ? 'downloaded' : undefined,
      title: origin.title || skill.name,
      description: skill.description,
      version: origin.version,
    })
  }
  return { rows, installedPaths: new Set(rows.keys()) }
}
type Inventory = ReturnType<typeof localIndex>
function readReceipts(
  inventory: Inventory,
  cloud: SkillCloud | null,
  home: string,
  projectPath: string,
  page?: SkillSourcePage
) {
  if (!cloud) return []
  return (
    page?.items.map(item => {
      const selection = {
        source: cloud.source,
        item,
        home,
        installedPaths: inventory.installedPaths,
      }
      return {
        item,
        personal: installation(selection),
        project: projectPath ? installation(selection, projectPath) : undefined,
      }
    }) ?? []
  )
}
function catalogRows(
  inventory: Inventory,
  cloud: SkillCloud | null,
  receipts: ReturnType<typeof readReceipts>,
  shares: Map<number, SharedSkill> | undefined,
  checks: Map<string, PreviewCheck>,
  publications?: ReadonlyMap<string, SkillOrigin>
) {
  const rows = new Map(inventory.rows)
  if (!cloud) return [...rows.values()]
  const linked = new Set<number>()
  for (const row of inventory.rows.values()) {
    const origin = publications?.get(row.key) ?? row.origin!
    if (origin !== row.origin) rows.set(row.key, { ...row, origin, version: origin.version })
    const { publication, account, id } = origin
    const owner = publication?.account === cloud.account
    const sharedId = owner
      ? publication.id
      : account === cloud.account && row.kind === 'shared'
        ? id
        : undefined
    if (!sharedId) continue
    const share = shares?.get(sharedId)
    if (!share) continue
    linked.add(sharedId)
    rows.set(row.key, {
      ...row,
      origin,
      version: origin.version,
      share,
      author: share.author,
      changed: !owner && share.version !== row.version,
    })
  }
  for (const share of shares?.values() ?? []) {
    if (linked.has(share.id) || (share.owner && !share.restricted)) continue
    const key = 'share:' + share.id
    rows.set(key, {
      key,
      kind: share.owner ? 'created' : 'shared',
      title: share.title,
      description: share.snapshot.description,
      version: share.version,
      author: share.author,
      share,
    })
  }
  for (const { item, personal, project } of receipts) {
    const check = checks.get(checkKey(item))
    const access = check?.status ?? item.downloadHint
    const installed = personal || project
    const changed = Boolean(
      installed &&
      (installed.version !== item.version ||
        (installed.updatedAt && item.updated_at && installed.updatedAt !== item.updated_at))
    )
    const compatibility = localCompatibility(
      item,
      check?.status === 'downloaded'
        ? check.requirements
        : !changed
          ? installed?.requirements
          : undefined
    )
    if (hiddenByDefault(access, compatibility)) continue
    const data = { remote: item, author: item.author, compatibility, access, changed } as const
    if (installed) {
      for (const receipt of [personal, project]) {
        const row = receipt && rows.get(receipt.path)
        if (row)
          rows.set(row.key, {
            ...row,
            ...data,
            compatibility: changed && row.compatibility ? row.compatibility : compatibility,
            kind: 'wegent',
            title: item.displayName || item.name,
            version: receipt?.version,
          })
      }
    } else {
      const key = 'wegent:' + item.id
      rows.set(key, {
        key,
        kind: 'wegent',
        title: item.displayName || item.name,
        description: item.description,
        version: item.version,
        ...data,
      })
    }
  }
  // Keep local installations and discoveries visible together on the first page.
  const local: MarketRow[] = [],
    available: MarketRow[] = []
  for (const row of rows.values()) (row.skill ? local : available).push(row)
  const result: MarketRow[] = []
  for (let i = 0; i < Math.max(local.length, available.length); i++) {
    if (local[i]) result.push(local[i])
    if (available[i]) result.push(available[i])
  }
  return result
}

export function useSkillMarket(
  cloud: SkillCloud | null,
  inventory: Inventory,
  home: string,
  projectPath: string,
  publications?: ReadonlyMap<string, SkillOrigin>,
  previous?: MarketLocation
) {
  const [view, setView] = useState<SkillSourceView>(previous?.view ?? 'available')
  const [history, setHistory] = useState(previous?.history ?? [''])
  const [keyword, setKeyword] = useState(previous?.keyword ?? '')
  const [checks, setChecks] = useState(() => new Map<string, PreviewCheck>())
  const cursor = history.at(-1) ?? ''
  const resource = useMemo(
    () =>
      createAsyncResource(JSON.stringify([cloud?.account, view, cursor, keyword]), async signal =>
        cloud?.source.list(view, cursor, keyword, signal)
      ),
    [cloud, view, cursor, keyword]
  )
  const shared = useMemo(
    () =>
      createAsyncResource('shared-skills:' + cloud?.account, async signal =>
        cloud ? loadShares(cloud.api, signal) : undefined
      ),
    [cloud]
  )
  const page = useSyncExternalStore(resource.subscribe, resource.getSnapshot, resource.getSnapshot)
  const shares = useSyncExternalStore(shared.subscribe, shared.getSnapshot, shared.getSnapshot)
  const receipts = useMemo(
    () => readReceipts(inventory, cloud, home, projectPath, page.data),
    [inventory, cloud, home, projectPath, page.data]
  )
  const items = useMemo(
    () => catalogRows(inventory, cloud, receipts, shares.data, checks, publications),
    [inventory, cloud, receipts, shares.data, checks, publications]
  )
  return {
    items,
    view,
    history,
    setHistory,
    keyword,
    resource,
    shared,
    page,
    shares,
    change: (source: SkillSourceView, search = '') => {
      setHistory([''])
      setView(source)
      setKeyword(search)
    },
    checked: (item: SkillCatalogEntry, check: PreviewCheck) =>
      setChecks(current => {
        const next = new Map(current)
        next.set(checkKey(item), check)
        const oldest = next.keys().next().value
        if (next.size > 100 && oldest) next.delete(oldest)
        return next
      }),
    reload: () => {
      setChecks(new Map())
      return Promise.all([resource.reload(), shared.reload()])
    },
  }
}
