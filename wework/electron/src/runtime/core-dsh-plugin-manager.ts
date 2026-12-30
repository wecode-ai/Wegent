import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  access,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, toNamespacedPath } from 'node:path'
import { parse } from 'yaml'
import { sha256 } from './component-content-hash.js'
import { runtimeNodeArgs } from './electron-node-runtime.js'
import { recordReleaseDiagnostic } from './release-diagnostics.js'
import { terminateProcessTree } from './runtime-supervisor.js'

const PROFILE_NAME = 'wework-core'
const STATE_FILE = '.wework-core-plugins.json'
const SNAPSHOT_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'cordis.patch.yml',
  STATE_FILE,
] as const

export const IMMUTABLE_CORE_DSH_PLUGINS = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@wework/dsh-browser-auth',
  '@wegent/dsh-app-wework',
  '@wegent/dsh-electron-host',
  '@wegent/dsh-executor-runtime',
  '@wegent/dsh-terminal-runtime',
  '@wegent/dsh-plugin-runtime',
  '@wegent/dsh-connection-host',
  '@wegent/dsh-coordination-runtime',
  '@wegent/dsh-wework-plugin-developer',
])

export interface CoreDshPlugin {
  name: string
  displayName: string
  description: string
  version: string
  requestedSpec: string
  enabled: boolean
  immutable: boolean
  homepage: string
  repository: string
  canUpdate: boolean
  canToggle: boolean
  canUninstall: boolean
  loadFailed?: boolean
}

interface ProfileManifest {
  dependencies?: Record<string, string>
  dsh?: {
    profile?: {
      bundles?: string[]
    }
  }
  [key: string]: unknown
}

interface PluginState {
  version: 1
  order: string[]
  disabled: string[]
}

interface PackageManifest {
  name?: string
  displayName?: string
  description?: string
  version?: string
  homepage?: string
  repository?: string | { url?: string }
  wework?: {
    codexPlugin?: string
  }
  dsh?: {
    bundle?: {
      patch?: string | string[]
    }
  }
}

export interface StartupPluginEntry {
  id: string
  name: string
  disabled: true
}

export interface CoreDshDevelopmentPlugin {
  name: string
  displayName: string
  description: string
  version: string
  sourceRoot: string
}

interface CommandResult {
  stdout: string
  stderr: string
}

type CommandRunner = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
) => Promise<CommandResult>

export interface CoreDshPluginManagerOptions {
  dshHome: string
  runtimeRoot: string
  dshEntry: string
  nodeCommand: string
  environment: NodeJS.ProcessEnv
  runCommand?: CommandRunner
  confirmInstall?: (request: CoreDshPluginInstallRequest) => Promise<boolean>
  failedPlugins?: ReadonlySet<string>
  managedPackages?: ReadonlySet<string>
  onPluginMutated?: (name: string) => void
}

export interface CoreDshPackageIdentity {
  name: string
  version: string
  sha256: string
}

export interface CoreDshPluginInstallRequest {
  action: 'install' | 'update' | 'temporary'
  spec: string
}

export async function authorizeCoreDshPluginInstall(
  request: CoreDshPluginInstallRequest,
  confirm: CoreDshPluginManagerOptions['confirmInstall']
): Promise<void> {
  if (!(await confirm?.(request))) throw new Error('Core plugin installation was cancelled')
}

