import { localSkillReference } from '@/lib/local-skill-reference'
import { beginOperation } from '@/telemetry/operationBus'
import {
  isPendingSmartAppDevelopmentPreview,
  type PendingSmartAppDevelopmentPreview,
} from '@/features/harness-apps/smartAppDevelopmentPreview'
import { getPluginUseCount30d } from '@wegent/collaboration/composer/pluginUsage'
export {
  getPluginUseCount30d,
  recordPluginUsage,
  recordPluginUsageFromInput,
} from '@wegent/collaboration/composer/pluginUsage'
import { pluginTrialTemplates } from '@wegent/chat-core/plugin-trial-templates'
export { pluginTrialTemplates } from '@wegent/chat-core/plugin-trial-templates'
import type {
  InstalledPlugin,
  LocalDeviceApp,
  LocalDeviceSkill,
  PluginPathComponent,
  ProjectWithTasks,
} from '@/types/api'
import {
  currentPluginLogoAppearanceMode,
  resolveInstalledPluginLogoUrl,
  resolvePluginLogo,
} from '@/components/plugins/plugin-assets'
import { getComposerApps } from '@/components/chat/composer/composerAppsSnapshot'
import { registerComposerMentionIcon } from '@/components/chat/composer/composerMentions'
import { composerAppPluginKey } from './composerPluginMetadata'
import { managedMarketplaceName } from './pluginMarketplaceIdentity'

const PLUGIN_TRIAL_STORAGE_KEY = 'wework:pending-plugin-trial'
const TRIAL_RANGE_KEY = `${PLUGIN_TRIAL_STORAGE_KEY}:range`
export const PLUGIN_TRIAL_QUEUED_EVENT = 'wework:plugin-trial-queued'
export const LOCAL_PLUGIN_SKILLS_CHANGED_EVENT = 'wework:local-plugin-skills-changed'
export const FOCUS_PLUGIN_TRIAL_COMPOSER_EVENT = 'wework:focus-plugin-trial-composer'

interface PendingPluginTrial {
  developmentPreview?: PendingSmartAppDevelopmentPreview
  targetDeviceId?: string
  input: string
  pluginName: string
  templates: PluginPathComponent[]
  app?: LocalDeviceApp
  openInNewChat?: boolean
  targetProject?: ProjectWithTasks
  targetWorkspace?: {
    deviceId: string
    path: string
  }
}

interface PluginReferenceTrial extends Pick<
  PendingPluginTrial,
  'developmentPreview' | 'openInNewChat' | 'targetProject' | 'targetWorkspace'
> {
  pluginName: string
  marketplaceName: string
  displayName: string
  templates?: PluginPathComponent[]
  prompt?: string
}

interface PluginTrialOptions {
  targetDeviceId?: string
  prompt?: string
  openInNewChat?: boolean
  reference?: PluginReferenceTrial
}

function validTrialPreview({ developmentPreview, openInNewChat }: Partial<PendingPluginTrial>) {
  return (
    developmentPreview === undefined ||
    (openInNewChat === true && isPendingSmartAppDevelopmentPreview(developmentPreview))
  )
}

// The marketplace can finish several launches before the destination composer mounts.
// Keep the single handoff unchanged and give overlapping launches their own slots.
function trialSlot(index: number) {
  return index === 0 ? PLUGIN_TRIAL_STORAGE_KEY : `${PLUGIN_TRIAL_STORAGE_KEY}:${index}`
}

function trialRange(): [number, number] {
  const raw = window.sessionStorage.getItem(TRIAL_RANGE_KEY)
  if (raw === null) return [0, 0]
  const range: unknown = JSON.parse(raw)
  if (
    !Array.isArray(range) ||
    range.length !== 2 ||
    !Number.isSafeInteger(range[0]) ||
    !Number.isSafeInteger(range[1]) ||
    range[0] < 0 ||
    range[0] > range[1] ||
    range[1] < 1
  )
    throw new Error('Invalid pending plugin trial range')
  return [range[0], range[1]]
}

function storeTrial(payload: PendingPluginTrial) {
  const storage = window.sessionStorage
  const [first, last] = trialRange()
  const previous = storage.getItem(trialSlot(last))
  if (last && previous === null) throw new Error('Missing pending plugin trial')
  const raw = JSON.stringify(payload)
  // Ordinary plugin choices can still replace a pending choice for the same composer.
  if (
    previous === null ||
    (!last && !payload.developmentPreview && !JSON.parse(previous).developmentPreview)
  ) {
    storage.setItem(PLUGIN_TRIAL_STORAGE_KEY, raw)
    return
  }
  const next = last + 1
  if (!Number.isSafeInteger(next)) throw new Error('Invalid pending plugin trial index')
  const slot = trialSlot(next)
  storage.setItem(slot, raw)
  try {
    storage.setItem(TRIAL_RANGE_KEY, JSON.stringify([first, next]))
  } catch (error) {
    storage.removeItem(slot)
    throw error
  }
}

