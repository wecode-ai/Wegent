import type {
  PluginAccessResponse,
  PluginAccessUpdateRequest,
  PluginMarketplaceItem,
} from '@/types/api'
import type { SkillDocument } from './local/capabilities'
import type { createPluginApi } from './plugins'

type PluginApi = ReturnType<typeof createPluginApi>
type Snapshot = Pick<SkillDocument, 'name' | 'description' | 'body'> & { schema: 1 }
export interface SharedSkill {
  id: number
  slug: string
  title: string
  version: string
  author?: string
  owner: boolean
  restricted: boolean
  allowCopy: boolean
  snapshot: Snapshot
}

// A plugin containing skills is still a plugin. Only explicit standalone publications
// use this namespace. Never execute a plugin or install its other components here.
export function isSkillPublication(item: PluginMarketplaceItem) {
  return (
    item.listingType === 'skill' &&
    item.visibility === 'personal' &&
    item.name.startsWith('wework-skill-') &&
    Boolean(item.manifest?.weworkStandaloneSkill)
  )
}
export function sharedSkill(item: PluginMarketplaceItem): SharedSkill | undefined {
  if (
    !isSkillPublication(item) ||
    !item.version ||
    !['recipient', 'owner'].includes(item.accessRole ?? '')
  )
    return
  const snapshot = item.manifest.weworkStandaloneSkill as Partial<Snapshot>
  if (
    snapshot.schema !== 1 ||
    typeof snapshot.name !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(snapshot.name) ||
    typeof snapshot.description !== 'string' ||
    !snapshot.description.trim() ||
    typeof snapshot.body !== 'string' ||
    !snapshot.body.trim() ||
    !Number.isSafeInteger(Number(item.id))
  )
    return
  return {
    id: Number(item.id),
    slug: item.name,
    title: item.displayName,
    version: item.version,
    author: item.ownerDisplayName || item.author || undefined,
    owner: item.accessRole === 'owner',
    restricted: Boolean(item.grantUserCount || item.grantNamespaceCount),
    allowCopy: item.allowCopy === true,
    snapshot: snapshot as Snapshot,
  }
}

export async function loadShares(api: PluginApi, signal?: AbortSignal) {
  const { items } = await api.listSkillPublications(signal)
  const results = new Map<number, SharedSkill>()
  for (const item of items) {
    const skill = sharedSkill(item)
    if (skill) results.set(skill.id, skill)
  }
  return results
}
export async function verifyShare(api: PluginApi, expected: SharedSkill, copy = false) {
  const current = sharedSkill(await api.getSkillPublication(expected.id))
  if (
    !current ||
    current.id !== expected.id ||
    current.slug !== expected.slug ||
    current.version !== expected.version ||
    (copy && !current.allowCopy && !current.owner)
  )
    throw new Error('Skill access changed')
  return current
}

export function nextVersion(version = '1.0.0') {
  return version.replace(/\d+$/, n => String(Number(n) + 1))
}
export class SnapshotTooLarge extends Error {}
async function archive(slug: string, title: string, version: string, document: SkillDocument) {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  const { name, description, body } = document
  const snapshot: Snapshot = { schema: 1, name, description, body }
  // Authorization is handled by the personal plugin catalog. The snapshot lets
  // recipients preview instructions without creating an account plugin install.
  // Personal catalog responses include the manifest on every listing. Bound
  // the inline payload before submitting or changing any existing grants.
  if (new TextEncoder().encode(JSON.stringify(snapshot)).length > 32 * 1024)
    throw new SnapshotTooLarge()
  zip.file(
    '.codex-plugin/plugin.json',
    JSON.stringify({
      name: slug,
      version,
      description,
      interface: { displayName: title, shortDescription: description },
      skills: './skills/',
      weworkStandaloneSkill: snapshot,
    })
  )
  zip.file(
    'skills/' + name + '/SKILL.md',
    [
      '---',
      'name: ' + name,
      'description: ' + JSON.stringify(description),
      '---',
      '',
      body,
      '',
    ].join('\n')
  )
  return new File(
    [await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })],
    slug + '.zip',
    { type: 'application/zip' }
  )
}

export async function publishSkill(
  api: PluginApi,
  title: string,
  document: SkillDocument,
  previous: SharedSkill | undefined,
  access: PluginAccessResponse,
  change: PluginAccessUpdateRequest,
  requireCurrent: () => void
) {
  const slug = previous?.slug ?? 'wework-skill-' + crypto.randomUUID()
  const update = async (value: PluginAccessUpdateRequest) => {
    requireCurrent()
    return api.updateMarketplacePluginAccess(access.pluginId, {
      ...value,
      expectedAccessRevision: access.accessRevision,
    })
  }
  if (previous && (!previous.owner || previous.id !== access.pluginId))
    throw new Error('Invalid owner')
  const targets = new Set(change.targets.map(t => JSON.stringify([t.entityType, t.entityId])))
  const removing =
    access.targets.some(t => !targets.has(JSON.stringify([t.entityType, t.entityId]))) ||
    (access.allowCopy && !change.allowCopy)
  const changing =
    removing ||
    change.scope !== access.scope ||
    access.targets.length !== targets.size ||
    access.allowCopy !== change.allowCopy
  if (change.scope === 'private') {
    if (previous && changing) await update(change)
    return previous
  }
  if (!change.targets.length) throw new Error('Missing recipients')
  if (
    previous &&
    previous.title === title &&
    previous.snapshot.name === document.name &&
    previous.snapshot.description === document.description &&
    previous.snapshot.body === document.body
  ) {
    if (changing) await update(change)
    return previous
  }
  const version = previous ? nextVersion(previous.version) : '1.0.0'
  const file = await archive(slug, title, version, document)
  if (previous) {
    const fresh = await api.getMarketplacePluginAccess(previous.id)
    if (fresh.accessRevision !== access.accessRevision) throw new Error('The access list changed')
    // Remove old grants before uploading a changed document. A failed publish
    // must never deliver a replacement to a recipient the owner just removed.
    await verifyShare(api, previous)
    if (removing) access = await update({ scope: 'private', targets: [], allowCopy: false })
  }
  const result = await api.publishSubmission(
    file,
    {
      slug,
      displayName: title,
      version,
      listingType: 'skill',
      visibility: 'personal',
      purpose: 'restricted_share',
      ...(!previous && { targets: change.targets, allowCopy: change.allowCopy }),
    },
    requireCurrent
  )
  const published = result.plugin && sharedSkill(result.plugin)
  if (!published?.owner || published.slug !== slug || (previous && previous.id !== published.id))
    throw new Error('Missing publication')
  if (previous && changing) await update(change)
  return published
}
