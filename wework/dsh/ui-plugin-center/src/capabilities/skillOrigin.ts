import type { localCompatibility } from './skillCompatibility'
import type { SkillRequirements } from '@/api/local/capabilities'
import type { SkillCatalogEntry, WegentSkillSource } from '@/api/wegentSkillSource'
export interface WegentSelection {
  source: WegentSkillSource
  item: SkillCatalogEntry
  installedPaths: ReadonlySet<string>
  home: string
}
interface Receipt {
  requirements?: SkillRequirements
  path: string
  digest: string
  version?: string
  updatedAt?: string
}

export function nameConflict(
  selection: WegentSelection,
  name: string,
  receipt: Receipt | undefined,
  projectPath?: string
) {
  const root = projectPath ? projectPath + '/.agents/skills' : selection.home + '/skills'
  const path = root.replaceAll('\\', '/') + '/' + name + '/SKILL.md'
  return receipt?.path !== path && selection.installedPaths.has(path)
}
function key({ source, item }: WegentSelection, projectPath?: string) {
  return JSON.stringify(['wework.skill-install', source.account, item.id, projectPath || null])
}
export function installation(
  selection: WegentSelection,
  projectPath?: string
): Receipt | undefined {
  try {
    const receipt: Receipt | null = JSON.parse(
      localStorage.getItem(key(selection, projectPath)) || 'null'
    )
    if (receipt && typeof receipt.digest === 'string' && selection.installedPaths.has(receipt.path))
      return receipt
  } catch {
    // A corrupt local receipt cannot grant permission to replace a directory.
  }
}
export function recordInstall(
  selection: WegentSelection,
  projectPath: string | undefined,
  path: string,
  digest: string,
  requirements?: SkillRequirements
) {
  const { version, updated_at: updatedAt } = selection.item
  const manifest = path.replaceAll('\\', '/') + '/SKILL.md'
  const receiptKey = key(selection, projectPath)
  forgetInstallation(manifest)
  localStorage.setItem(pathKey(manifest), receiptKey)
  localStorage.setItem(
    receiptKey,
    JSON.stringify({ version, updatedAt, digest, path: manifest, requirements })
  )
}

function pathKey(path: string) {
  return JSON.stringify(['wework.skill-path', path.replaceAll('\\', '/')])
}
export function forgetInstallation(path: string) {
  try {
    const link = pathKey(path)
    localStorage.removeItem(originKey(path))
    const receiptKey = localStorage.getItem(link)
    if (receiptKey?.startsWith('["wework.skill-install",')) localStorage.removeItem(receiptKey)
    localStorage.removeItem(link)
  } catch {
    // Optional local metadata must never block removing a skill.
  }
}

export interface SkillOrigin {
  kind: 'created' | 'imported' | 'shared' | 'wegent'
  compatibility?: ReturnType<typeof localCompatibility>
  title?: string
  version?: string
  account?: string
  id?: number
  publication?: {
    account: string
    id: number
    version: string
    restricted: boolean
  }
}
function originKey(path: string) {
  return JSON.stringify(['wework.skill-origin', path.replaceAll('\\', '/')])
}
export function originOf(path: string): SkillOrigin {
  try {
    const origin = JSON.parse(localStorage.getItem(originKey(path)) || 'null')
    if (origin && ['created', 'imported', 'shared', 'wegent'].includes(origin.kind)) return origin
    const receiptKey = localStorage.getItem(pathKey(path))
    if (receiptKey?.startsWith('["wework.skill-install",')) return { kind: 'wegent' }
  } catch {
    // Origin metadata is optional for skills installed outside Wework.
  }
  return { kind: 'imported' }
}
export function rememberOrigin(path: string, origin: SkillOrigin) {
  localStorage.setItem(originKey(path), JSON.stringify(origin))
}
export function skillIdentifier(title: string) {
  return /^[a-zA-Z0-9_-]{1,100}$/.test(title) ? title : 'skill-' + crypto.randomUUID().slice(0, 12)
}
