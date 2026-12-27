import { platformKeybindings, type KeybindingOverride } from '../shared/workbench-keybindings.js'
import { normalizeKeybinding } from '../shared/workbench-shortcut-keys.js'
import { isAbsolute } from 'node:path'
import type { SmartAppManager, SmartAppInstallation } from './smart-app-manager.js'
import type { DesktopRuntime } from '../runtime/desktop-runtime.js'
import type { CoreDshPlugin } from '../runtime/core-dsh-plugin-manager.js'

import { workbenchDefaults } from '../shared/workbench-defaults.js'

type Key = keyof typeof workbenchDefaults
type Rule =
  | { type: 'boolean' }
  | { type: 'string'; minLength: number }
  | { enum: readonly (string | number | null)[] }
  | { type: 'integer'; minimum: number; maximum: number }
  | { type: 'shortcut' }
  | { type: 'absolutePath'; nullable: true }
  | {
      type: 'object'
      nullable: true
      required: readonly string[]
      properties: Schema
      additionalProperties: false
    }
  | { type: 'object'; additionalProperties: { type: 'string' } }
type NonBoolean = { [K in Key]: (typeof workbenchDefaults)[K] extends boolean ? never : K }[Key]
const modelType = { enum: ['public', 'user', 'runtime', 'group', null] } as const
const model = {
  type: 'object',
  nullable: true,
  required: ['modelName'],
  additionalProperties: false,
  properties: {
    modelName: { type: 'string', minLength: 1 },
    modelType,
    options: { type: 'object', additionalProperties: { type: 'string' } },
  },
} as const
const rules: Record<NonBoolean, Rule> = {
  supervisorModelSelection: model,
  projectAiModelSelection: model,
  friendlyTaskTitleModel: {
    ...model,
    required: ['modelName', 'executionModelId'],
    properties: {
      ...model.properties,
      executionModelId: model.properties.modelName,
      executionModelType: modelType,
    },
  },
  browserDownloadDirectory: { type: 'absolutePath', nullable: true },
  appearanceMode: { enum: ['light', 'dark', 'system'] },
  language: { enum: ['zh-CN', 'en', 'system'] },
  supervisorPrinciples: { type: 'string', minLength: 0 },
  supervisorIntervalSeconds: { enum: [10, 30, 60, 300] },
  contextCompactionThreshold: { type: 'integer', minimum: 1, maximum: 100 },
  browserExternalLinkTarget: { enum: ['system', 'wework'] },
  browserLocalLinkTarget: { enum: ['system', 'wework'] },
  appshotsShortcut: { type: 'shortcut' },
  popoutWindowShortcut: { type: 'shortcut' },
}
const keys = Object.keys(workbenchDefaults) as Key[]
type Schema = Record<string, Rule>
const schema: Schema = Object.fromEntries(
  keys.map(key => [key, rules[key as NonBoolean] ?? { type: 'boolean' }])
)

function valid(schema: Schema, key: string, value: unknown): boolean {
  if (!Object.hasOwn(schema, key)) return false
  const rule = schema[key]
  if ('enum' in rule) return rule.enum.some(choice => choice === value)
  if (rule.type === 'object') {
    if (value === null) return 'nullable' in rule && rule.nullable
    if (typeof value !== 'object' || Array.isArray(value)) return false
    if (!('properties' in rule))
      return Object.values(value).every(option => typeof option === rule.additionalProperties.type)
    return (
      rule.required.every(field => Object.hasOwn(value, field)) &&
      Object.entries(value).every(([field, item]) => valid(rule.properties, field, item))
    )
  }
  if (rule.type === 'absolutePath')
    return (
      value === null || (typeof value === 'string' && !value.includes('\0') && isAbsolute(value))
    )
  if (rule.type === 'integer')
    return (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= rule.minimum &&
      value <= rule.maximum
    )
  if (rule.type === 'shortcut')
    return value === null || (typeof value === 'string' && value.length <= 100 && !!value.trim())
  if (rule.type === 'string')
    return typeof value === 'string' && value.trim().length >= rule.minLength
  return typeof value === 'boolean'
}

type Preferences = Record<string, unknown>
export class InvalidSettings extends Error {}