function queuePendingPluginTrial(payload: PendingPluginTrial): boolean {
  if (!validTrialPreview(payload)) return false
  const attempt = beginOperation('plugin.trial')
  try {
    storeTrial(payload)
  } catch (error) {
    attempt.fail('request')
    throw error
  }
  attempt.succeed()
  window.dispatchEvent(new Event(PLUGIN_TRIAL_QUEUED_EVENT))
  return true
}

function firstPluginSkill(plugin: InstalledPlugin) {
  const skills = Array.isArray(plugin.spec.components?.skills) ? plugin.spec.components.skills : []
  return skills.find(skill => skill.path && skill.name)
}

function sourcePayload(plugin: InstalledPlugin): Record<string, unknown> {
  const payload = plugin.spec.sourcePayload
  return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
}

function pluginMentionPath(plugin: InstalledPlugin): string | null {
  const payload = sourcePayload(plugin)
  const metadataNamespace =
    typeof plugin.metadata.namespace === 'string' ? plugin.metadata.namespace : null
  const pluginName =
    (typeof payload.pluginName === 'string' && payload.pluginName.trim()) ||
    (typeof payload.remotePluginId === 'string' && payload.remotePluginId.trim()) ||
    plugin.spec.source?.pluginKey
  const marketplaceName =
    (typeof payload.marketplaceName === 'string' && payload.marketplaceName.trim()) ||
    managedMarketplaceName(plugin) ||
    plugin.spec.source?.marketplace ||
    (metadataNamespace && metadataNamespace !== 'default' ? metadataNamespace : null)
  if (typeof pluginName !== 'string' || !pluginName.trim()) return null
  if (typeof marketplaceName !== 'string' || !marketplaceName.trim()) return null
  return `plugin://${pluginName}@${marketplaceName}`
}

function composerAppForPlugin(plugin: InstalledPlugin): LocalDeviceApp | null {
  const rawPluginKey = plugin.spec.source.pluginKey
  const rawMetadataName = typeof plugin.metadata.name === 'string' ? plugin.metadata.name : ''
  const pluginKey = (rawPluginKey || rawMetadataName).trim().toLowerCase()
  const displayName = (plugin.spec.displayName || '').trim().toLowerCase()
  if (!pluginKey && !displayName) return null
  const apps = getComposerApps()
  return (
    apps.find(app => composerAppPluginKey(app).trim().toLowerCase() === pluginKey) ||
    apps.find(app => (app.pluginKey || '').trim().toLowerCase() === pluginKey) ||
    apps.find(app => app.name.trim().toLowerCase() === displayName) ||
    null
  )
}

function registerMentionIconFromResolved(
  reference: string,
  logo: { url: string; source: string; contrastPad: boolean }
): void {
  if (logo.source !== 'provided' || !logo.url) return
  registerComposerMentionIcon(reference, {
    url: logo.url,
    contrastPad: logo.contrastPad,
  })
}

function registerPluginMentionIcon(plugin: InstalledPlugin, reference: string): void {
  const pluginKey =
    plugin.spec.source.pluginKey ||
    (typeof plugin.metadata.name === 'string' ? plugin.metadata.name : null)
  const packageLogo = resolvePluginLogo({
    pluginKey,
    logo: plugin.spec.interface?.logo,
    logoDark: plugin.spec.interface?.logoDark,
    composerIcon: plugin.spec.interface?.composerIcon,
    appearanceMode: currentPluginLogoAppearanceMode(),
  })
  if (packageLogo.source === 'provided' && packageLogo.url) {
    registerMentionIconFromResolved(reference, packageLogo)
    return
  }

  // Connectors often only expose icon_url on the composer app inventory.
  const composerApp = composerAppForPlugin(plugin)
  if (!composerApp) return
  registerMentionIconFromResolved(
    reference,
    resolvePluginLogo({
      pluginKey: composerAppPluginKey(composerApp),
      logo: composerApp.logoUrl,
      logoDark: composerApp.logoUrlDark,
      appearanceMode: currentPluginLogoAppearanceMode(),
    })
  )
}

function pluginTrialApp(plugin: InstalledPlugin): LocalDeviceApp {
  const pluginKey = plugin.spec.source.pluginKey
  const name = plugin.spec.displayName || pluginKey
  const composerApp = composerAppForPlugin(plugin)
  const packageLight = resolveInstalledPluginLogoUrl(plugin, 'light') || null
  const packageDark = resolveInstalledPluginLogoUrl(plugin, 'dark') || null
  return {
    id: `plugin:${pluginKey}`,
    name,
    pluginKey,
    logoUrl: packageLight || composerApp?.logoUrl || null,
    logoUrlDark: packageDark || composerApp?.logoUrlDark || null,
    source: 'installed-plugin',
  }
}

