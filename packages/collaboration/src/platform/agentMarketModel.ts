// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { isSelectableAgentResource } from '../project-agent-config/model'
import type { CollaborationOwnedAgent, CollaborationWorkspace } from '../types'
import type { ResourceScope } from './resourceCatalogModel'
import { agentEditorMessages } from '../agent-form/agentEditorMessages'
import en from './agentMarket.en.json'
import zh from './agentMarket.zh-CN.json'

export const agentMarketMessages = {
  en: { ...en, categories: agentEditorMessages.en.categories },
  'zh-CN': { ...zh, categories: agentEditorMessages['zh-CN'].categories },
}
export type MarketCopy = typeof en & { categories: Record<string, string> }
export type MarketFilter = { query: string; device: boolean; model: boolean }

export function marketPermissions(agent: CollaborationOwnedAgent, currentUserId?: number) {
  const personal =
    agent.owner_type === 'user' &&
    (currentUserId == null || agent.owner_id === String(currentUserId))
  const shared =
    agent.shared === true ||
    (agent.location !== 'local' &&
      !personal &&
      (agent.owner_type === 'user' || agent.can_edit === false))
  // A project binding and a personal grant are independent. Only the owner
  // can delete or grant access, including when a maintainer edits the profile.
  const owner = !shared && (personal || agent.can_edit !== false)
  const selectable = isSelectableAgentResource(agent)
  const cloudTeam =
    agent.location !== 'local' && Number.isSafeInteger(agent.team_id) && Number(agent.team_id) > 0
  return {
    shared,
    manage: owner || (shared && cloudTeam && agent.canMaintain === true),
    delegate: selectable && cloudTeam && (shared ? agent.canDelegate === true : personal),
    invite:
      selectable &&
      (cloudTeam
        ? !shared || Boolean(agent.workspaceIds?.length)
        : Boolean(agent.project_binding_input)),
    remove: owner && agent.deletable !== false,
    bind: owner && cloudTeam,
  }
}

export interface MarketEntry {
  agent: CollaborationOwnedAgent
  name: string
  category: string
  categoryName: string
  description: string
  owner: string
  workspaces: string[]
  permissions: ReturnType<typeof marketPermissions>
}

function marketBucket() {
  const all: MarketEntry[] = []
  const devices: MarketEntry[] = []
  const models: MarketEntry[] = []
  const both: MarketEntry[] = []
  return {
    all,
    add(item: MarketEntry) {
      all.push(item)
      if (item.agent.hasFixedDevice) devices.push(item)
      if (item.agent.hasFixedModel) models.push(item)
      if (item.agent.hasFixedDevice && item.agent.hasFixedModel) both.push(item)
    },
    forFilter({ device, model }: MarketFilter) {
      if (device) return model ? both : devices
      return model ? models : all
    },
  }
}

type MarketBucket = ReturnType<typeof marketBucket>

// Index only public text, keeping source order within each relevance tier.
async function searchIndex(entries: MarketEntry[], signal: AbortSignal) {
  let started = performance.now()
  const postings = new Map<string, MarketEntry[]>()
  for (const item of entries) {
    if (performance.now() - started >= 4) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      signal.throwIfAborted()
      started = performance.now()
    }
    const text = [item.name, item.categoryName, item.description, item.owner, ...item.workspaces]
      .join(' ')
      .toLocaleLowerCase()
    for (let i = 0; i < text.length; i++) {
      for (const token of [text[i], text.slice(i, i + 2)]) {
        const items = postings.get(token)
        if (!items) postings.set(token, [item])
        else if (items.at(-1) !== item) items.push(item)
      }
    }
  }
  return postings
}

function matches(item: MarketEntry, query: string) {
  const title = item.name.toLocaleLowerCase()
  if (title === query) return 0
  if (title.includes(query)) return 1
  if (
    item.categoryName.toLocaleLowerCase().includes(query) ||
    item.description.toLocaleLowerCase().includes(query)
  )
    return 2
  if (item.owner.toLocaleLowerCase().includes(query)) return 3
  for (const name of item.workspaces) if (name.toLocaleLowerCase().includes(query)) return 3
  return -1
}

