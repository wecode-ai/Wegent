import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import type { ComponentDownloadProgress } from '../host/app-update-progress.js'
import { cloudFetch } from '../host/lazy-cloud-fetch.js'
import { copyManagedPlugin } from './managed-plugin-files.js'
import { pipeline } from 'node:stream/promises'
import { publishImmutableDirectory } from './immutable-directory.js'
import {
  materializeBundledComponentArchive,
  type BundledComponentArchive,
  type ComponentPreparationReporter,
} from './bundled-component-archive.js'
import * as tar from 'tar'
import { hashComponentPath, sha256 } from './component-content-hash.js'

export { hashComponentPath } from './component-content-hash.js'

export const MANAGED_COMPONENT_IDS = [
  'coreDsh',
  'weworkCorePlugins',
  'weworkAppStatic',
  'bundledPlugins',
  'executor',
  'codex',
  'dws',
] as const

const WEWORK_APP_STATIC_DIRECTORIES = ['vendor', 'wasm'] as const
const COMPONENT_DOWNLOAD_MAX_ATTEMPTS = 3
const COMPONENT_DOWNLOAD_RETRY_DELAY_MS = 1_000

export type ManagedComponentId = (typeof MANAGED_COMPONENT_IDS)[number]

interface PackagedComponent {
  version: string
  path: string
  sha256: string
  archive?: BundledComponentArchive
}

interface PackagedComponentManifest {
  schemaVersion: number
  appVersion: string
  channel?: string
  components: Record<Exclude<ManagedComponentId, 'codex'>, PackagedComponent> & {
    codex?: PackagedComponent
  }
}

interface RemoteComponent {
  version: string
  contentSha256: string
  archiveSha256: string
  archiveBytes: number
  downloadUrl: string
  entryPath: string
}

interface RemoteComponentManifest {
  schemaVersion: number
  appVersion: string
  channel: string
  platform: string
  arch: string
  components: Record<ManagedComponentId, RemoteComponent>
}

interface ComponentSet {
  appVersion: string
  stagedFromAppVersion?: string
  components: Record<ManagedComponentId, RemoteComponent>
}

interface ComponentState {
  schemaVersion: 1
  current?: ComponentSet
  previous?: ComponentSet
  pending?: ComponentSet
  activationInProgress?: boolean
}

export interface ComponentPaths {
  coreDsh: string
  weworkCorePlugins: string
  bundledPlugins: string
  executor: string
  codex?: string
  dws: string
  dwsSource: 'bundled' | 'managed'
  contentSha256: Record<Exclude<ManagedComponentId, 'codex'>, string> & { codex?: string }
}

export interface ComponentCacheUsage {
  directories: number
  bytes: number
  /** A stage or activation was in flight, so nothing was measured or removed. */
  deferred?: boolean
}

interface SupersededBlob {
  id: ManagedComponentId
  archiveSha256: string
  path: string
}

interface ResolvedComponent {
  id: ManagedComponentId
  path: string
  executable?: string
  contentSha256: string
  source: ComponentPaths['dwsSource']
}

export interface ComponentUpdateManagerOptions {
  resourcesRoot: string
  dataDirectory: string
  bundledComponentDirectory?: string
  bundledPluginsCache?: string
  updateBaseUrl: string
  currentAppVersion: string
  platform?: NodeJS.Platform
  arch?: string
  fetch?: typeof fetch
  retryDelay?: (attempt: number) => Promise<void>
  log?: (event: Record<string, unknown>) => void
  validateExecutor?: (path: string) => Promise<void>
  deferBundledExecutorValidation?: boolean
  allowUnavailableCodex?: boolean
  reportPreparation?: ComponentPreparationReporter
}

export class ComponentUpdateManager {
  private readonly resourcesRoot: string
  private readonly root: string
  private readonly bundledRoot: string
  private readonly bundledPluginsCache: string | undefined
  private readonly updateBaseUrl: string
  private readonly currentAppVersion: string
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly fetch: typeof fetch
  private readonly retryDelay: (attempt: number) => Promise<void>
  private readonly log: (event: Record<string, unknown>) => void
  private activeStage: {
    id: string
    key: string
    promise: Promise<boolean>
    listeners: Set<(progress: ComponentDownloadProgress) => void>
    progress?: ComponentDownloadProgress
  } | null = null
  private packaged: PackagedComponentManifest | null = null
  private readonly validateExecutor: (path: string) => Promise<void>
  private readonly deferBundledExecutorValidation: boolean
  private readonly allowUnavailableCodex: boolean
  private readonly reportPreparation?: ComponentPreparationReporter
  private usingPackagedFallback = false

