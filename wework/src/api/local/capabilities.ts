import { ensureLocalExecutorStarted, requestLocalExecutor } from '@/desktop/localExecutor'
import { notifyLocalPluginSkillsChanged } from '@/features/plugins/pluginTrial'
import { withTemporaryLocalFile } from './localAttachments'

import { resolveRuntimeProviderExtension, type StandaloneSkill } from '@/providers'
export type { StandaloneSkill }

function inventory() {
  return resolveRuntimeProviderExtension('plugins').skillInventory
}
export interface SkillRequirements {
  mcp: boolean
  provider: boolean
  scripts: boolean
}
export interface SkillPreview {
  requirements?: SkillRequirements
  token: string
  skills: Array<{ name: string; description: string; path: string }>
}
async function skillOperation<T>(params: Record<string, unknown>): Promise<T> {
  await ensureLocalExecutorStarted()
  return requestLocalExecutor<T>('executor.skills.manage', params)
}
export function listStandaloneSkills(projectPath?: string, forceReload = false) {
  return inventory().list(projectPath, forceReload)
}
export async function setSkillEnabled(path: string, enabled: boolean) {
  await inventory().setEnabled(path, enabled)
  notifyLocalPluginSkillsChanged()
}
export const previewSkills = (source: string, sourceKind: 'git' | 'local', gitRef?: string) =>
  skillOperation<SkillPreview>({ action: 'preview', source, sourceKind, gitRef })
export const discardSkillPreview = (token: string) => skillOperation({ action: 'discard', token })
export async function installSkills(
  token: string,
  paths: string[],
  projectPath?: string,
  replaceDigest?: string
) {
  const result = await skillOperation<{ installed: string[]; digest?: string }>({
    action: 'install',
    token,
    paths,
    projectPath,
    replaceDigest,
  })
  notifyLocalPluginSkillsChanged()
  return result
}
export async function removeSkill(path: string, projectPath?: string) {
  await skillOperation({ action: 'remove', path, projectPath })
  notifyLocalPluginSkillsChanged()
}
export function readCapabilityHome() {
  return inventory().readHome()
}

export function isPluginSkill(skill: StandaloneSkill): boolean {
  return Boolean(skill.pluginId) || skill.path.replaceAll('\\', '/').includes('/plugins/')
}
export function canRemoveSkill(
  skill: StandaloneSkill,
  home: string,
  projectPath?: string
): boolean {
  const path = skill.path.replaceAll('\\', '/')
  const parent = path.slice(0, path.lastIndexOf('/'))
  const root = parent.slice(0, parent.lastIndexOf('/'))
  return (
    !isPluginSkill(skill) &&
    !['system', 'admin'].includes(skill.scope) &&
    (root === `${home.replaceAll('\\', '/')}/skills` ||
      Boolean(projectPath && root === `${projectPath.replaceAll('\\', '/')}/.agents/skills`))
  )
}

export function previewDraft(name: string, description: string, source: string) {
  return skillOperation<SkillPreview>({
    action: 'preview',
    sourceKind: 'draft',
    name,
    description,
    source,
  })
}
export async function previewWegentSkill(name: string, skillId: number, blob: Blob) {
  if (!blob.size || blob.size > 10 * 1024 * 1024) throw new Error('invalid_skill_archive_size')
  return withTemporaryLocalFile(new File([blob], 'skill.zip'), source =>
    skillOperation<SkillPreview>({ action: 'preview', sourceKind: 'wegent', name, skillId, source })
  )
}

export interface SkillDocument {
  name: string
  description: string
  body: string
  digest: string
  hasFiles: boolean
}
export function readSkillDocument(path: string, projectPath?: string) {
  return skillOperation<SkillDocument>({ action: 'read', path, projectPath })
}
export async function saveSkillDocument(
  path: string,
  document: SkillDocument,
  projectPath?: string,
  copyName?: string
) {
  const result = await skillOperation<{ path: string }>({
    action: copyName ? 'copy' : 'edit',
    path,
    projectPath,
    name: copyName,
    description: document.description,
    source: document.body,
    replaceDigest: document.digest,
  })
  notifyLocalPluginSkillsChanged()
  return result
}