export async function workbenchSettings(
  args: Preferences,
  read: () => Promise<{ readable: boolean; preferences: Preferences }>,
  update: (patch: Preferences) => Promise<Preferences>,
  services?: SettingsServices
) {
  const scope = args.scope ?? 'desktop'
  if (scope === 'app_package') return appPackage(args, services)
  if (scope === 'keyboard') return keyboardSettings(args, services)
  if (scope !== 'desktop' && scope !== 'smart_app' && scope !== 'plugin')
    throw new InvalidSettings()
  const fields = scope === 'desktop' ? schema : resources[scope].schema
  if (Object.hasOwn(args, 'patch')) {
    const patch = args.patch
    if (
      !patch ||
      typeof patch !== 'object' ||
      Array.isArray(patch) ||
      !Object.keys(patch).length ||
      !Object.entries(patch).every(([key, value]) => valid(fields, key, value))
    )
      throw new InvalidSettings()
  }
  const patch = args.patch as Preferences | undefined
  if (scope !== 'desktop') {
    if (!services) throw new Error('Missing desktop services')
    const target = args.target
    if (target !== undefined && (typeof target !== 'string' || !target.trim()))
      throw new InvalidSettings()
    if (patch && !target) throw new InvalidSettings()
    const settings = await resources[scope].resolve(
      services,
      target,
      patch,
      Number(args.offset ?? 0)
    )
    return { settings, schema: fields }
  }
  if (args.target !== undefined) throw new InvalidSettings()
  let saved: Preferences
  if (patch) saved = await update(patch)
  else {
    const snapshot = await read()
    if (!snapshot.readable) throw new Error('Unreadable preferences')
    saved = snapshot.preferences
  }
  return {
    settings: Object.fromEntries(
      keys.map(key => [key, valid(schema, key, saved[key]) ? saved[key] : workbenchDefaults[key]])
    ),
    schema,
  }
}

export async function publishPreferences(
  operation: Promise<Preferences>,
  setSleep: (enabled: boolean) => void,
  publish: (type: string, preferences: Preferences) => void
) {
  const updated = await operation
  if (typeof updated.preventSleepWhileTasksRunning === 'boolean')
    setSleep(updated.preventSleepWhileTasksRunning)
  publish('preferences.changed', updated)
  return updated
}

interface SettingsServices {
  notifyKeybindings: () => void
  verify: () => Promise<void>
  apps: Pick<
    SmartAppManager,
    'readSettings' | 'update' | 'inspectInstallation' | 'exportToDownloads'
  > | null
  plugins: Pick<
    DesktopRuntime,
    'requestExecutor' | 'pluginSettingsPage' | 'setCoreDshPluginEnabled'
  > | null
}

function appSettings(app: SmartAppInstallation) {
  return {
    id: app.id,
    displayName: app.manifest.displayName,
    modelKey: app.modelKey,
    resident: app.resident,
    source: app.source,
    state: app.state,
    version: app.manifest.version,
  }
}
function pluginSettings(plugin: CoreDshPlugin) {
  return {
    id: plugin.name,
    displayName: plugin.displayName,
    enabled: plugin.enabled,
    canToggle: plugin.canToggle,
  }
}
function selectResource<T extends { id: string }>(items: T[], target?: string, offset = 0) {
  if (!target)
    return {
      items: items.slice(0, pageSize),
      nextOffset: items.length > pageSize ? offset + pageSize : null,
    }
  const item = items.find(item => item.id === target)
  if (!item) throw new InvalidSettings()
  return item
}