  constructor(options: ComponentUpdateManagerOptions) {
    this.validateExecutor = options.validateExecutor ?? (async () => undefined)
    this.deferBundledExecutorValidation = options.deferBundledExecutorValidation ?? false
    this.allowUnavailableCodex = options.allowUnavailableCodex ?? false
    this.reportPreparation = options.reportPreparation
    this.log = event => options.log?.({ stageId: this.activeStage?.id, ...event })
    this.resourcesRoot = resolve(options.resourcesRoot)
    this.root = join(resolve(options.dataDirectory), 'managed-components')
    this.bundledRoot = resolve(options.bundledComponentDirectory ?? this.root)
    this.bundledPluginsCache = options.bundledPluginsCache
    this.updateBaseUrl = options.updateBaseUrl.replace(/\/+$/, '')
    this.currentAppVersion = options.currentAppVersion
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.fetch = options.fetch ?? cloudFetch
    this.retryDelay =
      options.retryDelay ??
      (attempt =>
        new Promise(resolve => {
          setTimeout(resolve, COMPONENT_DOWNLOAD_RETRY_DELAY_MS * attempt)
        }))
  }

  async prepareStartup(): Promise<ComponentPaths> {
    this.usingPackagedFallback = false
    this.reportPreparation?.('read-manifest-and-state', 'started')
    const packaged = await this.packagedManifest()
    const saved = await this.readState()
    this.reportPreparation?.('read-manifest-and-state', 'completed')
    let state = saved
    if (state.activationInProgress) {
      const crossedHostVersion =
        state.current?.stagedFromAppVersion !== undefined &&
        state.current.stagedFromAppVersion !== this.currentAppVersion
      if (crossedHostVersion) {
        state = {
          schemaVersion: 1,
          current: state.current,
        }
      } else {
        state = {
          schemaVersion: 1,
          ...(state.previous?.appVersion === this.currentAppVersion
            ? { current: state.previous }
            : {}),
          ...(state.pending ? { pending: state.pending } : {}),
        }
      }
    } else if (state.pending?.appVersion === this.currentAppVersion) {
      state = {
        schemaVersion: 1,
        ...(state.current ? { previous: state.current } : {}),
        current: state.pending,
        activationInProgress: true,
      }
    }

    const current = state.current?.appVersion === this.currentAppVersion ? state.current : undefined
    let paths: ComponentPaths
    try {
      paths =
        current || !this.deferBundledExecutorValidation
          ? await this.checkedPaths(packaged, current)
          : await this.resolvePaths(packaged)
    } catch (error) {
      if (!current) throw error
      console.error('[components] active component set is invalid; using packaged resources', error)
      // A local build may reject components that another installed build still needs.
      this.usingPackagedFallback = true
      return this.deferBundledExecutorValidation
        ? this.resolvePaths(packaged)
        : this.checkedPaths(packaged)
    }
    if (state !== saved) await this.writeState(state)
    return paths
  }

  async confirmStartup(): Promise<void> {
    if (this.usingPackagedFallback) return
    const state = await this.readState()
    if (!state.activationInProgress) return
    await this.writeState({
      schemaVersion: 1,
      ...(state.current ? { current: state.current } : {}),
    })
  }

  async rollbackStartup(): Promise<boolean> {
    if (this.usingPackagedFallback) return false
    const state = await this.readState()
    if (!state.activationInProgress) return false
    if (
      state.current?.stagedFromAppVersion !== undefined &&
      state.current.stagedFromAppVersion !== this.currentAppVersion
    ) {
      await this.writeState({
        schemaVersion: 1,
        ...(state.current?.appVersion === this.currentAppVersion ? { current: state.current } : {}),
      })
      return false
    }
    const previous =
      state.previous?.appVersion === this.currentAppVersion ? state.previous : undefined
    // Never select an older executor that could mutate a newer on-disk layout.
    await this.checkedPaths(await this.packagedManifest(), previous, false)
    await this.writeState({
      schemaVersion: 1,
      ...(previous ? { current: previous } : {}),
    })
    return true
  }

  private async checkedPaths(
    packaged: PackagedComponentManifest,
    current?: ComponentSet,
    allowUnavailableCodex = this.allowUnavailableCodex
  ): Promise<ComponentPaths> {
    const paths = await this.resolvePaths(packaged, current, allowUnavailableCodex)
    await this.validateExecutor(paths.executor)
    return paths
  }

  async stageUpdateForApp(
    appVersion: string,
    channel: string,
    onProgress?: (progress: ComponentDownloadProgress) => void
  ): Promise<boolean> {
    const key = JSON.stringify([appVersion, channel])
    if (this.activeStage) {
      if (this.activeStage.key !== key) {
        await this.activeStage.promise.catch(() => undefined)
        return this.stageUpdateForApp(appVersion, channel, onProgress)
      }
      const active = this.activeStage
      if (onProgress) {
        active.listeners.add(onProgress)
        if (active.progress) onProgress(active.progress)
      }
      try {
        return await active.promise
      } finally {
        if (onProgress) active.listeners.delete(onProgress)
      }
    }
    const listeners = new Set<(progress: ComponentDownloadProgress) => void>()
    if (onProgress) listeners.add(onProgress)
    const promise = this.performStage(appVersion, channel, progress => {
      progress = { ...progress, stageId: this.activeStage?.id }
      if (this.activeStage) this.activeStage.progress = progress
      listeners.forEach(listener => listener(progress))
    })
    this.activeStage = { id: randomUUID(), key, promise, listeners }
    this.log({ event: 'component-stage-started', appVersion, channel })
    try {
      return await promise
    } finally {
      this.activeStage = null
    }
  }