function findMatches(
  index: Map<string, MarketEntry[]>,
  query: string,
  scope: ResourceScope,
  filter: MarketFilter,
  category?: string
) {
  const tiers: MarketEntry[][] = [[], [], [], []]
  let total = 0
  let candidates = index.get(query.slice(0, 2))
  for (let i = 1; candidates && i < query.length - 1; i++) {
    const next = index.get(query.slice(i, i + 2))
    if (!next || next.length < candidates.length) candidates = next
  }
  for (const item of candidates ?? []) {
    if (scope === 'mine' && !item.permissions.manage) continue
    if (scope === 'shared' && !item.permissions.shared) continue
    if (filter.device && !item.agent.hasFixedDevice) continue
    if (filter.model && !item.agent.hasFixedModel) continue
    const tier = matches(item, query)
    if (tier < 0) continue
    total++
    if (!category || item.category === category) tiers[tier].push(item)
  }
  return { items: tiers.flat(), total }
}

export function buildAgentMarket(
  agents: CollaborationOwnedAgent[],
  workspaces: CollaborationWorkspace[],
  copy: MarketCopy,
  currentUserId?: number
) {
  const byId = new Map<string, MarketEntry>()
  const scopes = { all: marketBucket(), shared: marketBucket(), mine: marketBucket() }
  const categories = new Map<string, MarketBucket>()
  const names = new Map(workspaces.map(space => [space.id, space.name]))
  const known = new Map(Object.entries(copy.categories))
  for (const agent of agents) {
    const category = agent.category?.trim() || 'other'
    const owner = agent.owner_type === 'workspace' ? names.get(agent.owner_id) : undefined
    const permissions = marketPermissions(agent, currentUserId)
    const item: MarketEntry = {
      // Keep the project picker scoped to the same grants as the market.
      agent: permissions.shared && !agent.shared ? { ...agent, shared: true } : agent,
      name: agent.name.trim() || copy.unnamed,
      description: agent.capabilityDescription?.trim() || '',
      category,
      categoryName: known.get(category) ?? category,
      owner: agent.owner_name || owner || agent.createdByUserName || '',
      workspaces: (agent.workspaceIds ?? [])
        .map(id => names.get(id))
        .filter((name): name is string => Boolean(name)),
      permissions,
    }
    byId.set(agent.id, item)
    scopes.all.add(item)
    if (item.permissions.manage) scopes.mine.add(item)
    if (item.permissions.shared) scopes.shared.add(item)
    const bucket = categories.get(category) ?? marketBucket()
    bucket.add(item)
    categories.set(category, bucket)
  }
  const order = new Map([...known.keys()].map((key, index) => [key, index]))
  const sections = [...categories.entries()]
    .sort(([left], [right]) => (order.get(left) ?? known.size) - (order.get(right) ?? known.size))
    .map(([category, bucket]) => ({
      category,
      label: bucket.all[0].categoryName,
      items: bucket.all,
    }))
  const search = createAsyncResource('market-search', signal => searchIndex(scopes.all.all, signal))
  return {
    search,
    byId,
    sections,
    hasCategory: (key: string) => categories.has(key),
    filter(
      scope: ResourceScope,
      filter: MarketFilter,
      selected: string,
      index?: Map<string, MarketEntry[]>
    ) {
      const category = scope === 'all' && categories.has(selected) ? selected : undefined
      const query = filter.query.trim().toLocaleLowerCase()
      if (query) {
        return index ? findMatches(index, query, scope, filter, category) : { items: [], total: 0 }
      }
      const pool = scopes[scope].forFilter(filter)
      return {
        items: category ? categories.get(category)!.forFilter(filter) : pool,
        total: pool.length,
      }
    },
  }
}
