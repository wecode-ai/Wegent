import { ZipArchive } from 'archiver'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { copyFile, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type {
  WorkbenchRuntimeLaunch,
  WorkbenchRuntimeSnapshot,
} from '../runtime/workbench-runtime.js'
import { HostCapabilityError } from './capability-router.js'
import { cloudFetch } from './cloud-http.js'
import {
  materializeManifestPackages,
  prepareWorkbenchDshLaunch,
  WORKBENCH_DSH_VERSION,
  type WorkbenchAppManifest,
} from '../runtime/workbench-dsh-runtime.js'
import {
  copySmartAppDirectorySafe,
  extractSmartAppArchive,
  findSmartAppManifestRoot,
  isSafeSmartAppRelativePath,
  MAX_SMART_APP_ARCHIVE_BYTES,
  readSmartAppManifest,
  requiredSmartAppDirectory,
  validateSmartAppPackageDirectory,
} from './smart-app-package-validator.js'
import {
  scaffoldSmartApp,
  SMART_APP_TEMPLATES,
  type SmartAppTemplate,
} from './smart-app-scaffold.js'
import { SmartAppVerifier, type SmartAppPackResult } from './smart-app-verifier.js'
import type { SmartAppStopMode } from '../shared/smart-app-route.js'
import type { SmartAppWindows } from './smart-app-windows.js'
import type { SmartAppVerificationReport } from './smart-app-verification-types.js'
import { ensureDirectory } from './ensure-directory.js'
import { observeSmartAppInstall } from './smart-app-install-diagnostics.js'
import { decideDecisionModelGrant } from './smart-app-capability-policy.js'

export interface SmartAppInstallation {
  id: string
  manifest: WorkbenchAppManifest
  packagePath: string
  sha256: string
  modelKey: string | null
  resident: boolean
  runtimeVersion: string | null
  state: 'installed' | 'running' | 'failed'
  webUrl: string | null
  error: string | null
  smartAppId?: number | null
  releaseId?: number | null
  source: 'managed' | 'linked' | 'market'
  /**
   * Capabilities Wework has authorized for this installation. Declaring the
   * capability in the manifest is the whole contract: install provenance
   * (managed / linked / market) does not gate it.
   */
  grantedCapabilities: {
    decisionModel: boolean
  }
}

export interface SmartAppPreview {
  valid: boolean
  archivePath: string
  sha256: string
  manifest: WorkbenchAppManifest | null
  issues: string[]
}

export interface SmartAppExport {
  archivePath: string
  sha256: string
  sizeBytes: number
  manifest: WorkbenchAppManifest
}

export interface SmartAppSavedExport extends SmartAppExport {
  destinationPath: string
}

export interface SmartAppRuntimeHost {
  open(launch: WorkbenchRuntimeLaunch): Promise<WorkbenchRuntimeSnapshot>
  close(tabId: string): Promise<void>
  runtime(tabId: string): WorkbenchRuntimeSnapshot | null
  unregister(
    route: 'harness_proxy' | 'harness_context' | 'decision_proxy',
    token: string
  ): Promise<void>
}

export interface SmartAppManagerOptions {
  windows: SmartAppWindows
  dataDirectory: string
  documentsDirectory: () => string
  downloadsDirectory: () => string
  logDirectory: string
  runtimeRoot: string
  environment: NodeJS.ProcessEnv
  runtimeHost: () => SmartAppRuntimeHost | null
  verificationService?: SmartAppVerificationService
}

export interface SmartAppVerificationService {
  verify(projectRoot: string): Promise<SmartAppVerificationReport>
  inspect(projectRoot: string): Promise<SmartAppVerificationReport | null>
  pack(projectRoot: string, archivePath: string): Promise<SmartAppPackResult>
}

const DECISION_ROUTER_PROTOCOL_VERSION = 1
const DECISION_ROUTER_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const DECISION_ROUTE_TOKEN = /^[A-Za-z0-9._~-]{8,200}$/
const MODEL_ROUTE_PATH = /^\/v1\/harness-router\/([A-Za-z0-9._~-]{8,200})$/

function validateAdditionalModelRoute(route: {
  modelKey: string
  displayName: string
  baseUrl: string
}): { modelKey: string; displayName: string; baseUrl: string } {
  let url: URL
  try {
    url = new URL(route.baseUrl)
  } catch {
    throw new Error('Wework model router base URL is not a valid URL')
  }
  if (
    url.protocol !== 'http:' ||
    !DECISION_ROUTER_LOOPBACK_HOSTS.has(url.hostname) ||
    Boolean(url.username || url.password || url.search || url.hash) ||
    !MODEL_ROUTE_PATH.test(url.pathname)
  ) {
    throw new Error('Wework model router base URL must be a local harness route')
  }
  if (!route.modelKey.trim() || !route.displayName.trim()) {
    throw new Error('Wework model router requires a model key and display name')
  }
  return {
    modelKey: route.modelKey.trim(),
    displayName: route.displayName.trim(),
    baseUrl: url.href,
  }
}

/**
 * Accepts only the loopback route Wework itself hands to a Smart app: an
 * `http:` base URL whose path is exactly `/v1/decision-router/<token>`.
 *
 * Credentials, a query, a fragment, another host, or a deeper path are all
 * rejected so a malformed value cannot aim the app at another service.
 */
function validateDecisionRouteUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('Wework decision router base URL is not a valid URL')
  }
  if (
    url.protocol !== 'http:' ||
    !DECISION_ROUTER_LOOPBACK_HOSTS.has(url.hostname) ||
    Boolean(url.username) ||
    Boolean(url.password) ||
    Boolean(url.search) ||
    Boolean(url.hash)
  ) {
    throw new Error('Wework decision router base URL must be a loopback address')
  }
  const segments = url.pathname.split('/')
  const token = segments[3] ?? ''
  if (
    segments.length !== 4 ||
    segments[1] !== 'v1' ||
    segments[2] !== 'decision-router' ||
    !DECISION_ROUTE_TOKEN.test(token)
  ) {
    throw new Error('Wework decision router base URL has an invalid route path')
  }
  return raw
}