  private async performStage(
    appVersion: string,
    channel: string,
    onProgress: (progress: ComponentDownloadProgress) => void
  ): Promise<boolean> {
    const packaged = await this.packagedManifest()
    if (channel !== 'stable' && channel !== 'beta') {
      throw new Error(`Unsupported component update channel: ${channel}`)
    }
    const target = platformTarget(this.platform, this.arch)
    const manifestUrl = `${this.updateBaseUrl}/components-${channel}-${target.platform}-${target.arch}.json`
    const response = await this.fetch(manifestUrl, { cache: 'no-store' })
    if (!response.ok) {
      throw new Error(`Component manifest request failed: HTTP ${response.status}`)
    }
    const manifest = (await response.json()) as unknown
    const remote = validateRemoteManifest(
      manifest,
      appVersion,
      channel,
      target.platform,
      target.arch
    )
    const state = await this.readState()
    const current =
      !this.usingPackagedFallback && state.current?.appVersion === this.currentAppVersion
        ? state.current
        : undefined
    const effective = current?.components
    const changed = MANAGED_COMPONENT_IDS.some(
      id =>
        remote.components[id].contentSha256 !==
        (effective?.[id].contentSha256 ?? packaged.components[id]?.sha256)
    )
    if (
      !changed &&
      appVersion === this.currentAppVersion &&
      (!this.allowUnavailableCodex || (await this.resolveComponent('codex', packaged, current)))
    )
      return false

    const reusable = await this.resolveComponents(packaged, current)
    const reusableComponents = new Map(reusable.map(component => [component.id, component]))
    const stagedComponents = {} as Record<ManagedComponentId, RemoteComponent>

    const downloads: Array<{ id: ManagedComponentId; component: RemoteComponent }> = []
    await Promise.all(
      MANAGED_COMPONENT_IDS.map(async id => {
        const component = remote.components[id]
        const effectiveComponent = effective?.[id]
        const reusable = reusableComponents.get(id)
        const reusesCurrentContent =
          appVersion === this.currentAppVersion &&
          component.contentSha256 === reusable?.contentSha256
        const reusableContentSha256 = reusable ? await hashComponentPath(reusable.path) : undefined
        if (
          reusable &&
          reusableContentSha256 &&
          (reusesCurrentContent || component.contentSha256 === reusableContentSha256)
        ) {
          this.log({
            event: 'component-reused',
            id,
            reason: reusesCurrentContent ? 'current-content' : 'verified-installed-content',
          })
          // Packaged binaries may have changed during signing or stripping.
          // Cache the installed bytes with their actual hash, independently of the app bundle.
          const descriptor =
            effectiveComponent?.contentSha256 === reusableContentSha256
              ? effectiveComponent
              : await this.packagedComponentDescriptor(
                  component.version,
                  reusable.path,
                  reusableContentSha256
                )
          stagedComponents[id] = {
            ...descriptor,
            version: component.version,
          }
          await this.ensureReusableComponent(id, stagedComponents[id], reusable.path)
        } else {
          const target = this.componentRoot(id, component.archiveSha256)
          const componentPath =
            component.entryPath === '.' ? target : join(target, component.entryPath)
          if (!(await componentMatches(componentPath, component.contentSha256))) {
            downloads.push({ id, component })
            this.log({
              event: 'component-download-required',
              id,
              version: component.version,
              archiveBytes: component.archiveBytes,
            })
          } else {
            this.log({ event: 'component-reused', id, reason: 'verified-cache' })
          }
          stagedComponents[id] = component
        }
      })
    )
    await this.downloadComponents(downloads, onProgress)
    await this.writeState({
      ...state,
      schemaVersion: 1,
      pending: {
        appVersion: remote.appVersion,
        stagedFromAppVersion: this.currentAppVersion,
        components: stagedComponents,
      },
    })
    return true
  }

  private async packagedComponentDescriptor(
    version: string,
    source: string,
    contentSha256: string
  ): Promise<RemoteComponent> {
    const metadata = await stat(source)
    return {
      version,
      contentSha256,
      archiveSha256: contentSha256,
      archiveBytes: 1,
      downloadUrl: 'local://packaged-component',
      entryPath: metadata.isDirectory() ? '.' : basename(source),
    }
  }