function skillFilePath(path: string): string {
  return path.endsWith('/SKILL.md') ? path : `${path.replace(/\/+$/, '')}/SKILL.md`
}

function firstDefaultPrompt(value: unknown): string | null {
  if (typeof value === 'string') {
    const prompt = value.trim()
    return prompt || null
  }
  if (Array.isArray(value)) {
    const prompt = value.find(item => typeof item === 'string' && item.trim())
    return typeof prompt === 'string' ? prompt.trim() : null
  }
  return null
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function pluginTrialInput(
  plugin: InstalledPlugin,
  options: PluginTrialOptions = {}
): string | null {
  const skill = firstPluginSkill(plugin)
  const pluginPath = pluginMentionPath(plugin)
  const pluginName = plugin.spec.displayName || plugin.spec.source.pluginKey
  const referenceOverride = options.reference
  const reference =
    referenceOverride &&
    referenceOverride.pluginName.trim() &&
    referenceOverride.marketplaceName.trim() &&
    referenceOverride.displayName.trim()
      ? `[$${referenceOverride.displayName.trim()}](plugin://${referenceOverride.pluginName.trim()}@${referenceOverride.marketplaceName.trim()})`
      : pluginPath && pluginName
        ? `[$${pluginName}](${pluginPath})`
        : skill
          ? `[$${skill.name}](${skillFilePath(skill.path)})`
          : null
  if (!reference) return null
  registerPluginMentionIcon(plugin, reference)
  const promptOverride = options.prompt?.trim()
  const defaultPrompt = promptOverride || firstDefaultPrompt(plugin.spec.interface?.defaultPrompt)
  if (!defaultPrompt) return `${reference} `

  const skillTokenPattern = skill ? new RegExp(`\\$${escapeRegExp(skill.name)}\\b`, 'g') : null
  if (!skillTokenPattern) return `${reference} ${defaultPrompt}`
  const promptWithReference = defaultPrompt.replace(skillTokenPattern, reference)
  if (promptWithReference !== defaultPrompt) return `${promptWithReference} `

  return `${reference} ${defaultPrompt}`
}

export function queuePluginTrial(
  plugin: InstalledPlugin,
  options: PluginTrialOptions = {}
): boolean {
  const input = pluginTrialInput(plugin, options)
  if (!input) return false
  return queuePendingPluginTrial({
    input,
    pluginName: plugin.spec.displayName || plugin.spec.source.pluginKey,
    templates: pluginTrialTemplates(plugin, options.prompt),
    targetDeviceId: options.targetDeviceId,
    app: options.targetDeviceId ? undefined : pluginTrialApp(plugin),
    openInNewChat: options.openInNewChat === true,
  })
}

export function queuePluginPromptTrial(
  plugin: InstalledPlugin,
  prompt: string,
  { openInNewChat = false }: PluginTrialOptions = {}
): boolean {
  const pluginPath = pluginMentionPath(plugin)
  const pluginName = plugin.spec.displayName || plugin.spec.source.pluginKey
  const normalizedPrompt = prompt.trim()
  if (!pluginPath || !pluginName || !normalizedPrompt) return false
  const reference = `[$${pluginName}](${pluginPath})`
  registerPluginMentionIcon(plugin, reference)
  return queuePendingPluginTrial({
    input: `${reference} ${normalizedPrompt}`,
    pluginName,
    templates: pluginTrialTemplates(plugin, normalizedPrompt),
    app: pluginTrialApp(plugin),
    openInNewChat,
  })
}

export function queuePluginReferenceTrial({
  pluginName,
  marketplaceName,
  displayName,
  templates = [],
  prompt,
  openInNewChat = false,
  targetProject,
  targetWorkspace,
  developmentPreview,
}: PluginReferenceTrial): boolean {
  const normalizedPluginName = pluginName.trim()
  const normalizedMarketplaceName = marketplaceName.trim()
  const normalizedDisplayName = displayName.trim()
  if (!normalizedPluginName || !normalizedMarketplaceName || !normalizedDisplayName) return false
  const normalizedPrompt = prompt?.trim()
  const reference = `[$${normalizedDisplayName}](plugin://${normalizedPluginName}@${normalizedMarketplaceName})`

  return queuePendingPluginTrial({
    input: normalizedPrompt ? `${reference} ${normalizedPrompt}` : `${reference} `,
    pluginName: normalizedDisplayName,
    templates,
    openInNewChat,
    targetProject,
    targetWorkspace,
    developmentPreview,
  })
}

function takeTrial() {
  const storage = window.sessionStorage
  const [first, last] = trialRange()
  const slot = trialSlot(first)
  const raw = storage.getItem(slot)
  if (raw === null) {
    if (last) throw new Error('Missing pending plugin trial')
    return null
  }
  if (first < last) {
    storage.setItem(TRIAL_RANGE_KEY, JSON.stringify([first + 1, last]))
  } else if (last) storage.removeItem(TRIAL_RANGE_KEY)
  storage.removeItem(slot)
  return raw
}

export function consumePluginTrial(): PendingPluginTrial | null {
  try {
    const raw = takeTrial()
    if (raw === null) return null
    const payload = JSON.parse(raw) as Partial<PendingPluginTrial>
    if (typeof payload.input !== 'string' || !payload.input.trim()) return null
    if (!validTrialPreview(payload)) return null
    return {
      input: payload.input,
      developmentPreview: payload.developmentPreview,
      pluginName: typeof payload.pluginName === 'string' ? payload.pluginName : '',
      templates: Array.isArray(payload.templates) ? payload.templates : [],
      app:
        payload.app &&
        typeof payload.app === 'object' &&
        typeof payload.app.id === 'string' &&
        typeof payload.app.name === 'string'
          ? payload.app
          : undefined,
      openInNewChat: payload.openInNewChat === true,
      targetDeviceId:
        typeof payload.targetDeviceId === 'string'
          ? payload.targetDeviceId.trim() || undefined
          : undefined,
      targetProject:
        payload.targetProject &&
        typeof payload.targetProject === 'object' &&
        typeof payload.targetProject.id === 'number' &&
        typeof payload.targetProject.name === 'string'
          ? (payload.targetProject as ProjectWithTasks)
          : undefined,
      targetWorkspace:
        payload.targetWorkspace &&
        typeof payload.targetWorkspace === 'object' &&
        typeof payload.targetWorkspace.deviceId === 'string' &&
        payload.targetWorkspace.deviceId.trim() &&
        typeof payload.targetWorkspace.path === 'string' &&
        payload.targetWorkspace.path.trim()
          ? {
              deviceId: payload.targetWorkspace.deviceId.trim(),
              path: payload.targetWorkspace.path.trim(),
            }
          : undefined,
    }
  } catch {
    console.warn('[Wework] Invalid queued plugin trial')
    return null
  }
}

export function consumePluginTrialInput(): string | null {
  return consumePluginTrial()?.input ?? null
}

// Claim the entire handoff when the destination tab becomes active. A different
// tab must not take the remaining drafts while this tab is opening a preview.
export function createPluginTrialInbox() {
  const waiting = new Map<number, PendingPluginTrial>()
  let first = 0
  return (busy: boolean, resume: () => void) => {
    for (let trial = consumePluginTrial(); trial; trial = consumePluginTrial()) {
      waiting.set(first + waiting.size, trial)
    }
    if (busy || !waiting.size) return null
    const trial = waiting.get(first)!
    waiting.delete(first++)
    if (!waiting.size) first = 0
    else if (!trial.developmentPreview) queueMicrotask(resume)
    return trial
  }
}

export function devicePluginSkillsChangedEvent(deviceId: string) {
  return 'wework:device-plugin-skills-changed:' + deviceId
}

export function notifyLocalPluginSkillsChanged() {
  window.dispatchEvent(new Event(LOCAL_PLUGIN_SKILLS_CHANGED_EVENT))
}

// Blank chat IDs are local to a workspace draft store.
function dismissedGuideKey(storageScope: string | undefined, scopeKey: string, pluginName: string) {
  return (
    'wework:dismissed-trial-guide:' +
    JSON.stringify([storageScope, scopeKey, pluginName.trim().toLowerCase()])
  )
}

export function dismissTrialGuide(
  storageScope: string | undefined,
  scopeKey: string,
  pluginName: string
): void {
  try {
    window.sessionStorage.setItem(dismissedGuideKey(storageScope, scopeKey, pluginName), '1')
  } catch {
    // The composer can still dismiss the guide without session storage.
  }
}

export function shouldShowPluginTrialGuide(
  storageScope: string | undefined,
  scopeKey: string,
  pluginName: string
): boolean {
  if (getPluginUseCount30d(pluginName) !== 0) return false
  try {
    return (
      window.sessionStorage.getItem(dismissedGuideKey(storageScope, scopeKey, pluginName)) === null
    )
  } catch {
    return true
  }
}

export {
  buildTrialTemplatePrompt,
  buildContextualPluginPrompt,
  buildRefinedPluginPrompt,
} from '@wegent/chat-core/composer-plugin-trial'

export function queueStandaloneSkillTrial(
  skill: Pick<LocalDeviceSkill, 'name' | 'path'>,
  targetWorkspace?: PendingPluginTrial['targetWorkspace']
) {
  return queuePendingPluginTrial({
    input: localSkillReference(skill),
    pluginName: skill.name,
    templates: [],
    openInNewChat: true,
    targetWorkspace,
  })
}