type StopResults = Map<string, Promise<{ error: unknown } | undefined>>

export class SmartAppManager {
  private readonly proxyTokens = new Map<string, string>()
  private readonly additionalProxyTokens = new Map<string, string[]>()
  private readonly contextTokens = new Map<string, string>()
  private readonly decisionTokens = new Map<string, string>()
  private readonly startups = new Map<
    string,
    {
      id: string
      pid: number | null
      installation: SmartAppInstallation
    }
  >()
  private readonly verificationService: SmartAppVerificationService
  private operation = Promise.resolve()
  private pendingStops?: { ids: Map<string, SmartAppStopMode>; result: Promise<StopResults> }
  private readonly routeReleases = new Map<string, Promise<void>>()
  private readonly releaseQueue = new Set<() => void>()
  private releaseSlots = 4
  private summaries?: Promise<readonly { id: string; displayName: string }[]>

  constructor(private readonly options: SmartAppManagerOptions) {
    this.verificationService =
      options.verificationService ??
      new SmartAppVerifier({
        runtimeRoot: options.runtimeRoot,
        environment: options.environment,
      })
  }

  // Pickers need the last committed names, not runtime state or linked package validation.
  listSummaries() {
    // Registry updates are atomic renames. Read the committed file independently
    // of long-running launches, and share one read until the next commit.
    if (this.summaries) return this.summaries
    const read = this.readRegistry().then(entries =>
      entries.flatMap(entry => {
        const id = entry?.id
        const displayName = entry?.manifest?.displayName
        if (
          typeof id !== 'string' ||
          !id.trim() ||
          typeof displayName !== 'string' ||
          !displayName.trim()
        ) {
          console.warn('[smart-apps] Skipping workbench summary without a valid ID or title')
          return []
        }
        return { id, displayName }
      })
    )
    this.summaries = read
    void read.catch(() => {
      if (this.summaries === read) this.summaries = undefined
    })
    return read
  }

  async list(installationId?: string): Promise<SmartAppInstallation[]> {
    return this.serial(async () => {
      const registry = await this.readRegistry()
      const installations = installationId
        ? registry.filter(item => item.id === installationId)
        : registry
      const runtimeHost = this.options.runtimeHost()
      let changed = false
      for (const installation of installations) {
        if (!installation.source) {
          installation.source = installation.smartAppId == null ? 'managed' : 'market'
          changed = true
        }
        if (installation.source === 'linked') {
          changed = (await refreshLinkedInstallation(installation)) || changed
        }
        changed = this.syncGrantedCapabilities(installation) || changed
        const active = Boolean(runtimeHost?.runtime(tabId(installation.id)))
        const state = active ? 'running' : installation.state === 'failed' ? 'failed' : 'installed'
        if (
          installation.state !== state ||
          (!active && installation.webUrl !== null && state !== 'failed')
        ) {
          installation.state = state
          installation.webUrl = active ? installation.webUrl : null
          if (state !== 'failed') installation.error = null
          changed = true
        }
      }
      if (changed) await this.writeRegistry(registry)
      return installations
    })
  }