  private async ensureReusableComponent(
    id: ManagedComponentId,
    component: RemoteComponent,
    source: string
  ): Promise<void> {
    const target = this.componentRoot(id, component.archiveSha256)
    const componentPath = component.entryPath === '.' ? target : join(target, component.entryPath)
    if (await componentMatches(componentPath, component.contentSha256)) return

    const temporary = `${target}.${process.pid}.tmp`
    await rm(temporary, { recursive: true, force: true })
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    try {
      if (component.entryPath === '.') {
        await cp(source, temporary, { recursive: true, force: true })
      } else {
        await mkdir(temporary, { recursive: true, mode: 0o700 })
        await cp(source, join(temporary, component.entryPath), {
          recursive: true,
          force: true,
        })
      }
      const stagedPath =
        component.entryPath === '.' ? temporary : join(temporary, component.entryPath)
      if (!(await componentMatches(stagedPath, component.contentSha256))) {
        throw new Error(`Reusable component checksum mismatch: ${id}`)
      }
      await rm(target, { recursive: true, force: true })
      await rename(temporary, target)
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }

  private async packagedManifest(): Promise<PackagedComponentManifest> {
    if (this.packaged) return this.packaged
    const path = join(this.resourcesRoot, 'components.json')
    const parsed = JSON.parse(await readFile(path, 'utf8')) as PackagedComponentManifest
    if (parsed.schemaVersion !== 1 || parsed.appVersion !== this.currentAppVersion) {
      throw new Error(`Packaged component manifest is incompatible: ${path}`)
    }
    for (const id of MANAGED_COMPONENT_IDS) {
      const component = parsed.components?.[id]
      if (!component && id === 'codex' && this.allowUnavailableCodex) continue
      if (
        !component ||
        !isText(component.version) ||
        !isSafeRelativePath(component.path) ||
        !isSha256(component.sha256)
      ) {
        throw new Error(`Packaged component metadata is invalid: ${id}`)
      }
    }
    this.packaged = parsed
    return parsed
  }

  private async resolvePaths(
    packaged: PackagedComponentManifest,
    current?: ComponentSet,
    allowUnavailableCodex = this.allowUnavailableCodex
  ): Promise<ComponentPaths> {
    const resolved = await this.resolveComponents(packaged, current, allowUnavailableCodex)
    const paths = {} as Record<ManagedComponentId, string>
    const fingerprints = {} as Record<ManagedComponentId, string>
    const sources = {} as Record<ManagedComponentId, ResolvedComponent['source']>
    let codex: string | undefined
    for (const entry of resolved) {
      paths[entry.id] = entry.path
      fingerprints[entry.id] = entry.contentSha256
      sources[entry.id] = entry.source
      if (entry.id === 'codex') codex = entry.executable
    }
    this.reportPreparation?.('compose-core-plugins', 'started')
    const composedCorePlugins = await this.composeCorePlugins(
      paths.weworkCorePlugins,
      paths.weworkAppStatic,
      fingerprints.weworkCorePlugins,
      fingerprints.weworkAppStatic
    )
    this.reportPreparation?.('compose-core-plugins', 'completed')
    fingerprints.weworkCorePlugins = createHash('sha256')
      .update(fingerprints.weworkCorePlugins)
      .update('\0')
      .update(fingerprints.weworkAppStatic)
      .digest('hex')
    return {
      coreDsh: paths.coreDsh,
      weworkCorePlugins: composedCorePlugins,
      bundledPlugins: paths.bundledPlugins,
      executor: paths.executor,
      ...(codex ? { codex } : {}),
      dws: paths.dws,
      dwsSource: sources.dws,
      contentSha256: fingerprints,
    }
  }

  private async resolveCodexBinary(componentPath: string): Promise<string> {
    const componentMetadata = await stat(componentPath)
    let binaryPath = componentPath
    if (componentMetadata.isDirectory()) {
      const manifestPath = join(componentPath, 'WEGENT_CODEX_BINARY.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as unknown
      if (!isRecord(manifest) || !isSafeRelativePath(manifest.binaryPath)) {
        throw new Error(`Codex runtime metadata is invalid: ${manifestPath}`)
      }
      binaryPath = join(componentPath, manifest.binaryPath)
    } else if (!componentMetadata.isFile()) {
      throw new Error(`Codex runtime component is invalid: ${componentPath}`)
    }

    const binaryMetadata = await stat(binaryPath)
    if (!binaryMetadata.isFile()) {
      throw new Error(`Codex executable is invalid: ${binaryPath}`)
    }
    const hostName = this.platform === 'win32' ? 'codex-code-mode-host.exe' : 'codex-code-mode-host'
    const hostPath = join(dirname(binaryPath), hostName)
    const hostMetadata = await stat(hostPath)
    if (!hostMetadata.isFile()) {
      throw new Error(`Codex code-mode host is invalid: ${hostPath}`)
    }
    return binaryPath
  }

  private async resolveComponents(
    packaged: PackagedComponentManifest,
    current?: ComponentSet,
    allowUnavailableCodex = this.allowUnavailableCodex
  ): Promise<ResolvedComponent[]> {
    const components = await Promise.all(
      MANAGED_COMPONENT_IDS.map(id =>
        this.resolveComponent(id, packaged, current, allowUnavailableCodex)
      )
    )
    return components.filter(component => component !== null)
  }

  private async resolveComponent(
    id: ManagedComponentId,
    packaged: PackagedComponentManifest,
    current?: ComponentSet,
    allowUnavailableCodex = this.allowUnavailableCodex
  ): Promise<ResolvedComponent | null> {
    const bundled = packaged.components[id]
    const active = current?.components[id]
    const optional = id === 'codex' && allowUnavailableCodex
    if (!bundled && !active && optional) return null
    try {
      const component = await this.resolveComponentSource(id, bundled, active)
      if (id === 'codex') component.executable = await this.resolveCodexBinary(component.path)
      return component
    } catch (error) {
      if (!optional) throw error
      this.log({ event: 'optional-component-unavailable', id, error: String(error) })
      return null
    }
  }

  private async resolveComponentSource(
    id: ManagedComponentId,
    bundled: PackagedComponent | undefined,
    active: RemoteComponent | undefined
  ): Promise<ResolvedComponent> {
    if (active) {
      const root = this.componentRoot(id, active.archiveSha256)
      const path = active.entryPath === '.' ? root : join(root, active.entryPath)
      if (await componentMatches(path, active.contentSha256)) {
        return { id, path, contentSha256: active.contentSha256, source: 'managed' }
      }
      if (active.contentSha256 !== bundled?.sha256) {
        throw new Error(`Managed component checksum mismatch: ${id}`)
      }
    }
    if (!bundled) throw new Error(`Bundled component metadata is missing: ${id}`)
    return {
      id,
      path: await this.packagedComponentPath(id, bundled),
      contentSha256: bundled.sha256,
      source: 'bundled',
    }
  }

  private async packagedComponentPath(
    id: ManagedComponentId,
    component: PackagedComponent
  ): Promise<string> {
    if (component.archive)
      return materializeBundledComponentArchive(
        this.resourcesRoot,
        id === 'bundledPlugins' && this.bundledPluginsCache
          ? this.bundledPluginsCache
          : join(this.bundledRoot, 'packaged', id),
        component.archive,
        component.sha256,
        (step, status, details) =>
          this.reportPreparation?.(step, status, { component: id, ...details })
      )
    const path = join(this.resourcesRoot, component.path)
    await stat(path)
    return path
  }

  private async composeCorePlugins(
    corePlugins: string,
    appStatic: string,
    coreSha256: string,
    staticSha256: string
  ): Promise<string> {
    const fingerprint = createHash('sha256')
      .update(process.platform === 'win32' ? 'windows-owned-plugin-files-v1\0' : '')
      .update(coreSha256)
      .update('\0')
      .update(staticSha256)
      .digest('hex')
    const target = join(this.bundledRoot, 'composed', 'wework-core-plugins', fingerprint)
    return publishImmutableDirectory(target, content =>
      this.populateCorePlugins(corePlugins, appStatic, content)
    )
  }

  private async populateCorePlugins(
    corePlugins: string,
    appStatic: string,
    content: string
  ): Promise<void> {
    await this.copyDirectoryEntries(corePlugins, content, new Set(['wework-app']))
    const appRoot = join(content, 'wework-app')
    await mkdir(appRoot, { recursive: true, mode: 0o700 })
    await this.copyDirectoryEntries(join(corePlugins, 'wework-app'), appRoot, new Set(['web']))
    const webRoot = join(appRoot, 'web')
    await mkdir(webRoot, { recursive: true, mode: 0o700 })
    await this.linkDirectoryEntries(
      join(corePlugins, 'wework-app', 'web'),
      webRoot,
      new Set(WEWORK_APP_STATIC_DIRECTORIES)
    )
    for (const directory of WEWORK_APP_STATIC_DIRECTORIES) {
      await this.linkEntry(join(appStatic, directory), join(webRoot, directory))
    }
  }

  private async copyDirectoryEntries(
    source: string,
    destination: string,
    excluded: ReadonlySet<string>
  ): Promise<void> {
    const entries = await readdir(source, { withFileTypes: true })
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (excluded.has(entry.name)) continue
      await copyManagedPlugin(join(source, entry.name), join(destination, entry.name))
    }
  }

  private async linkDirectoryEntries(
    source: string,
    destination: string,
    excluded: ReadonlySet<string>
  ): Promise<void> {
    const entries = await readdir(source, { withFileTypes: true })
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (excluded.has(entry.name)) continue
      await this.linkEntry(join(source, entry.name), join(destination, entry.name))
    }
  }