export class CoreDshPluginManager {
  private readonly profileRoot: string
  private readonly runCommand: CommandRunner
  private operation: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: CoreDshPluginManagerOptions) {
    this.profileRoot = join(options.dshHome, 'profiles', PROFILE_NAME)
    this.runCommand = options.runCommand ?? runCommand
  }

  list(): Promise<CoreDshPlugin[]> {
    return this.serial(() => this.readInventory())
  }

  settingsPage(target: string | undefined, offset: number, count: number) {
    return this.serial(() => this.inventoryPage(target, offset, count))
  }

  startupPluginEntries(name: string): Promise<StartupPluginEntry[]> {
    return this.serial(async () => {
      if (IMMUTABLE_CORE_DSH_PLUGINS.has(name) || this.options.managedPackages?.has(name)) return []
      if (!(await this.readManifest()).dsh?.profile?.bundles?.includes(name)) return []
      const bundle = (await this.readPackage(name))?.dsh?.bundle?.patch
      if (!bundle) return []
      const root = await realpath(this.packageRoot(name))
      const entries: StartupPluginEntry[] = []
      for (const file of Array.isArray(bundle) ? bundle : [bundle]) {
        const path = await realpath(resolve(root, file))
        const offset = relative(root, path)
        if (offset.startsWith('..') || isAbsolute(offset)) continue
        const parsed: unknown = parse(await readFile(path, 'utf8'))
        if (!Array.isArray(parsed)) continue
        for (const item of parsed) {
          if (!Array.isArray(item?.insert)) continue
          for (const entry of item.insert) {
            if (entry?.name === name && typeof entry.id === 'string') {
              entries.push({ id: entry.id, name, disabled: true })
            }
          }
        }
      }
      return entries
    })
  }

  install(spec: string, expected?: CoreDshPackageIdentity): Promise<CoreDshPlugin[]> {
    const expectedName = expected?.name
    logPluginCommand(this.options.environment, { stage: 'install-requested' })
    return this.mutate(
      async () => {
        const before = await this.readManifest()
        const beforeNames = new Set(Object.keys(before.dependencies ?? {}))
        await this.runPnpm(['add', spec.trim()])
        const after = await this.readManifest()
        const added = Object.keys(after.dependencies ?? {}).filter(name => !beforeNames.has(name))
        if (
          expectedName &&
          [...beforeNames].some(
            name =>
              name !== expectedName && before.dependencies?.[name] !== after.dependencies?.[name]
          )
        )
          throw new Error('Installing the approved DSH package changed a different dependency')
        if (expectedName && beforeNames.has(expectedName) && !added.length) {
          await this.requireBundle(expectedName, expected?.version)
          await this.preflight()
          return expectedName
        }
        if (added.length !== 1) {
          throw new Error(
            added.length === 0
              ? 'The requested DSH plugin is already installed'
              : 'Installing one DSH plugin added multiple direct dependencies'
          )
        }
        const [name] = added
        if (expectedName && name !== expectedName)
          throw new Error('Installed DSH package identity does not match the approved package')
        await this.requireBundle(name, expected?.version)
        const state = await this.readState(after)
        state.order = [...state.order.filter(item => item !== name), name]
        state.disabled = state.disabled.filter(item => item !== name)
        await this.writeState(state)
        await this.writeActiveBundles(after, state)
        await this.preflight()
        return name
      },
      async () => {
        validateSpec(spec)
        if (expectedName) validateMutableName(expectedName)
        const previous = expectedName && (await this.readManifest()).dependencies?.[expectedName]
        await authorizeCoreDshPluginInstall(
          {
            action: previous ? 'update' : 'install',
            spec: expected
              ? `${expected.name}@${expected.version} SHA-256 ${expected.sha256}`
              : spec.trim(),
          },
          this.options.confirmInstall
        )
        if (expected && (await sha256(spec.trim())) !== expected.sha256)
          throw new Error('The DSH package no longer matches the approved SHA-256')
      }
    )
  }

  ensureDevelopmentPlugin(sourceRoot: string): Promise<CoreDshDevelopmentPlugin> {
    return this.serial(async () => {
      const source = await readDevelopmentPlugin(sourceRoot)
      const snapshot = await this.snapshot()
      try {
        await this.runPnpm(['add', `link:${source.sourceRoot}`])
        await this.requireBundle(source.name)
        const manifest = await this.readManifest()
        const state = await this.readState(manifest)
        state.order = [...state.order.filter(item => item !== source.name), source.name]
        state.disabled = state.disabled.filter(item => item !== source.name)
        await this.writeState(state)
        await this.writeActiveBundles(manifest, state)
        await this.writeDevelopmentPatch(source.sourceRoot)
        await this.preflight()
        this.options.onPluginMutated?.(source.name)
        return source
      } catch (error) {
        logPluginCommand(this.options.environment, { stage: 'rollback-started' })
        await this.restore(snapshot).catch(restoreError => {
          throw new Error(
            `${errorMessage(error)}\nProfile recovery failed: ${errorMessage(restoreError)}`
          )
        })
        logPluginCommand(this.options.environment, { stage: 'rollback-completed' })
        throw error
      }
    })
  }

  update(name: string): Promise<CoreDshPlugin[]> {
    return this.mutate(
      async () => {
        await this.runPnpm(['update', name])
        await this.requireBundle(name)
        await this.preflight()
        return name
      },
      async () => {
        validateMutableName(name)
        const manifest = await this.readManifest()
        const source = manifest.dependencies?.[name]
        if (!source) throw new Error(`${name} is not installed`)
        await authorizeCoreDshPluginInstall(
          { action: 'update', spec: `${name}@${source}` },
          this.options.confirmInstall
        )
      }
    )
  }

  setEnabled(
    name: string,
    enabled: boolean,
    verify?: () => Promise<void>
  ): Promise<CoreDshPlugin[]> {
    return this.mutate(
      async () => {
        validateMutableName(name)
        const manifest = await this.readManifest()
        if (!manifest.dependencies?.[name]) throw new Error(`${name} is not installed`)
        await this.requireBundle(name)
        const state = await this.readState(manifest)
        if (!state.order.includes(name)) state.order.push(name)
        if (verify) await verify()
        state.disabled = enabled
          ? state.disabled.filter(item => item !== name)
          : [...new Set([...state.disabled, name])]
        await this.writeState(state)
        await this.writeActiveBundles(manifest, state)
        await this.preflight()
        return name
      },
      verify,
      verify ? name : undefined
    )
  }

  uninstall(name: string): Promise<CoreDshPlugin[]> {
    return this.mutate(async () => {
      validateMutableName(name)
      const manifest = await this.readManifest()
      if (!manifest.dependencies?.[name]) throw new Error(`${name} is not installed`)
      await this.runPnpm(['remove', name])
      const next = await this.readManifest()
      const state = await this.readState(next)
      state.order = state.order.filter(item => item !== name)
      state.disabled = state.disabled.filter(item => item !== name)
      await this.writeState(state)
      await this.writeActiveBundles(next, state)
      await this.preflight()
      return name
    })
  }

  private serial<Result>(action: () => Promise<Result>): Promise<Result> {
    const next = this.operation.then(action, action)
    this.operation = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private mutate(
    action: () => Promise<string | void>,
    authorize?: () => Promise<void>,
    resultTarget?: string
  ): Promise<CoreDshPlugin[]> {
    return this.serial(async () => {
      // Cancellation must happen before the snapshot/restore transaction can run pnpm.
      await authorize?.()
      logPluginCommand(this.options.environment, { stage: 'snapshot-started' })
      const snapshot = await this.snapshot()
      try {
        logPluginCommand(this.options.environment, { stage: 'mutation-started' })
        const mutatedPlugin = await action()
        if (mutatedPlugin) this.options.onPluginMutated?.(mutatedPlugin)
        logPluginCommand(this.options.environment, { stage: 'inventory-started' })
        const inventory = await this.readInventory(resultTarget)
        logPluginCommand(this.options.environment, { stage: 'mutation-completed' })
        return inventory
      } catch (error) {
        logPluginCommand(this.options.environment, { stage: 'rollback-started' })
        await this.restore(snapshot).catch(restoreError => {
          throw new Error(
            `${errorMessage(error)}\nProfile recovery failed: ${errorMessage(restoreError)}`
          )
        })
        logPluginCommand(this.options.environment, { stage: 'rollback-completed' })
        throw error
      }
    })
  }

  private async readInventory(target?: string): Promise<CoreDshPlugin[]> {
    return (await this.inventoryPage(target, 0, Number.MAX_SAFE_INTEGER)).items
  }

  private async inventoryPage(target: string | undefined, offset: number, count: number) {
    const manifest = await this.readManifest()
    const active = new Set(manifest.dsh?.profile?.bundles ?? [])
    // State order contains only dependencies and active bundles.
    const names =
      target !== undefined
        ? active.has(target) || Object.hasOwn(manifest.dependencies ?? {}, target)
          ? [target]
          : []
        : [...new Set([...active, ...Object.keys(manifest.dependencies ?? {})])]
    const plugins = await Promise.all(
      names.slice(offset, offset + count).map(async (name): Promise<CoreDshPlugin | null> => {
        const installed = await this.readPackage(name)
        const loadFailed = this.options.failedPlugins?.has(name)
        if (!installed && !loadFailed) return null
        const immutable = IMMUTABLE_CORE_DSH_PLUGINS.has(name)
        if (!immutable && !loadFailed && !installed?.dsh?.bundle?.patch) return null
        const requestedSpec = manifest.dependencies?.[name] ?? ''
        return {
          name,
          displayName: installed?.displayName || installed?.name || name,
          description: installed?.description || '',
          version: installed?.version || '',
          requestedSpec,
          enabled: active.has(name),
          immutable,
          homepage: installed?.homepage || '',
          repository: repositoryUrl(installed?.repository),
          canUpdate: !immutable && Boolean(requestedSpec),
          canToggle: !immutable && Boolean(installed?.dsh?.bundle?.patch),
          canUninstall: !immutable && Boolean(requestedSpec),
          ...(loadFailed ? { loadFailed: true } : {}),
        }
      })
    )
    const items = plugins
      .filter((plugin): plugin is CoreDshPlugin => plugin !== null)
      .sort((left, right) => {
        if (left.immutable !== right.immutable) return left.immutable ? 1 : -1
        return left.displayName.localeCompare(right.displayName)
      })
    return { items, nextOffset: offset + count < names.length ? offset + count : null }
  }

  private async readState(manifest: ProfileManifest): Promise<PluginState> {
    const stored = await readJson(join(this.profileRoot, STATE_FILE))
    const dependencies = await this.bundleDependencies(manifest)
    const activeOrder = (manifest.dsh?.profile?.bundles ?? []).filter(
      name => !IMMUTABLE_CORE_DSH_PLUGINS.has(name)
    )
    const installed = new Set(dependencies)
    const active = new Set(activeOrder)
    const order = new Set(
      validStringArray(stored?.order) ? stored.order.filter(name => installed.has(name)) : []
    )
    for (const name of active) order.add(name)
    for (const name of installed) order.add(name)
    const disabled = validStringArray(stored?.disabled)
      ? stored.disabled.filter(name => installed.has(name))
      : dependencies.filter(name => !active.has(name))
    return { version: 1, order: [...order], disabled }
  }

  private async bundleDependencies(manifest: ProfileManifest): Promise<string[]> {
    const names = Object.keys(manifest.dependencies ?? {}).filter(
      name => !IMMUTABLE_CORE_DSH_PLUGINS.has(name)
    )
    const inspected = await Promise.all(
      names.map(async name => ({
        name,
        bundle: Boolean((await this.readPackage(name))?.dsh?.bundle?.patch),
      }))
    )
    return inspected.filter(item => item.bundle).map(item => item.name)
  }

  private async writeActiveBundles(manifest: ProfileManifest, state: PluginState): Promise<void> {
    const current = manifest.dsh?.profile?.bundles ?? []
    const dependencies = new Set(Object.keys(manifest.dependencies ?? {}))
    const installationBundles = await Promise.all(
      current.map(async name => {
        if (IMMUTABLE_CORE_DSH_PLUGINS.has(name)) return name
        if (dependencies.has(name)) return null
        const installed = await this.readRuntimePackage(name)
        return installed?.dsh?.bundle?.patch ? name : null
      })
    )
    const builtIns = installationBundles.filter((name): name is string => name !== null)
    const disabled = new Set(state.disabled)
    const enabledUsers = state.order.filter(name => dependencies.has(name) && !disabled.has(name))
    manifest.dsh = {
      ...manifest.dsh,
      profile: {
        ...manifest.dsh?.profile,
        bundles: [...builtIns, ...enabledUsers],
      },
    }
    await writeJson(join(this.profileRoot, 'package.json'), manifest)
  }

  private writeState(state: PluginState): Promise<void> {
    return writeJson(join(this.profileRoot, STATE_FILE), state)
  }

  private async requireBundle(name: string, expectedVersion?: string): Promise<void> {
    const manifest = await this.readPackage(name)
    const patch = manifest?.dsh?.bundle?.patch
    if (!manifest || typeof patch !== 'string' || !patch.trim()) {
      throw new Error(`${name} does not declare dsh.bundle.patch`)
    }
    if (expectedVersion && manifest.version !== expectedVersion)
      throw new Error('Installed DSH package version does not match the approved package')
    await access(join(this.packageRoot(name), patch))
  }

  private readManifest(): Promise<ProfileManifest> {
    return readRequiredJson(join(this.profileRoot, 'package.json'))
  }

  private async readPackage(name: string): Promise<PackageManifest | null> {
    const profilePackage = await readJson(join(this.packageRoot(name), 'package.json'))
    if (profilePackage) return profilePackage as PackageManifest
    return this.readRuntimePackage(name)
  }

  private async readRuntimePackage(name: string): Promise<PackageManifest | null> {
    const require = createRequire(await realpath(this.options.dshEntry))
    for (const directory of require.resolve.paths(name) ?? []) {
      const manifest = await readJson(join(directory, ...name.split('/'), 'package.json'))
      if (manifest) return manifest as PackageManifest
    }
    return null
  }

  private packageRoot(name: string): string {
    return join(this.profileRoot, 'node_modules', ...name.split('/'))
  }

  private async runPnpm(args: string[]): Promise<void> {
    const command = this.options.nodeCommand
    const pnpmEntry = join(this.options.runtimeRoot, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
    const commandArgs = runtimeNodeArgs(this.options.environment, [
      pnpmEntry,
      '--dir',
      this.profileRoot,
      '--store-dir',
      join(this.options.dshHome, 'pnpm-store'),
      ...args,
    ])
    await this.logManagedAssets('before-pnpm')
    try {
      await this.runCommand(command, commandArgs, this.pnpmCommandOptions())
    } catch (error) {
      throw commandError('pnpm', error)
    } finally {
      await this.logManagedAssets('after-pnpm')
    }
  }

  private async logManagedAssets(stage: string): Promise<void> {
    if (process.platform !== 'win32' || this.options.environment.VITE_WEWORK_E2E !== 'true') return
    try {
      const manifest = await this.readManifest()
      const spec = manifest.dependencies?.['@wegent/dsh-app-wework']
      if (!spec?.startsWith('file:')) return
      const path = resolve(this.profileRoot, spec.slice('file:'.length), 'web', 'assets')
      const result = await readdir(path).then(
        entries => ({ fileCount: entries.length }),
        error => ({ errorCode: (error as NodeJS.ErrnoException).code })
      )
      console.info('[core-dsh-plugins-assets]', {
        stage,
        path,
        ...result,
        target: await readlink(path).catch(error => ({ errorCode: error.code })),
        resolved: await realpath(path).catch(error => ({ errorCode: error.code })),
      })
    } catch (error) {
      console.info('[core-dsh-plugins-assets]', {
        stage,
        errorCode: (error as NodeJS.ErrnoException).code,
      })
    }
  }

  private async preflight(): Promise<void> {
    await this.runCommand(
      this.options.nodeCommand,
      runtimeNodeArgs(this.options.environment, [
        this.options.dshEntry,
        '--profile',
        PROFILE_NAME,
        '--dump-config',
      ]),
      this.preflightCommandOptions()
    ).catch(error => {
      throw commandError('DSH profile validation', error)
    })
  }

  private async writeDevelopmentPatch(sourceRoot: string): Promise<void> {
    const patch = [
      '- id: client-hmr',
      '  disabled: false',
      '- id: hmr',
      '  disabled: false',
      '  config:',
      '    root:',
      `      - ${JSON.stringify(sourceRoot)}`,
      '    ignored:',
      "      - '**/node_modules'",
      "      - '**/.git'",
      '    debounce: 100',
      '',
    ].join('\n')
    await writeFile(join(this.profileRoot, 'cordis.patch.yml'), patch, { mode: 0o600 })
  }

  private pnpmCommandOptions(): { cwd: string; env: NodeJS.ProcessEnv } {
    return this.commandOptions(this.profileRoot)
  }

  private preflightCommandOptions(): { cwd: string; env: NodeJS.ProcessEnv } {
    return this.commandOptions(this.options.runtimeRoot)
  }

  private commandOptions(cwd: string): { cwd: string; env: NodeJS.ProcessEnv } {
    return {
      cwd,
      env: {
        ...this.options.environment,
        DSH_HOME: this.options.dshHome,
      },
    }
  }

  private async snapshot(): Promise<Map<string, Buffer | null>> {
    const snapshot = new Map<string, Buffer | null>()
    for (const name of SNAPSHOT_FILES) {
      snapshot.set(name, await readBuffer(join(this.profileRoot, name)))
    }
    return snapshot
  }

  private async restore(snapshot: Map<string, Buffer | null>): Promise<void> {
    await mkdir(this.profileRoot, { recursive: true, mode: 0o700 })
    for (const [name, content] of snapshot) {
      const path = join(this.profileRoot, name)
      if (content === null) await rm(path, { force: true })
      else await writeFile(path, content, { mode: 0o600 })
    }
    if (snapshot.get('pnpm-lock.yaml')) {
      await this.runPnpm(['install', '--frozen-lockfile'])
    }
  }
}

export async function validateCoreDshDevelopmentPlugin(
  sourceRoot: string
): Promise<CoreDshDevelopmentPlugin> {
  return readDevelopmentPlugin(sourceRoot)
}

function validateSpec(spec: string): void {
  const value = spec.trim()
  if (
    typeof spec !== 'string' ||
    !value ||
    spec.length > 2048 ||
    value.startsWith('-') ||
    /^(?:\.{1,2}(?:[\\/]|$)|(?:file|link):\.{1,2}(?:[\\/]|$))/.test(value) ||
    /[\r\n\0]/.test(spec)
  ) {
    throw new Error('Enter a valid DSH plugin package, Git URL, or absolute local directory')
  }
}

function validateMutableName(name: string): void {
  if (typeof name !== 'string' || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) {
    throw new Error('Invalid DSH plugin name')
  }
  if (IMMUTABLE_CORE_DSH_PLUGINS.has(name)) {
    throw new Error(`${name} is a built-in Core DSH plugin`)
  }
}

async function readDevelopmentPlugin(sourceRoot: string): Promise<CoreDshDevelopmentPlugin> {
  const input = sourceRoot.trim()
  if (!input || !isAbsolute(input)) {
    throw new Error('Wework plugin development requires an absolute source directory')
  }
  const root = resolve(input)
  const manifest = (await readRequiredJson(join(root, 'package.json'))) as PackageManifest
  const name = manifest.name?.trim() ?? ''
  validateMutableName(name)
  const declaration = manifest.dsh?.bundle?.patch
  const patch = typeof declaration === 'string' ? declaration.trim() : ''
  if (!patch) throw new Error(`${name} does not declare dsh.bundle.patch`)
  const patchPath = resolve(root, patch)
  if (relative(root, patchPath).startsWith('..') || isAbsolute(relative(root, patchPath))) {
    throw new Error(`${name} declares a dsh.bundle.patch outside the plugin directory`)
  }
  if (!(await stat(patchPath)).isFile()) {
    throw new Error(`${name} declares a dsh.bundle.patch that is not a file`)
  }
  await validateNestedCodexPlugin(root, manifest)
  return {
    name,
    displayName: manifest.displayName?.trim() || name,
    description: manifest.description?.trim() || '',
    version: manifest.version?.trim() || '',
    sourceRoot: root,
  }
}

async function validateNestedCodexPlugin(root: string, manifest: PackageManifest): Promise<void> {
  const declaredPath = manifest.wework?.codexPlugin?.trim()
  if (!declaredPath) return
  const codexPluginRoot = resolve(root, declaredPath)
  const nestedPath = relative(root, codexPluginRoot)
  if (nestedPath.startsWith('..') || isAbsolute(nestedPath)) {
    throw new Error(`${manifest.name} declares wework.codexPlugin outside the plugin directory`)
  }
  const codexManifest = (await readRequiredJson(
    join(codexPluginRoot, '.codex-plugin', 'plugin.json')
  )) as { name?: unknown }
  if (typeof codexManifest.name !== 'string' || !codexManifest.name.trim()) {
    throw new Error(`${manifest.name} has an invalid nested Codex plugin manifest`)
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

async function readRequiredJson<Value>(path: string): Promise<Value> {
  const value = await readJson(path)
  if (!value) throw new Error(`Required Core DSH profile file is unavailable: ${path}`)
  return value as Value
}

function writeJson(path: string, value: unknown): Promise<void> {
  return writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

function validStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function repositoryUrl(value: PackageManifest['repository']): string {
  if (typeof value === 'string') return value
  return typeof value?.url === 'string' ? value.url : ''
}

async function readBuffer(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch {
    return null
  }
}

function commandOutput(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  const detail = error as { stdout?: string; stderr?: string }
  return `${detail.stdout ?? ''}\n${detail.stderr ?? ''}`
}

function commandError(stage: string, error: unknown): Error {
  const output = redactDiagnostics(commandOutput(error).trim())
  return new Error(
    output ? `${stage} failed\n${output.slice(-8_000)}` : `${stage} failed: ${errorMessage(error)}`
  )
}

function redactDiagnostics(value: string): string {
  return value
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/(\bBearer\s+)[^\s'"]+/gi, '$1[redacted]')
    .replace(
      /(["']?(?:token|password|authorization|_authToken)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s]+)/gi,
      '$1[redacted]'
    )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function logPluginCommand(environment: NodeJS.ProcessEnv, fields: Record<string, unknown>): void {
  if (environment.VITE_WEWORK_E2E === 'true') {
    recordReleaseDiagnostic('core-plugin-command', fields, true)
    console.info('[core-dsh-plugin-command]', fields)
  }
}

function packageManagerProgress(output: string): Record<string, number | string[]> {
  const progress = [
    ...output.matchAll(/Progress: resolved (\d+), reused (\d+), downloaded (\d+), added (\d+)/g),
  ].at(-1)
  const knownCodes = [
    'EAI_AGAIN',
    'ECONNRESET',
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ENOTFOUND',
    'ERR_PNPM_META_FETCH_FAIL',
    'ERR_PNPM_FETCH_FAILED',
    'ERR_PNPM_NO_MATCHING_VERSION',
    'ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED',
    'ERR_PNPM_TARBALL_INTEGRITY',
    ...[400, 401, 403, 404, 429, 500, 502, 503, 504].map(code => `ERR_PNPM_FETCH_${code}`),
  ]
  return {
    ...(progress
      ? {
          resolved: Number(progress[1]),
          reused: Number(progress[2]),
          downloaded: Number(progress[3]),
          added: Number(progress[4]),
        }
      : {}),
    errorCodes: knownCodes.filter(code => new RegExp(`\\b${code}\\b`).test(output)),
  }
}

function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const phase = args.includes('--dump-config') ? 'profile-validation' : 'package-manager'
    logPluginCommand(options.env, { stage: 'command-spawning', phase, command, cwd: options.cwd })
    const child = spawn(command, args, {
      cwd: toNamespacedPath(options.cwd),
      env: options.env,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    logPluginCommand(options.env, { stage: 'command-started', phase, pid: child.pid })
    let stdout = ''
    let stderr = ''
    let settled = false
    let streamError: Error | undefined
    const timeout = setTimeout(() => {
      logPluginCommand(options.env, {
        stage: 'command-timed-out',
        phase,
        elapsedMs: Date.now() - startedAt,
      })
      fail(Object.assign(new Error(`${command} timed out`), { code: 'ETIMEDOUT' }), true)
    }, 120_000)
    timeout.unref()
    child.stdout.on('data', chunk => {
      stdout += chunk
      if (phase === 'package-manager')
        logPluginCommand(options.env, {
          stage: 'command-output',
          phase,
          stream: 'stdout',
          bytes: Buffer.byteLength(stdout),
          ...packageManagerProgress(stdout),
        })
    })
    child.stderr.on('data', chunk => {
      stderr += chunk
      logPluginCommand(options.env, {
        stage: 'command-output',
        phase,
        stream: 'stderr',
        bytes: Buffer.byteLength(stderr),
        ...(phase === 'package-manager' ? packageManagerProgress(stderr) : {}),
      })
    })
    const fail = (error: Error, stop = false): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      logPluginCommand(options.env, {
        stage: 'command-failed',
        phase,
        code: (error as NodeJS.ErrnoException).code,
        message: error.message,
        elapsedMs: Date.now() - startedAt,
      })
      const failure = Object.assign(error, { stdout, stderr })
      if (stop && child.pid) {
        void terminateProcessTree(child, 1000).then(
          () => reject(failure),
          cleanupError =>
            reject(
              Object.assign(
                new AggregateError(
                  [failure, cleanupError],
                  `${failure.message}; command cleanup failed: ${errorMessage(cleanupError)}`
                ),
                { stdout, stderr }
              )
            )
        )
      } else reject(failure)
    }
    const streamFailed = (error: Error) => {
      const failure = (streamError ??= error)
      // A failed Windows spawn also reports disconnected stdio pipes. Let the
      // process error from the same tick preserve its original failure code.
      queueMicrotask(() => {
        fail(failure, true)
      })
    }
    child.once('error', fail)
    child.stdout.once('error', streamFailed)
    child.stderr.once('error', streamFailed)
    child.once('close', code => {
      if (settled) return
      if (streamError) {
        fail(streamError)
        return
      }
      settled = true
      clearTimeout(timeout)
      logPluginCommand(options.env, {
        stage: 'command-exited',
        phase,
        code,
        elapsedMs: Date.now() - startedAt,
      })
      if (code === 0) resolve({ stdout, stderr })
      else
        reject(Object.assign(new Error(`${command} exited with code ${code}`), { stdout, stderr }))
    })
  })
}