  async preview(archivePath: string): Promise<SmartAppPreview> {
    const absolutePath = resolve(archivePath)
    const sha256 = await fileSha256(absolutePath)
    const staging = join(this.root(), `.preview-${process.pid}-${Date.now()}`)
    try {
      await extractSmartAppArchive(absolutePath, staging)
      const packageRoot = await findSmartAppManifestRoot(staging)
      const stagedManifest = await readSmartAppManifest(packageRoot)
      await materializeManifestPackages(stagedManifest, packageRoot)
      const { manifest } = await validateSmartAppPackageDirectory(packageRoot)
      return {
        valid: true,
        archivePath: absolutePath,
        sha256,
        manifest,
        issues: [],
      }
    } catch (error) {
      return {
        valid: false,
        archivePath: absolutePath,
        sha256,
        manifest: null,
        issues: [error instanceof Error ? error.message : String(error)],
      }
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }

  async createDirectory(input: {
    parentPath: string
    name: string
    displayName: string
    description: string
    template: string
  }): Promise<SmartAppInstallation> {
    return this.serial(async () => {
      const name = validEditableName(input.name)
      const displayName = requiredText(input.displayName)
      const template = validSmartAppTemplate(input.template)
      const parent = input.parentPath.trim()
        ? await requiredSmartAppDirectory(input.parentPath, 'Smart app parent')
        : await this.defaultCreationParent()
      const target = join(parent, name)
      await mkdir(target).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error('Smart app destination already exists')
        }
        if (isDirectoryPermissionError(error)) {
          throw new Error('Smart app save location is not writable', { cause: error })
        }
        throw error
      })
      try {
        await scaffoldSmartApp({
          path: target,
          name,
          displayName,
          description: input.description.trim(),
          dshVersion: WORKBENCH_DSH_VERSION,
          template,
        })
        return await this.registerLinkedDirectory(target)
      } catch (error) {
        await rm(target, { recursive: true, force: true })
        throw error
      }
    })
  }

  private async defaultCreationParent(): Promise<string> {
    try {
      const parent = join(this.options.documentsDirectory(), 'WeworkSmartApps')
      await mkdir(parent, { recursive: true, mode: 0o700 })
      return await requiredSmartAppDirectory(parent, 'Smart app default parent')
    } catch (error) {
      throw new Error('Smart app default save location is unavailable', { cause: error })
    }
  }

  async linkDirectory(directoryPath: string): Promise<SmartAppInstallation> {
    return this.serial(() => this.registerLinkedDirectory(directoryPath))
  }

  async copyToDirectory(
    installationId: string,
    input: { parentPath: string; name: string; displayName: string }
  ): Promise<SmartAppInstallation> {
    return this.serial(async () => {
      const installations = await this.readRegistry()
      const source = requiredInstallation(installations, installationId)
      if (source.source !== 'market' && source.smartAppId == null) {
        throw new Error('Only marketplace Smart apps need to be copied before editing')
      }
      const name = validEditableName(input.name)
      const parent = await requiredSmartAppDirectory(input.parentPath, 'Smart app parent')
      const target = join(parent, name)
      await mkdir(target).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error('Smart app destination already exists')
        }
        throw error
      })
      try {
        await copySmartAppDirectorySafe(source.packagePath, target)
        const manifestPath = join(target, 'plugin-manifest.json')
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as WorkbenchAppManifest
        manifest.name = name
        manifest.displayName = requiredText(input.displayName)
        manifest.version = '0.1.0'
        await writeJson(manifestPath, manifest)
        return await this.registerLinkedDirectory(target)
      } catch (error) {
        await rm(target, { recursive: true, force: true })
        throw error
      }
    })
  }

  async addPlugin(installationId: string, pluginSpec: string): Promise<SmartAppInstallation> {
    return this.serial(async () => {
      const spec = pluginSpec.trim()
      if (!spec || spec.startsWith('-') || spec.length > 2048) {
        throw new Error('Enter a valid DSH plugin package, URL, or directory')
      }
      const installations = await this.readRegistry()
      const installation = requiredInstallation(installations, installationId)
      if (installation.source === 'market') {
        throw new Error('Copy the marketplace Smart app before editing its plugins')
      }
      if (this.options.runtimeHost()?.runtime(tabId(installationId))) {
        throw new Error('Stop the Smart app before adding a DSH plugin')
      }
      const packageRoot = await requiredSmartAppDirectory(
        installation.packagePath,
        'Smart app package'
      )
      const manifestPath = join(packageRoot, 'plugin-manifest.json')
      const originalManifest = await readFile(manifestPath)
      const manifest = JSON.parse(originalManifest.toString('utf8')) as WorkbenchAppManifest
      const localDirectory = await optionalDirectory(spec)
      let copiedDirectory: string | null = null
      const plugin: { spec: string; path?: string } = localDirectory
        ? await localPluginDescriptor(localDirectory, packageRoot)
        : { spec }
      manifest.plugins ??= []
      if (manifest.plugins.some(existing => existing.spec === plugin.spec)) {
        throw new Error('This DSH plugin is already included')
      }
      manifest.plugins.push(plugin)
      try {
        if (localDirectory && plugin.path) {
          copiedDirectory = join(packageRoot, plugin.path)
          await copySmartAppDirectorySafe(localDirectory, copiedDirectory)
        }
        await writeJson(manifestPath, manifest)
        const refreshed = await validateLinkedSmartAppDirectory(packageRoot)
        installation.manifest = refreshed.manifest
        installation.sha256 = refreshed.sha256
        installation.error = null
        this.syncGrantedCapabilities(installation)
        await this.writeRegistry(installations)
        return installation
      } catch (error) {
        await writeFile(manifestPath, originalManifest)
        if (copiedDirectory) await rm(copiedDirectory, { recursive: true, force: true })
        throw error
      }
    })
  }

  async download(input: {
    downloadUrl: string
    sha256: string
    sizeBytes: number
    smartAppId: number
    releaseId: number
  }): Promise<SmartAppPreview> {
    const url = new URL(input.downloadUrl)
    if (!isSecureTransferUrl(url)) {
      throw new Error('Smart app download must use HTTPS')
    }
    if (
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes <= 0 ||
      input.sizeBytes > MAX_SMART_APP_ARCHIVE_BYTES
    ) {
      throw new Error('Smart app download size is invalid')
    }
    const directory = join(this.root(), 'downloads')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(
      directory,
      `market-${input.smartAppId}-${input.releaseId}-${input.sha256}.zip`
    )
    const response = await cloudFetch(url)
    if (!response.ok || !response.body) {
      throw new Error(`Smart app download failed with HTTP ${response.status}`)
    }
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.byteLength !== input.sizeBytes) {
      throw new Error('Smart app download size does not match its descriptor')
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (sha256 !== input.sha256.toLowerCase()) {
      throw new Error('Smart app download checksum does not match its descriptor')
    }
    await writeFile(path, bytes, { mode: 0o600 })
    return this.preview(path)
  }

  async install(input: {
    archivePath: string
    expectedSha256: string
    createOnly?: boolean
    modelKey?: string | null
    smartAppId?: number | null
    releaseId?: number | null
  }): Promise<SmartAppInstallation> {
    const observe = observeSmartAppInstall(this.options.environment)
    observe?.('manager_received')
    return this.serial(async () => {
      observe?.('serial_entered')
      observe?.('preview_started')
      const preview = await this.preview(input.archivePath).finally(() =>
        observe?.('preview_finished')
      )
      if (!preview.valid || !preview.manifest) {
        throw new Error(preview.issues.join('\n') || 'Smart app package is invalid')
      }
      if (preview.sha256 !== input.expectedSha256.toLowerCase()) {
        throw new Error('Smart app package changed after preview')
      }
      const id =
        input.smartAppId === null || input.smartAppId === undefined
          ? preview.manifest.name
          : `market-${input.smartAppId}`
      const running = Boolean(this.options.runtimeHost()?.runtime(tabId(id)))
      observe?.('running_guard', running)
      if (running) {
        throw new Error('Stop the Smart app before installing a new version')
      }
      const installations = await this.readRegistry()
      const previous = installations.find(item => item.id === id)
      if (input.createOnly && previous) throw new Error('App is already installed')
      const target = join(this.root(), 'packages', safeName(id), preview.manifest.version)
      const staging = join(this.root(), `.install-${process.pid}-${Date.now()}`)
      try {
        await extractSmartAppArchive(preview.archivePath, staging)
        const packageRoot = await findSmartAppManifestRoot(staging)
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        if (!(await exists(target))) await rename(packageRoot, target)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
      const installation: SmartAppInstallation = {
        id,
        manifest: preview.manifest,
        packagePath: target,
        sha256: preview.sha256,
        modelKey: normalizedOptional(input.modelKey) ?? previous?.modelKey ?? null,
        resident: previous?.resident ?? false,
        runtimeVersion: null,
        state: 'installed',
        webUrl: null,
        error: null,
        smartAppId: input.smartAppId ?? null,
        releaseId: input.releaseId ?? null,
        source: input.smartAppId == null ? 'managed' : 'market',
        grantedCapabilities: { decisionModel: false },
      }
      this.syncGrantedCapabilities(installation)
      await this.writeRegistry([...installations.filter(item => item.id !== id), installation])
      return installation
    }).finally(() => observe?.('manager_finished'))
  }

  async start(input: {
    installationId: string
    startupId?: string
    proxyToken?: string | null
    additionalProxyTokens?: string[]
    decisionToken?: string | null
    modelBaseUrl?: string | null
    additionalModels?: Array<{ modelKey: string; displayName: string; baseUrl: string }>
    contextBaseUrl?: string | null
    contextToken?: string | null
    decisionBaseUrl?: string | null
    decisionProtocolVersion?: number | null
  }): Promise<SmartAppInstallation> {
    return this.serial(async () => {
      const runtimeHost = this.requiredRuntimeHost()
      const installations = await this.readRegistry()
      const installation = requiredInstallation(installations, input.installationId)
      const additionalModels = (input.additionalModels ?? []).map(validateAdditionalModelRoute)
      const modelKeys = additionalModels.map(model => model.modelKey)
      if (new Set(modelKeys).size !== modelKeys.length) {
        throw new Error('Wework model router contains duplicate models')
      }
      if (additionalModels.length && !input.modelBaseUrl?.trim()) {
        throw new Error('Wework model router requires a default model route')
      }
      // Defense in depth: the renderer only registers a decision route for an
      // authorized installation, but the host re-validates the address and the
      // grant, so a compromised renderer cannot smuggle in another service.
      const decisionRoute = this.authorizeDecisionRoute(
        installation,
        input.decisionBaseUrl,
        input.decisionProtocolVersion
      )
      const id = tabId(installation.id)
      if (runtimeHost.runtime(id)) {
        return installation
      }
      this.startups.delete(installation.id)
      await this.unregisterRoutes(installation.id, runtimeHost)
      // Validate every handle before starting. A native close can destroy the
      // requesting renderer before it receives the response, so the host must
      // already own the registrations when the runtime becomes observable.
      const proxy = input.proxyToken == null ? null : requiredText(input.proxyToken)
      const additional = input.additionalProxyTokens?.map(requiredText) ?? []
      const context = input.contextToken == null ? null : requiredText(input.contextToken)
      const decision = input.decisionToken == null ? null : requiredText(input.decisionToken)
      if (decision && !decisionRoute) throw new Error('Missing Smart app decision route')
      if (additional.length && additional.length !== additionalModels.length)
        throw new Error('Smart app model route count does not match')
      if (proxy) this.storeProxyToken(installation.id, proxy)
      if (additional.length) this.storeAdditionalProxyTokens(installation.id, additional)
      if (context) this.storeContextToken(installation.id, context)
      if (decision) this.storeDecisionToken(installation.id, decision)
      let opened = false
      try {
        const prepared = await prepareWorkbenchDshLaunch({
          runtimeRoot: this.options.runtimeRoot,
          dataDirectory: this.options.dataDirectory,
          installationId: installation.id,
          packagePath: installation.packagePath,
          manifest: installation.manifest,
          environment: this.options.environment,
          port: 0,
          modelBaseUrl: input.modelBaseUrl,
          additionalModels,
          contextBaseUrl: input.contextBaseUrl,
          contextToken: input.contextToken,
          decisionBaseUrl: decisionRoute?.baseUrl ?? null,
          decisionProtocolVersion: decisionRoute?.protocolVersion ?? null,
        })
        const runtime = await runtimeHost.open({
          tabId: id,
          url: prepared.url,
          command: prepared.command,
          args: prepared.args,
          cwd: prepared.cwd,
          environment: prepared.environment,
          logDirectory: this.options.logDirectory,
        })
        opened = true
        installation.state = 'running'
        installation.webUrl = runtime.url
        installation.runtimeVersion = prepared.version
        installation.error = null
        await this.writeRegistry(installations)
        if (input.startupId)
          this.startups.set(installation.id, {
            id: input.startupId,
            pid: runtime.pid,
            installation: { ...installation },
          })
        return installation
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        try {
          if (opened) await runtimeHost.close(id)
          installation.state = 'failed'
          installation.webUrl = null
          installation.error = message
          await this.unregisterRoutes(installation.id, runtimeHost)
          await this.writeRegistry(installations)
        } catch (cleanup) {
          throw new HostCapabilityError(
            'smart_app_start_failed',
            message + ' (' + String(cleanup) + ')'
          )
        }
        throw new HostCapabilityError('smart_app_start_failed', message)
      }
    })
  }

  // Resolve a lost response behind the same serial boundary as the original
  // start. A different running instance must never be mistaken for this one.
  startResult(installationId: string, startupId: string) {
    return this.serial(async () => {
      const runtime = this.requiredRuntimeHost().runtime(tabId(installationId))
      if (!runtime) return null
      const launch = this.startups.get(installationId)
      if (
        !launch ||
        launch.id !== startupId ||
        launch.pid !== runtime.pid ||
        launch.installation.webUrl !== runtime.url
      )
        throw new Error('A different Smart app launch is running')
      return launch.installation
    })
  }

  async stop(installationId: string, mode: SmartAppStopMode = 'explicit'): Promise<void> {
    // Adjacent stops share a registry transaction. A restart or edit must
    // check its own preconditions rather than inheriting a different stop.
    const prior = this.pendingStops?.ids.get(installationId)
    if (
      !this.pendingStops ||
      (prior && prior !== mode && prior !== 'unused' && mode !== 'unused')
    ) {
      const ids = new Map<string, SmartAppStopMode>()
      this.pendingStops = { ids, result: this.serial(() => this.closeApps(ids)) }
    }
    const batch = this.pendingStops
    if (mode !== 'unused' || !prior) batch.ids.set(installationId, mode)
    const results = await batch.result
    const failure = await results.get(installationId)
    if (failure) throw failure.error
  }

  private async closeApps(ids: Map<string, SmartAppStopMode>) {
    const results: StopResults = new Map()
    const closed = new Set<string>()
    // Seal the batch before starting I/O. Later arrivals form the next batch.
    if (this.pendingStops?.ids === ids) this.pendingStops = undefined
    for (const [id, mode] of ids) {
      try {
        // A window can reclaim this app while queued or while a sibling closes.
        if (mode === 'unused' && !this.options.windows.cleaningUnused(id)) continue
        if (mode === 'edit' && !this.options.windows.unused(id))
          throw new HostCapabilityError('smart_app_in_use', 'Another view is using this Smart app')
        const host = this.requiredRuntimeHost()
        await host.close(tabId(id))
        closed.add(id)
        this.startups.delete(id)
        if (mode === 'explicit') this.options.windows.stopOwners(id)
        // Release routes outside the registry transaction. Each caller still
        // waits for its own cleanup and receives its own error.
        results.set(
          id,
          this.unregisterRoutes(id, host, mode).then(
            () => undefined,
            error => ({ error })
          )
        )
      } catch (error) {
        results.set(id, Promise.resolve({ error }))
      }
    }
    if (!closed.size) return results
    const installations = await this.readRegistry()
    let changed = false
    for (const installation of installations) {
      if (
        !closed.has(installation.id) ||
        (installation.state === 'installed' && !installation.webUrl && !installation.error)
      )
        continue
      installation.state = 'installed'
      installation.webUrl = null
      installation.error = null
      changed = true
    }
    if (changed) await this.writeRegistry(installations)
    return results
  }

  // Settings reads need only the persisted configuration. Avoid refreshing every linked package.
  readSettings(target: string | undefined, offset: number, count: number) {
    return this.serial(async () => {
      const installations = await this.readRegistry()
      return target
        ? [requiredInstallation(installations, target)]
        : installations.slice(offset, offset + count)
    })
  }

  async update(
    installationId: string,
    updates: { modelKey?: string; resident?: boolean },
    verify?: () => Promise<void>
  ): Promise<SmartAppInstallation> {
    return this.serial(async () => {
      const installations = await this.readRegistry()
      const installation = requiredInstallation(installations, installationId)
      if (
        updates.modelKey !== undefined &&
        this.options.runtimeHost()?.runtime(tabId(installationId))
      ) {
        throw new Error('Stop the Smart app before changing its model')
      }
      if (updates.modelKey !== undefined) {
        const modelKey = normalizedOptional(updates.modelKey)
        if (!modelKey) throw new Error('Smart app model cannot be empty')
        installation.modelKey = modelKey
      }
      if (verify) await verify()
      if (updates.resident !== undefined) installation.resident = updates.resident
      await this.writeRegistry(installations)
      return installation
    })
  }

  async delete(
    installationId: string,
    deleteData: boolean,
    expected?: { sha256: string; packagePath: string; source: string }
  ) {
    return this.serial(async () => {
      const installations = await this.readRegistry()
      const installation = requiredInstallation(installations, installationId)
      if (
        expected &&
        (installation.sha256 !== expected.sha256 ||
          installation.packagePath !== expected.packagePath ||
          installation.source !== expected.source)
      )
        throw new Error('Installation changed during confirmation')
      await this.routeReleases.get(installationId)
      await this.options.runtimeHost()?.close(tabId(installationId))
      this.startups.delete(installationId)
      this.options.windows.stopOwners(installationId)
      if (installation.source !== 'linked') {
        await rm(dirname(installation.packagePath), { recursive: true, force: true })
      }
      if (deleteData) {
        await rm(join(this.root(), 'instances', safeName(installationId)), {
          recursive: true,
          force: true,
        })
      }
      // Keep the installation addressable until all retryable filesystem removals succeed.
      await this.writeRegistry(installations.filter(item => item.id !== installationId))
      // Hand the verified deletion's registrations to the caller before releasing the lock.
      const retained = {
        proxyToken: this.takeProxyToken(installationId),
        additionalProxyTokens: this.takeAdditionalProxyTokens(installationId),
        contextToken: this.takeContextToken(installationId),
        decisionToken: this.takeDecisionToken(installationId),
      }
      if (expected) return retained
    })
  }

  async export(installationId: string): Promise<SmartAppExport> {
    const installation = requiredInstallation(await this.readRegistry(), installationId)
    const directory = join(this.root(), 'exports')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const archivePath = join(
      directory,
      `${safeName(installation.manifest.name)}-${installation.manifest.version}.zip`
    )
    if (installation.source === 'linked') {
      const packed = await this.verificationService.pack(installation.packagePath, archivePath)
      await rejectOversizedPublishArchive(packed.archivePath, packed.sizeBytes)
      return {
        archivePath: packed.archivePath,
        sha256: packed.sha256,
        sizeBytes: packed.sizeBytes,
        manifest: packed.manifest,
      }
    }
    await archiveDirectory(installation.packagePath, archivePath)
    const metadata = await stat(archivePath)
    await rejectOversizedPublishArchive(archivePath, metadata.size)
    return {
      archivePath,
      sha256: await fileSha256(archivePath),
      sizeBytes: metadata.size,
      manifest: installation.manifest,
    }
  }

  async exportToDownloads(
    installationId: string,
    verify?: () => Promise<void>
  ): Promise<SmartAppSavedExport> {
    const exported = await this.export(installationId)
    const downloadsDirectory = this.options.downloadsDirectory()
    await ensureDirectory(downloadsDirectory)
    const filename = `${safeName(exported.manifest.name)}-${exported.manifest.version}.zip`
    const destinationPath = await uniquePath(downloadsDirectory, filename)
    if (verify) await verify()
    await copyFile(exported.archivePath, destinationPath)
    return { ...exported, destinationPath }
  }

  async verify(installationId: string): Promise<SmartAppVerificationReport> {
    const installation = requiredLinkedInstallation(await this.readRegistry(), installationId)
    return this.verificationService.verify(installation.packagePath)
  }

  async inspectVerification(installationId: string): Promise<SmartAppVerificationReport | null> {
    const installation = requiredLinkedInstallation(await this.readRegistry(), installationId)
    return this.inspectInstallation(installation)
  }

  inspectInstallation(installation: SmartAppInstallation) {
    return this.verificationService.inspect(installation.packagePath)
  }

  async verifyProject(projectRoot: string): Promise<SmartAppVerificationReport> {
    const installation = await this.linkedInstallationByProject(projectRoot)
    return this.verificationService.verify(installation.packagePath)
  }

  async inspectProject(projectRoot: string): Promise<SmartAppVerificationReport | null> {
    const installation = await this.linkedInstallationByProject(projectRoot)
    return this.verificationService.inspect(installation.packagePath)
  }

  async packProject(projectRoot: string, outputPath: string): Promise<SmartAppPackResult> {
    const installation = await this.linkedInstallationByProject(projectRoot)
    return this.verificationService.pack(installation.packagePath, outputPath)
  }

  async upload(archivePath: string, uploadUrl: string): Promise<void> {
    const url = new URL(uploadUrl)
    if (!isSecureTransferUrl(url)) throw new Error('Smart app upload must use HTTPS')
    const bytes = await readFile(resolve(archivePath))
    const response = await cloudFetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/zip' },
      body: bytes,
      // The link is scoped to one submission, and a 307 or 308 would resend the archive to another
      // host, so refuse redirects instead of following them.
      redirect: 'error',
    })
    if (!response.ok) throw new Error(`Smart app upload failed with HTTP ${response.status}`)
  }

  // Another stop or a new start must join the existing release for this app.
  private unregisterRoutes(
    id: string,
    host: SmartAppRuntimeHost,
    mode?: SmartAppStopMode
  ): Promise<void> {
    const pending = this.routeReleases.get(id)
    if (pending) return pending
    const release = this.releaseRoutes(id, host, mode === 'unused').finally(() =>
      this.routeReleases.delete(id)
    )
    this.routeReleases.set(id, release)
    return release
  }

  private async releaseRoutes(id: string, host: SmartAppRuntimeHost, unused: boolean) {
    if (
      !this.proxyTokens.has(id) &&
      !this.contextTokens.has(id) &&
      !this.decisionTokens.has(id) &&
      !this.additionalProxyTokens.has(id)
    )
      return
    if (this.releaseSlots > 0) this.releaseSlots--
    else await new Promise<void>(resolve => this.releaseQueue.add(resolve))
    try {
      if (await this.releaseRegisteredRoutes(id, host)) return
      // No renderer is left to request another release. Retry only the
      // unconfirmed registrations once, before another launch can replace them.
      if (
        unused &&
        this.options.windows.cleaningUnused(id) &&
        (await this.releaseRegisteredRoutes(id, host))
      )
        return
      throw new HostCapabilityError(
        'smart_app_cleanup_failed',
        'Could not release all Smart app routes'
      )
    } finally {
      const next = this.releaseQueue.values().next().value
      if (next) {
        this.releaseQueue.delete(next)
        next()
      } else this.releaseSlots++
    }
  }

  // Keep failed registrations on the host across renderer shutdown. The next
  // close or start drains only outstanding routes.
  private async releaseRegisteredRoutes(id: string, host: SmartAppRuntimeHost) {
    const release = async (
      tokens: Map<string, string>,
      kind: Parameters<SmartAppRuntimeHost['unregister']>[0]
    ) => {
      const token = tokens.get(id)
      if (!token) return
      await host.unregister(kind, token)
      tokens.delete(id)
    }
    const additional = this.additionalProxyTokens.get(id) ?? []
    const [primary, context, decision, ...extra] = await Promise.allSettled([
      release(this.proxyTokens, 'harness_proxy'),
      release(this.contextTokens, 'harness_context'),
      release(this.decisionTokens, 'decision_proxy'),
      ...additional.map(token => host.unregister('harness_proxy', token)),
    ])
    const pending = additional.filter((_, index) => extra[index].status === 'rejected')
    if (pending.length) this.additionalProxyTokens.set(id, pending)
    else this.additionalProxyTokens.delete(id)
    return (
      !pending.length && [primary, context, decision].every(result => result.status === 'fulfilled')
    )
  }

  storeProxyToken(installationId: string, token: string): void {
    this.proxyTokens.set(requiredText(installationId), requiredText(token))
  }

  takeProxyToken(installationId: string): string | null {
    return takeToken(this.proxyTokens, installationId)
  }

  storeAdditionalProxyTokens(installationId: string, tokens: string[]): void {
    this.additionalProxyTokens.set(requiredText(installationId), tokens.map(requiredText))
  }

  takeAdditionalProxyTokens(installationId: string): string[] {
    const key = requiredText(installationId)
    const tokens = this.additionalProxyTokens.get(key) ?? []
    this.additionalProxyTokens.delete(key)
    return tokens
  }

  storeContextToken(installationId: string, token: string): void {
    this.contextTokens.set(requiredText(installationId), requiredText(token))
  }

  takeContextToken(installationId: string): string | null {
    return takeToken(this.contextTokens, installationId)
  }

  // The decision route is a distinct registration from the generic model proxy,
  // so it must be stored separately or stop cannot unregister both.
  storeDecisionToken(installationId: string, token: string): void {
    this.decisionTokens.set(requiredText(installationId), requiredText(token))
  }

  takeDecisionToken(installationId: string): string | null {
    return takeToken(this.decisionTokens, installationId)
  }

  private root(): string {
    return join(this.options.dataDirectory, 'harness-apps')
  }

  private registryPath(): string {
    return join(this.root(), 'installations.json')
  }

  private async readRegistry(): Promise<SmartAppInstallation[]> {
    try {
      return JSON.parse(await readFile(this.registryPath(), 'utf8')) as SmartAppInstallation[]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async writeRegistry(installations: SmartAppInstallation[]): Promise<void> {
    const path = this.registryPath()
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(installations, null, 2)}\n`, {
      mode: 0o600,
    })
    await rename(temporary, path)
    this.summaries = undefined
  }

  private requiredRuntimeHost(): SmartAppRuntimeHost {
    const host = this.options.runtimeHost()
    if (!host) throw new Error('Smart app runtime host is unavailable')
    return host
  }

  private async linkedInstallationByProject(projectRoot: string): Promise<SmartAppInstallation> {
    const root = await requiredSmartAppDirectory(projectRoot, 'Smart app project')
    const installation = (await this.readRegistry()).find(
      item => item.source === 'linked' && item.packagePath === root
    )
    if (!installation) throw new Error('Smart app project is not a linked project root')
    return installation
  }

  private async registerLinkedDirectory(directoryPath: string): Promise<SmartAppInstallation> {
    const validated = await validateLinkedSmartAppDirectory(directoryPath)
    const installations = await this.readRegistry()
    if (installations.some(item => item.id === validated.manifest.name)) {
      throw new Error(`A Smart app named ${validated.manifest.name} is already registered`)
    }
    const installation: SmartAppInstallation = {
      id: validated.manifest.name,
      manifest: validated.manifest,
      packagePath: validated.path,
      sha256: validated.sha256,
      modelKey: null,
      resident: false,
      runtimeVersion: null,
      state: 'installed',
      webUrl: null,
      error: null,
      smartAppId: null,
      releaseId: null,
      source: 'linked',
      grantedCapabilities: { decisionModel: false },
    }
    this.syncGrantedCapabilities(installation)
    await this.writeRegistry([...installations, installation])
    return installation
  }

  /**
   * Recomputes the trusted capability grants for an installation and reports
   * whether the stored record changed.
   */
  private syncGrantedCapabilities(installation: SmartAppInstallation): boolean {
    const decisionModel = decideDecisionModelGrant(installation.manifest)
    if (installation.grantedCapabilities?.decisionModel === decisionModel) return false
    installation.grantedCapabilities = { decisionModel }
    return true
  }

  /**
   * Validates the renderer-supplied decision route.
   *
   * Every installation is authorized, so the only precondition is the manifest
   * declaration the Smart App made; the route description still has to match
   * the local router's path, token, and protocol shape.
   */
  private authorizeDecisionRoute(
    installation: SmartAppInstallation,
    decisionBaseUrl: string | null | undefined,
    decisionProtocolVersion: number | null | undefined
  ): { baseUrl: string; protocolVersion: 1 } | null {
    const requested = typeof decisionBaseUrl === 'string' ? decisionBaseUrl.trim() : ''
    if (!requested) return null
    if (!decideDecisionModelGrant(installation.manifest)) {
      throw new Error('Smart app is not authorized to use the Wework decision router')
    }
    if (decisionProtocolVersion !== DECISION_ROUTER_PROTOCOL_VERSION) {
      throw new Error('Wework decision router protocol version is not supported')
    }
    return {
      baseUrl: validateDecisionRouteUrl(requested),
      protocolVersion: DECISION_ROUTER_PROTOCOL_VERSION,
    }
  }

  private serial<Result>(operation: () => Promise<Result>): Promise<Result> {
    this.pendingStops = undefined
    const result = this.operation.then(operation, operation)
    this.operation = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}

async function rejectOversizedPublishArchive(path: string, sizeBytes: number): Promise<void> {
  if (sizeBytes <= MAX_SMART_APP_ARCHIVE_BYTES) return
  await rm(path, { force: true })
  throw new Error('发布包超过 50 MB，请使用项目打包命令生成发布产物，不要直接上传源码压缩包。')
}

async function refreshLinkedInstallation(installation: SmartAppInstallation): Promise<boolean> {
  try {
    const validated = await validateLinkedSmartAppDirectory(installation.packagePath)
    if (validated.manifest.name !== installation.id) {
      return setInstallationFailure(
        installation,
        'Linked Smart app name changed; remove and link the folder again'
      )
    }
    const changed =
      installation.manifest.name !== validated.manifest.name ||
      installation.manifest.version !== validated.manifest.version ||
      installation.sha256 !== validated.sha256 ||
      installation.error !== null
    installation.manifest = validated.manifest
    installation.sha256 = validated.sha256
    installation.error = null
    if (installation.state === 'failed') installation.state = 'installed'
    return changed
  } catch (error) {
    return setInstallationFailure(
      installation,
      error instanceof Error ? error.message : String(error)
    )
  }
}

function validateLinkedSmartAppDirectory(directoryPath: string) {
  return validateSmartAppPackageDirectory(directoryPath, { developmentSource: true })
}

function setInstallationFailure(installation: SmartAppInstallation, error: string): boolean {
  const changed = installation.state !== 'failed' || installation.error !== error
  installation.state = 'failed'
  installation.webUrl = null
  installation.error = error
  return changed
}

async function localPluginDescriptor(
  source: string,
  packageRoot: string
): Promise<{ spec: string; path: string }> {
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8')) as {
    name?: unknown
    dsh?: { bundle?: { patch?: unknown } }
  }
  const name = typeof manifest.name === 'string' ? manifest.name.trim() : ''
  if (!name) throw new Error('DSH plugin package has no name')
  const patch =
    typeof manifest.dsh?.bundle?.patch === 'string' ? manifest.dsh.bundle.patch.trim() : ''
  if (!isSafeSmartAppRelativePath(patch) || !(await exists(join(source, patch)))) {
    throw new Error('Selected package does not declare a valid dsh.bundle.patch')
  }
  const directoryName = name.replace(/[^0-9A-Za-z_-]/g, '-').replace(/^-+|-+$/g, '')
  if (!directoryName) throw new Error('DSH plugin package name cannot be used as a directory')
  const relativePath = join('plugins', directoryName)
  if (await exists(join(packageRoot, relativePath))) {
    throw new Error('This local DSH plugin is already included')
  }
  const path = relativePath.split(sep).join('/')
  return { spec: `file:${path}`, path }
}

async function optionalDirectory(path: string): Promise<string | null> {
  try {
    const resolved = await realpath(path)
    return (await stat(resolved)).isDirectory() ? resolved : null
  } catch {
    return null
  }
}

function isDirectoryPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'EACCES' || code === 'EPERM'
}

function validEditableName(value: string): string {
  const name = value.trim()
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error('Smart app name must use lowercase letters, numbers, and hyphens')
  }
  return name
}

function validSmartAppTemplate(value: string): SmartAppTemplate {
  if (SMART_APP_TEMPLATES.includes(value as SmartAppTemplate)) return value as SmartAppTemplate
  throw new Error('Smart app template is invalid')
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

function isSecureTransferUrl(url: URL): boolean {
  if (url.protocol === 'https:') return true
  if (url.protocol !== 'http:') return false
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
}

async function fileSha256(path: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex')
}

async function archiveDirectory(source: string, destination: string): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const output = createWriteStream(destination, { mode: 0o600 })
    const archive = new ZipArchive({ zlib: { level: 9 } })
    output.once('close', resolvePromise)
    output.once('error', reject)
    archive.once('error', reject)
    archive.pipe(output)
    archive.directory(source, false)
    void archive.finalize()
  })
}

function requiredInstallation(
  installations: SmartAppInstallation[],
  installationId: string
): SmartAppInstallation {
  const installation = installations.find(item => item.id === installationId)
  if (!installation) throw new Error('Smart app installation is missing')
  return installation
}

function requiredLinkedInstallation(
  installations: SmartAppInstallation[],
  installationId: string
): SmartAppInstallation {
  const installation = requiredInstallation(installations, installationId)
  if (installation.source !== 'linked') {
    throw new Error('Smart app verification is only available for linked projects')
  }
  return installation
}

function tabId(installationId: string): string {
  return `smart-app:${requiredText(installationId)}`
}

function safeName(value: string): string {
  const safe = requiredText(value)
    .replace(/[^0-9A-Za-z.-]/g, '-')
    .slice(0, 80)
  if (!safe) throw new Error('Smart app identifier is invalid')
  return safe
}

function requiredText(value: string): string {
  const text = value?.trim()
  if (!text) throw new Error('Required Smart app value is missing')
  return text
}

function normalizedOptional(value: string | null | undefined): string | null {
  const text = value?.trim()
  return text || null
}

function takeToken(tokens: Map<string, string>, installationId: string): string | null {
  const id = requiredText(installationId)
  const token = tokens.get(id) ?? null
  tokens.delete(id)
  return token
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function uniquePath(directory: string, filename: string): Promise<string> {
  const path = join(directory, filename)
  if (!(await exists(path))) return path
  const extension = '.zip'
  const stem = filename.endsWith(extension) ? filename.slice(0, -extension.length) : filename
  for (let index = 1; index < 1000; index += 1) {
    const candidate = join(directory, `${stem} (${index})${extension}`)
    if (!(await exists(candidate))) return candidate
  }
  throw new Error('Downloads directory has too many Smart app exports with the same name')
}