  private async linkEntry(source: string, destination: string): Promise<void> {
    if (process.platform === 'win32') {
      await copyManagedPlugin(source, destination)
      return
    }
    const metadata = await lstat(source)
    if (metadata.isDirectory()) {
      await symlink(source, destination, 'dir')
      return
    }
    if (metadata.isFile()) {
      await cp(source, destination)
      return
    }
    throw new Error(`Unsupported Wework app component entry: ${source}`)
  }

  private async downloadComponents(
    downloads: Array<{ id: ManagedComponentId; component: RemoteComponent }>,
    onProgress: (progress: ComponentDownloadProgress) => void
  ): Promise<void> {
    const progress: ComponentDownloadProgress = {
      downloadedBytes: 0,
      totalBytes: downloads.reduce((sum, item) => sum + item.component.archiveBytes, 0),
      completedComponents: 0,
      totalComponents: downloads.length,
    }
    onProgress({ ...progress })
    const controller = new AbortController()
    let next = 0
    let failure: unknown
    const worker = async () => {
      while (!controller.signal.aborted && next < downloads.length) {
        const { id, component } = downloads[next++]!
        try {
          await this.downloadComponent(id, component, controller.signal, bytes => {
            progress.downloadedBytes += bytes
            onProgress({ ...progress })
          })
          progress.completedComponents++
          onProgress({ ...progress })
          this.log({ event: 'component-downloaded', id, archiveBytes: component.archiveBytes })
        } catch (error) {
          if (!controller.signal.aborted) failure = error
          controller.abort()
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, downloads.length) }, worker))
    if (controller.signal.aborted) throw failure
  }

  private async downloadComponent(
    id: ManagedComponentId,
    component: RemoteComponent,
    signal: AbortSignal,
    onBytes: (bytes: number) => void
  ): Promise<void> {
    for (let attempt = 1; attempt <= COMPONENT_DOWNLOAD_MAX_ATTEMPTS; attempt++) {
      let attemptBytes = 0
      try {
        await this.ensureComponent(id, component, signal, bytes => {
          attemptBytes += bytes
          onBytes(bytes)
        })
        return
      } catch (error) {
        if (attemptBytes > 0) onBytes(-attemptBytes)
        const canRetry =
          attempt < COMPONENT_DOWNLOAD_MAX_ATTEMPTS &&
          !signal.aborted &&
          isTransientDownloadError(error)
        if (!canRetry) throw error
        this.log({
          event: 'component-download-retry',
          id,
          attempt,
          ...errorLogFields(error),
        })
        await this.retryDelay(attempt)
      }
    }
  }

  private async ensureComponent(
    id: ManagedComponentId,
    component: RemoteComponent,
    signal: AbortSignal,
    onBytes: (bytes: number) => void
  ): Promise<void> {
    const target = this.componentRoot(id, component.archiveSha256)
    const componentPath = component.entryPath === '.' ? target : join(target, component.entryPath)
    if (await componentMatches(componentPath, component.contentSha256)) return

    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    const archive = `${target}.${process.pid}.tar.gz`
    const temporary = `${target}.${process.pid}.tmp`
    await rm(archive, { force: true })
    await rm(temporary, { recursive: true, force: true })
    try {
      const response = await this.fetch(component.downloadUrl, { cache: 'no-store', signal })
      if (!response.ok || !response.body) {
        throw new ComponentDownloadHttpError(id, response.status)
      }
      await pipeline(
        Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            onBytes(chunk.length)
            callback(null, chunk)
          },
        }),
        createWriteStream(archive, { mode: 0o600 }),
        { signal }
      )
      const archiveMetadata = await stat(archive)
      if (archiveMetadata.size !== component.archiveBytes) {
        throw new Error(`Component archive size mismatch: ${id}`)
      }
      if ((await sha256(archive)) !== component.archiveSha256) {
        throw new Error(`Component archive checksum mismatch: ${id}`)
      }
      await mkdir(temporary, { recursive: true, mode: 0o700 })
      await tar.x({ cwd: temporary, file: archive, gzip: true, strict: true })
      if (
        !(await componentMatches(
          component.entryPath === '.' ? temporary : join(temporary, component.entryPath),
          component.contentSha256
        ))
      ) {
        throw new Error(`Extracted component checksum mismatch: ${id}`)
      }
      await rm(target, { recursive: true, force: true })
      await rename(temporary, target)
    } finally {
      await rm(archive, { force: true })
      await rm(temporary, { recursive: true, force: true })
    }
  }

  private componentRoot(id: ManagedComponentId, archiveSha256: string): string {
    return join(this.root, 'blobs', id, archiveSha256)
  }

  private async readState(): Promise<ComponentState> {
    try {
      const parsed = JSON.parse(await readFile(join(this.root, 'state.json'), 'utf8')) as unknown
      return validateState(parsed)
    } catch {
      return { schemaVersion: 1 }
    }
  }

  private async writeState(state: ComponentState): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const path = join(this.root, 'state.json')
    const temporary = `${path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, path)
    // Reclaiming superseded blobs is best effort: the committed state is already
    // durable, so a cleanup failure must never fail the transition that wrote it.
    await this.pruneSupersededBlobs(state).catch(error => {
      this.log({
        event: 'component-blob-prune-failed',
        reason: error instanceof Error ? error.message : String(error),
      })
    })
  }

  /**
   * Component blobs are keyed by archive checksum, so every published version
   * materializes a new directory and nothing else ever removes the old ones.
   * They dominate the managed-component cache, so drop every blob the committed
   * state no longer references while keeping the rollback set intact.
   *
   * Staging publishes its blob directories before it commits the pending
   * reference, so a sweep racing it could delete a download that is about to be
   * referenced. Activation has the same problem for the set that survives a
   * trial, and it additionally runs on the startup path, where a large first
   * sweep would stall the launch. Both settle later: confirmation and rollback
   * write the authoritative set and reclaim from there.
   */
  private async pruneSupersededBlobs(state: ComponentState): Promise<void> {
    if (this.activeStage || state.activationInProgress) return
    for (const target of await this.supersededBlobs(state)) {
      await rm(target.path, { recursive: true, force: true })
      this.log({
        event: 'component-blob-pruned',
        id: target.id,
        archiveSha256: target.archiveSha256,
      })
    }
  }

  private async supersededBlobs(state: ComponentState): Promise<SupersededBlob[]> {
    const targets: SupersededBlob[] = []
    for (const [id, keep] of retainedBlobs(state)) {
      const directory = join(this.root, 'blobs', id)
      let entries
      try {
        entries = await readdir(directory, { withFileTypes: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || !isSha256(entry.name) || keep.has(entry.name)) continue
        targets.push({ id, archiveSha256: entry.name, path: join(directory, entry.name) })
      }
    }
    return targets
  }

  /**
   * The targets a settled launch may reclaim, or `null` when a stage or an
   * activation is in flight and nothing can be measured yet. `null` is distinct
   * from an empty list so callers can report "not now" instead of "nothing here".
   */
  private async settledSupersededBlobs(): Promise<SupersededBlob[] | null> {
    const state = await this.readState()
    if (this.activeStage || state.activationInProgress) return null
    return this.supersededBlobs(state)
  }

  /** What a sweep would reclaim right now, without removing anything. */
  async componentCacheUsage(): Promise<ComponentCacheUsage> {
    const targets = await this.settledSupersededBlobs()
    if (!targets) return { directories: 0, bytes: 0, deferred: true }
    let bytes = 0
    for (const target of targets) bytes += await directoryBytes(target.path)
    return { directories: targets.length, bytes }
  }

  /** Reclaim superseded component blobs. Safe to call from a settled launch. */
  async pruneCache(): Promise<ComponentCacheUsage> {
    const targets = await this.settledSupersededBlobs()
    if (!targets) return { directories: 0, bytes: 0, deferred: true }
    let bytes = 0
    let directories = 0
    let interrupted = false
    for (const target of targets) {
      // Selection happened once, so re-check the two things that could have
      // changed since: a stage may have started, and a stage that reused this
      // directory may have committed it to `pending`. Stop rather than guess.
      if (this.activeStage) {
        interrupted = true
        break
      }
      if (
        retainedBlobs(await this.readState())
          .get(target.id)
          ?.has(target.archiveSha256)
      )
        continue
      const size = await directoryBytes(target.path)
      await rm(target.path, { recursive: true, force: true })
      this.log({
        event: 'component-blob-pruned',
        id: target.id,
        archiveSha256: target.archiveSha256,
      })
      bytes += size
      directories += 1
    }
    // Totals always cover what was actually removed. `deferred` marks a sweep
    // that stopped early, so a caller can report it as unfinished instead of
    // reading a small total as a completed cleanup.
    return interrupted ? { directories, bytes, deferred: true } : { directories, bytes }
  }
}

// Electron's net.fetch reports network failures as `net::ERR_*` messages instead of Node's error
// codes and `fetch failed` text, so both shapes have to read as transient. `net::ERR_ABORTED` means
// the caller cancelled the request, which the download loop already excludes from retries.
const CHROMIUM_NETWORK_FAILURE = /\bnet::ERR_(?!ABORTED\b)[A-Z_]+\b/
const TRANSIENT_FETCH_MESSAGE =
  /\b(?:fetch failed|failed to fetch|network error|socket hang up|terminated)\b/i

function isTransientDownloadError(error: unknown): boolean {
  let current = error
  const visited = new Set<unknown>()
  while (current != null && !visited.has(current)) {
    visited.add(current)
    if (current instanceof ComponentDownloadHttpError) {
      return current.status === 408 || current.status === 429 || current.status >= 500
    }
    if (current instanceof Error) {
      const code = errorCode(current)
      if (
        code &&
        /^(?:ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_SOCKET)$/.test(
          code
        )
      ) {
        return true
      }
      if (
        TRANSIENT_FETCH_MESSAGE.test(current.message) ||
        CHROMIUM_NETWORK_FAILURE.test(current.message)
      ) {
        return true
      }
      current = current.cause
      continue
    }
    break
  }
  return false
}

function errorLogFields(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { errorType: typeof error }
  const code = errorCode(error)
  return {
    errorType: error.name,
    ...(code ? { errorCode: code } : {}),
  }
}

function errorCode(error: Error): string | null {
  if (!('code' in error) || typeof error.code !== 'string') return null
  return error.code
}

class ComponentDownloadHttpError extends Error {
  constructor(
    readonly id: ManagedComponentId,
    readonly status: number
  ) {
    super(`Component download failed for ${id}: HTTP ${status}`)
    this.name = 'ComponentDownloadHttpError'
  }
}

function platformTarget(
  platform: NodeJS.Platform,
  arch: string
): { platform: string; arch: string } {
  const targetPlatform =
    platform === 'darwin'
      ? 'macos'
      : platform === 'win32'
        ? 'windows'
        : platform === 'linux'
          ? 'linux'
          : null
  if (!targetPlatform || (arch !== 'arm64' && arch !== 'x64')) {
    throw new Error(`Unsupported component update target: ${platform}-${arch}`)
  }
  return { platform: targetPlatform, arch }
}

function validateRemoteManifest(
  input: unknown,
  appVersion: string,
  channel: string,
  platform: string,
  arch: string
): RemoteComponentManifest {
  if (!isRecord(input)) throw new Error('Component manifest must be an object')
  if (
    input.schemaVersion !== 1 ||
    input.appVersion !== appVersion ||
    input.channel !== channel ||
    input.platform !== platform ||
    input.arch !== arch ||
    !isRecord(input.components)
  ) {
    throw new Error('Component manifest is incompatible with this application')
  }
  for (const id of MANAGED_COMPONENT_IDS) validateRemoteComponent(input.components[id], id)
  return input as unknown as RemoteComponentManifest
}

function validateRemoteComponent(input: unknown, id: ManagedComponentId): void {
  if (
    !isRecord(input) ||
    !isText(input.version) ||
    !isSha256(input.contentSha256) ||
    !isSha256(input.archiveSha256) ||
    typeof input.archiveBytes !== 'number' ||
    !Number.isSafeInteger(input.archiveBytes) ||
    input.archiveBytes <= 0 ||
    !isText(input.downloadUrl) ||
    !isSafeEntryPath(input.entryPath)
  ) {
    throw new Error(`Component manifest entry is invalid: ${id}`)
  }
}

function validateState(input: unknown): ComponentState {
  if (!isRecord(input) || input.schemaVersion !== 1) return { schemaVersion: 1 }
  for (const key of ['current', 'previous', 'pending'] as const) {
    const value = input[key]
    if (value === undefined) continue
    if (
      !isRecord(value) ||
      !isText(value.appVersion) ||
      (value.stagedFromAppVersion !== undefined && !isText(value.stagedFromAppVersion)) ||
      !isRecord(value.components)
    ) {
      return { schemaVersion: 1 }
    }
    for (const id of MANAGED_COMPONENT_IDS) {
      try {
        validateRemoteComponent(value.components[id], id)
      } catch {
        return { schemaVersion: 1 }
      }
    }
  }
  if (input.activationInProgress !== undefined && typeof input.activationInProgress !== 'boolean') {
    return { schemaVersion: 1 }
  }
  return input as unknown as ComponentState
}

async function componentMatches(path: string, expectedSha256: string): Promise<boolean> {
  try {
    return (await hashComponentPath(path)) === expectedSha256
  } catch {
    return false
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

async function directoryBytes(path: string): Promise<number> {
  let total = 0
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) total += await directoryBytes(child)
    else if (entry.isFile()) total += (await stat(child)).size
  }
  return total
}

function retainedBlobs(state: ComponentState): Map<ManagedComponentId, Set<string>> {
  const retained = new Map<ManagedComponentId, Set<string>>()
  for (const set of [state.current, state.previous, state.pending]) {
    if (!set) continue
    for (const [id, component] of Object.entries(set.components) as [
      ManagedComponentId,
      RemoteComponent,
    ][]) {
      if (!isSha256(component?.archiveSha256)) continue
      const keep = retained.get(id) ?? new Set<string>()
      keep.add(component.archiveSha256)
      retained.set(id, keep)
    }
  }
  return retained
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function isSafeRelativePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    value.split('/').every(part => part !== '' && part !== '.' && part !== '..')
  )
}

function isSafeEntryPath(value: unknown): value is string {
  return value === '.' || isSafeRelativePath(value)
}