const pageSize = 25
interface Resource {
  schema: Schema
  resolve(
    services: SettingsServices,
    target?: string,
    patch?: Preferences,
    offset?: number
  ): Promise<Preferences>
}
const resources: Record<'smart_app' | 'plugin', Resource> = {
  smart_app: {
    schema: { resident: { type: 'boolean' }, modelKey: { type: 'string', minLength: 1 } },
    async resolve({ apps, verify }, target, patch, offset = 0) {
      if (!apps) throw new Error('Smart apps unavailable')
      if (target && patch) return appSettings(await apps.update(target, patch, verify))
      return selectResource(
        (await apps.readSettings(target, offset, pageSize + 1)).map(appSettings),
        target,
        offset
      )
    },
  },
  plugin: {
    schema: { enabled: { type: 'boolean' } },
    async resolve({ plugins, verify }, target, patch, offset = 0) {
      if (!plugins) throw new Error('Plugins unavailable')
      if (target && patch) {
        const updated = await plugins.setCoreDshPluginEnabled(
          target,
          patch.enabled === true,
          verify
        )
        return selectResource(updated.map(pluginSettings), target)
      }
      const page = await plugins.pluginSettingsPage(target, offset, pageSize)
      const items = page.items.map(pluginSettings)
      return target ? selectResource(items, target) : { items, nextOffset: page.nextOffset }
    },
  },
}

async function keyboardSettings(args: Preferences, services?: SettingsServices) {
  const runtime = services?.plugins
  if (!runtime || !services) throw new Error('Desktop runtime unavailable')
  if (args.target !== undefined || args.offset !== undefined) throw new InvalidSettings()
  const defaults = platformKeybindings(process.platform === 'win32')
  const schema = Object.fromEntries(
    defaults.map(({ command, defaultKey }) => [
      command,
      { type: 'shortcut', defaultKey, nullable: true },
    ])
  )
  type Bindings = { keybindings: KeybindingOverride[]; changed?: boolean }
  let saved: Bindings
  const patch = args.patch
  if (patch !== undefined) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length)
      throw new InvalidSettings()
    const overrides: Preferences = {}
    for (const [command, raw] of Object.entries(patch)) {
      if (
        !Object.hasOwn(schema, command) ||
        (raw !== null && (typeof raw !== 'string' || raw.length > 100))
      )
        throw new InvalidSettings()
      const key = raw === null ? null : normalizeKeybinding(raw)
      if (
        key !== null &&
        (!key ||
          /^(Command|Control|Alt|Shift)$/.test(key) ||
          key.split('+').length !== raw.split('+').length)
      )
        throw new InvalidSettings()
      overrides[command] = key === normalizeKeybinding(schema[command].defaultKey) ? null : { key }
    }
    await services.verify()
    saved = await runtime.requestExecutor<Bindings>('runtime.keybindings.update', {
      overrides,
    })
    if (saved.changed) services.notifyKeybindings()
  } else saved = await runtime.requestExecutor<Bindings>('runtime.keybindings.get')
  const settings: Preferences = Object.fromEntries(
    defaults.map(item => [item.command, item.defaultKey])
  )
  for (const item of saved.keybindings) {
    if (Object.hasOwn(schema, item.command) && (item.key === null || typeof item.key === 'string'))
      settings[item.command] = item.key
  }
  return { schema, settings }
}

const exporting = new Set<string>()
async function appPackage(args: Preferences, services?: SettingsServices) {
  const id = args.target
  if (!services?.apps || typeof id !== 'string' || !id.trim() || args.offset !== undefined)
    throw new InvalidSettings()
  const schema = {
    exportToDownloads: {
      enum: [true],
      description: 'Export one local archive. Check Downloads before retrying a timeout.',
    },
  }
  const patch = args.patch
  if (patch !== undefined) {
    if (
      !patch ||
      typeof patch !== 'object' ||
      Object.keys(patch).length !== 1 ||
      !('exportToDownloads' in patch) ||
      patch.exportToDownloads !== true
    )
      throw new InvalidSettings()
    if (exporting.has(id)) throw new Error('Export in progress')
    exporting.add(id)
    try {
      await services.verify()
      const { destinationPath, sizeBytes, sha256 } = await services.apps.exportToDownloads(
        id,
        services.verify
      )
      return { schema, settings: { id, destinationPath, sizeBytes, sha256 } }
    } finally {
      exporting.delete(id)
    }
  }
  const [app] = await services.apps.readSettings(id, 0, 1)
  const report = app.source === 'linked' ? await services.apps.inspectInstallation(app) : null
  const verification = report
    ? { status: report.status, finishedAt: report.finishedAt, issues: report.issues.length }
    : null
  return { schema, settings: { ...appSettings(app), verification, exporting: exporting.has(id) } }
}
