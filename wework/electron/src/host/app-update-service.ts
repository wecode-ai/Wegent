import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { cloudFetch } from './cloud-http.js'
import type {
  WeworkUpdateChannel,
  WeworkUpdateDownloadProgress,
  WeworkUpdateInfo,
  WeworkUpdateFailureStage,
} from './app-update-progress.js'
import {
  compareVersions,
  upgradeTargets,
  validateUpgradeCatalog,
  type UpgradeCatalog,
  type UpgradeRelease,
} from '../runtime/upgrade-policy.mjs'
import { planUpdateRetry, releaseRetryConfirmation } from '../runtime/release-update-history.js'
import { releaseArchive } from '../runtime/release-archive-cache.js'
import {
  atomicReleaseWrite,
  optionalText,
  ReleaseStore,
  sameReleasePath,
  type DesktopRelease,
  type ReleasePruneFailure,
} from '../runtime/release-store.js'
import {
  currentCoreProfile,
  profileRevision,
  retainReleaseProfile,
} from '../runtime/release-profile.js'
import type { ComponentPaths } from '../runtime/component-update-manager.js'
import { snapshotReleaseData } from '../runtime/release-snapshot.js'
import { verifyReleaseSignature } from '../runtime/release-signature.js'
import { extractPhysicalRelease, removePhysicalRelease } from '../runtime/physical-release-files.js'
import { preparationStep } from '../runtime/release-preparation.js'
import { prepareReleaseProcess } from '../runtime/release-preparation-progress.mjs'
import { terminateProcessTree } from '../runtime/runtime-supervisor.js'
import { runWithTimeout } from '../runtime/timeout.js'

export const UPDATE_SHUTDOWN_TIMEOUT_MS = 30_000

export type { WeworkUpdateChannel, WeworkUpdateInfo } from './app-update-progress.js'
export type AppUpdateController = Pick<
  AppUpdateService,
  'check' | 'download' | 'downloadProgress' | 'createInstallAction'
> & {
  previousRelease?: () => Promise<{ version: string; restoreRequired: boolean } | null>
  createRollbackAction?: (restoreConfirmed: boolean) => () => Promise<void>
}

export interface AppUpdateServiceOptions {
  store: ReleaseStore
  dataDirectory: string
  executorHome: string
  currentVersion: string
  executable: string
  resources: string
  runtimeRoot: string
  componentDataDirectory?: string
  runningComponents?: () => ComponentPaths | null | Promise<ComponentPaths | null>
  dataSchema: number
  readableDataSchemas: number[]
  updateBaseUrl: string
  isPackaged: boolean
  shutdown: (signal?: AbortSignal) => Promise<void>
  shutdownTimeoutMs?: number
  preferencesUnreadable?: () => boolean
  installerTakeoverPending?: () => boolean
  restart: () => void
  fetch?: typeof fetch
  log?: (event: Record<string, unknown>) => void
  onInstallFailure?: (error: unknown, stopping: boolean) => void
}

export class AppUpdateService {
  private progress: WeworkUpdateDownloadProgress = { downloadedBytes: 0, totalBytes: null }
  private pending: UpgradeRelease | null = null
  private archiveBases: UpgradeRelease[] = []
  private pendingUpdate: WeworkUpdateInfo | null = null
  private prepared: DesktopRelease | null = null
  private readyProgress: WeworkUpdateDownloadProgress | null = null
  private channel: WeworkUpdateChannel = 'stable'
  private checkTask: {
    channel: WeworkUpdateChannel
    promise: Promise<WeworkUpdateInfo | null>
  } | null = null
  private downloadTask: {
    channel: WeworkUpdateChannel
    retryToken?: string
    refresh: Promise<WeworkUpdateInfo | null>
    promise: Promise<void>
  } | null = null
  private installPromise: Promise<void> | null = null
  private snapshotMaintenance: Promise<void> | null = null
  private stopping = false
  private failureStage: WeworkUpdateFailureStage = 'check'
  private preparedRetryToken: string | undefined
  private readonly fetch: typeof fetch

  constructor(private readonly options: AppUpdateServiceOptions) {
    this.fetch = options.fetch ?? cloudFetch
  }

  maintainRollbackSnapshots(): Promise<void> {
    if (this.snapshotMaintenance) return this.snapshotMaintenance
    if (!this.options.isPackaged || this.installPromise || this.stopping) return Promise.resolve()
    this.snapshotMaintenance = this.options.store
      .pruneSnapshots()
      .then(result => {
        if (result.status === 'skipped')
          this.log({ event: 'release-snapshot-prune-skipped', reason: result.reason })
        else if (result.status === 'partial')
          this.log({
            event: 'release-snapshot-prune-partial',
            failureCount: result.failures.length,
            failures: summarizePruneFailures(result.failures),
          })
      })
      .catch(error => {
        this.log({ event: 'release-snapshot-prune-failed', reason: String(error) })
      })
      .finally(() => {
        this.snapshotMaintenance = null
      })
    return this.snapshotMaintenance
  }

  private async readCatalog(channel: WeworkUpdateChannel): Promise<UpgradeCatalog> {
    const platform =
      process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'
    const response = await this.fetch(
      `${this.options.updateBaseUrl.replace(/\/+$/, '')}/components-${channel}-${platform}-${process.arch}.json`,
      { cache: 'no-store' }
    )
    if (!response.ok)
      throw new Error(`Verified upgrade catalog request failed: HTTP ${response.status}`)
    const manifest = (await response.json()) as { upgradePolicy?: unknown }
    if (!manifest.upgradePolicy)
      throw new Error('This update channel has no verified upgrade policy yet')
    const catalog = validateUpgradeCatalog(manifest.upgradePolicy)
    if (
      catalog.channel !== channel ||
      catalog.platform !== platform ||
      catalog.arch !== process.arch
    )
      throw new Error('Upgrade catalog target mismatch')
    return catalog
  }

  async check(channel: WeworkUpdateChannel): Promise<WeworkUpdateInfo | null> {
    this.assertNotInstalling()
    const download = this.downloadTask
    if (download) {
      if (download.channel === channel) return download.refresh
      await download.promise.catch(() => undefined)
      return this.check(channel)
    }
    const check = this.checkTask
    if (check) {
      if (check.channel === channel) return check.promise
      await check.promise.catch(() => undefined)
      return this.check(channel)
    }
    const promise = this.performCheck(channel)
    this.checkTask = { channel, promise }
    try {
      return await promise
    } finally {
      this.checkTask = null
    }
  }

  private async performCheck(channel: WeworkUpdateChannel): Promise<WeworkUpdateInfo | null> {
    if (!this.options.isPackaged)
      throw new Error('Wework updater is only available in a packaged desktop app.')
    const catalog = await this.readCatalog(channel)
    const { plan, retryConfirmation } = planUpdateRetry(
      catalog,
      this.options.currentVersion,
      await this.options.store.rollbackHistory()
    )
    this.channel = channel
    this.archiveBases = catalog.releases
    if (!plan) {
      this.pending = null
      this.pendingUpdate = null
      this.clearPreparedRelease()
      if (
        catalog.releases.some(
          r => !r.revoked && compareVersions(r.version, this.options.currentVersion) > 0
        )
      ) {
        throw Object.assign(
          new Error(
            'No verified upgrade path is available from this version. Check again after a tested path is published.'
          ),
          { code: 'UPGRADE_PATH_UNAVAILABLE' }
        )
      }
      return null
    }
    if (
      !matchesRelease(this.pending, plan.next) ||
      (this.prepared && !(await this.profileStillCurrent()))
    ) {
      this.clearPreparedRelease()
    }
    this.pending = plan.next
    this.pendingUpdate = {
      currentVersion: this.options.currentVersion,
      version: plan.next.version,
      readyToInstall:
        this.prepared !== null &&
        (!retryConfirmation || retryConfirmation.token === this.preparedRetryToken),
      body: plan.next.notes,
      targetVersion: plan.targetVersion,
      path: plan.path,
      ...(retryConfirmation ? { retryConfirmation } : {}),
    }
    this.progress = { ...this.progress, update: this.pendingUpdate }
    return this.pendingUpdate
  }

  private clearPreparedRelease(): void {
    this.prepared = null
    this.readyProgress = null
    this.preparedRetryToken = undefined
    if (this.progress.phase === 'ready') {
      this.progress = { downloadedBytes: 0, totalBytes: null }
    }
  }

  downloadProgress(): WeworkUpdateDownloadProgress {
    return this.progress
  }

  async download(channel = this.channel, retryToken?: string): Promise<void> {
    this.assertNotInstalling()
    const download = this.downloadTask
    if (download) {
      if (download.channel === channel && download.retryToken === retryToken)
        return download.promise
      await download.promise.catch(() => undefined)
      return this.download(channel, retryToken)
    }
    const canReuse = this.channel === channel && this.progress.phase === 'ready'
    this.progress = { downloadedBytes: 0, totalBytes: null, phase: 'preparing' }
    this.failureStage = 'check'
    const refresh = Promise.resolve(this.checkTask?.promise)
      .catch(() => undefined)
      .then(async () => {
        if (
          canReuse &&
          this.channel === channel &&
          this.prepared &&
          (await this.profileStillCurrent())
        )
          return this.pendingUpdate
        return this.performCheck(channel)
      })
    const promise = this.performDownload(refresh, retryToken)
      .catch(error => {
        this.log({
          event: 'release-preparation-failed',
          phase: this.progress.phase,
          errorType: error instanceof Error ? error.name : typeof error,
          errorMessage:
            error instanceof Error
              ? error.message.replace(/https?:\/\/[^\s]+/g, '[URL removed]').slice(0, 2000)
              : String(error),
        })
        this.progress = {
          ...this.progress,
          phase: 'failed',
          failure: {
            message: error instanceof Error ? error.message : String(error),
            stage:
              error instanceof Error && 'stage' in error
                ? (error.stage as WeworkUpdateFailureStage)
                : this.failureStage,
            retryable: true,
            ...(error instanceof Error && 'code' in error && typeof error.code === 'string'
              ? { code: error.code }
              : {}),
          },
        }
        throw error
      })
      .finally(() => {
        this.downloadTask = null
      })
    this.downloadTask = { channel, refresh, promise, retryToken }
    return promise
  }

  private async performDownload(
    refresh: Promise<WeworkUpdateInfo | null>,
    retryToken?: string
  ): Promise<void> {
    const update = await refresh
    if (!update) {
      this.progress = { ...this.progress, phase: 'upToDate', update: null }
      return
    }
    this.progress = { ...this.progress, update }
    if (
      (update.retryConfirmation &&
        retryToken !== update.retryConfirmation.token &&
        this.preparedRetryToken !== update.retryConfirmation.token) ||
      (retryToken && retryToken !== update.retryConfirmation?.token)
    )
      throw Object.assign(
        new Error('Confirm whether to retry the previously rolled-back update.'),
        { code: 'UPDATE_RETRY_CONFIRMATION_REQUIRED' }
      )
    if (this.prepared && this.readyProgress && (await this.profileStillCurrent())) {
      this.preparedRetryToken = update.retryConfirmation?.token
      this.pendingUpdate = { ...update, readyToInstall: true }
      this.progress = { ...this.readyProgress, update: this.pendingUpdate }
      return
    }
    this.prepared = null
    this.readyProgress = null
    await this.prepare(this.pending!)
    this.preparedRetryToken = retryToken
    this.readyProgress = this.progress
  }

  private async prepare(pending: UpgradeRelease): Promise<void> {
    this.failureStage = 'prepare'
    if (this.options.installerTakeoverPending?.())
      throw new Error('The installed version is still being registered')
    const started = performance.now()
    this.log({ event: 'release-preparation-started', version: pending.version })
    this.progress = {
      ...this.progress,
      downloadedBytes: 0,
      totalBytes: pending.bytes,
      phase: 'host',
    }
    const store = this.options.store
    const id = `${pending.version}-${randomUUID()}`
    const step = <T>(stage: string, run: () => Promise<T>) => {
      this.failureStage =
        stage === 'download'
          ? 'download'
          : stage === 'host-extraction'
            ? 'extract'
            : stage === 'signature'
              ? 'verify'
              : 'prepare'
      return preparationStep(
        { write: async (_source, line) => this.options.log?.(JSON.parse(line)) },
        { id, version: pending.version },
        stage,
        run
      )
    }
    await step('retain-source', () => this.registerInstalledRelease())
    // Download preparation owns cleanup. Startup cleanup could race creation
    // of the next slot when automatic downloads start immediately after readiness.
    const cleanup = await step('prune', () => store.prune())
    if (cleanup?.status === 'skipped')
      this.log({ event: 'release-prune-skipped', reason: cleanup.reason })
    else if (cleanup?.status === 'partial')
      this.log({
        event: 'release-prune-partial',
        failureCount: cleanup.failures.length,
        failures: summarizePruneFailures(cleanup.failures),
      })
    const slot = store.slot(id)
    await mkdir(slot, { recursive: true, mode: 0o700 })
    try {
      const archive = await step('download', () =>
        releaseArchive(
          store.root,
          pending,
          this.fetch,
          (downloadedBytes, totalBytes) => {
            this.progress = { ...this.progress, downloadedBytes, totalBytes }
          },
          this.archiveBases
        )
      )
      if (archive.reused)
        this.log({
          event: 'release-package-reused',
          version: pending.version,
          sha256: pending.sha256,
        })
      this.progress = { ...this.progress, phase: 'extracting' }
      const host = join(slot, 'host')
      await mkdir(host, { recursive: true, mode: 0o700 })
      await step('host-extraction', () => extractPhysicalRelease(archive.path, host))
      const manifest = JSON.parse(await readFile(join(host, 'wework-release.json'), 'utf8')) as {
        schemaVersion: number
        version: string
        sourceSha: string
        executable: string
        resources: string
      }
      if (
        manifest.schemaVersion !== 1 ||
        manifest.version !== pending.version ||
        manifest.sourceSha !== pending.sourceSha
      )
        throw new Error('Downloaded host release identity mismatch')
      const release: DesktopRelease = {
        schemaVersion: 1,
        id,
        version: pending.version,
        executable: ownedPath(host, manifest.executable),
        resources: ownedPath(host, manifest.resources),
        runtimeRoot: join(slot, 'runtimes'),
        profileRoot: join(slot, 'profile'),
        dataSchema: pending.dataSchema,
        readableDataSchemas: pending.readableDataSchemas,
        packageSha256: pending.sha256,
      }
      await step('signature', () =>
        verifyReleaseSignature(this.options.executable, release.executable)
      )
      this.progress = { ...this.progress, phase: 'runtime' }
      await step('target-preparation', () => this.prepareHostEnvironment(release))
      this.prepared = await store.read(id)
      this.pendingUpdate = { ...this.pendingUpdate!, readyToInstall: true }
      this.progress = { ...this.progress, phase: 'ready', update: this.pendingUpdate }
      this.log({
        event: 'release-prepared',
        version: release.version,
        packageBytes: pending.bytes,
        downloadedBytes: this.progress.downloadedBytes,
        durationMs: Math.round(performance.now() - started),
      })
    } catch (error) {
      try {
        await removePhysicalRelease(slot, { timeoutMs: 15_000 })
      } catch (cleanupError) {
        this.log({
          event: 'release-slot-cleanup-failed',
          slotId: id,
          reason:
            cleanupError instanceof Error
              ? cleanupError.message.replace(/https?:\/\/[^\s]+/g, '[URL removed]').slice(0, 500)
              : String(cleanupError),
        })
      }
      throw error
    }
  }

  async reconcileInstalledRelease(
    components: ComponentPaths | null
  ): Promise<DesktopRelease | null> {
    if (
      !this.options.isPackaged ||
      process.platform !== 'win32' ||
      this.options.installerTakeoverPending?.()
    )
      return null
    const store = this.options.store
    const current = await store.active()
    if (
      !current?.id.startsWith('installed-') ||
      current.version === this.options.currentVersion ||
      resolve(current.executable) !== resolve(this.options.executable) ||
      (await store.activation())
    )
      return null
    await this.registerInstalledRelease(undefined, components)
    return store.active()
  }

  async registerInstalledRelease(
    installationId?: string,
    runningComponents?: ComponentPaths | null
  ): Promise<void> {
    const store = this.options.store
    const current = await store.active().catch(missingRelease)
    const runningRelease = current && (await this.matchesRunningHost(current)) ? current : null
    if (!installationId && runningRelease && !runningRelease.id.startsWith('installed-')) return
    if (
      (await store.activation()) ||
      (process.platform === 'darwin' && (await optionalText(join(store.root, 'macos-rollback'))))
    )
      throw new Error('A release activation or rollback is still in progress')
    const components =
      runningComponents === undefined ? await this.options.runningComponents?.() : runningComponents
    if (!components) throw new Error('The running release component composition is unavailable')
    const id =
      installationId ??
      runningRelease?.id ??
      `installed-${this.options.currentVersion}-${randomUUID()}`
    const retainedRelease = installationId
      ? undefined
      : runningRelease
        ? runningRelease.retainedRelease
        : current?.id
    const release: DesktopRelease = {
      schemaVersion: 1,
      id,
      version: this.options.currentVersion,
      executable: this.options.executable,
      resources: this.options.resources,
      runtimeRoot: this.options.runtimeRoot,
      componentDataDirectory: this.options.componentDataDirectory ?? this.options.dataDirectory,
      profileRoot: await realpath(currentCoreProfile(this.options.dataDirectory)),
      dataSchema: this.options.dataSchema,
      readableDataSchemas: this.options.readableDataSchemas,
      ...(retainedRelease ? { retainedRelease } : {}),
    }
    await store.save(release)
    await atomicReleaseWrite(join(store.slot(id), 'prepared.json'), JSON.stringify({ components }))
    await atomicReleaseWrite(join(store.root, 'bridge'), this.options.executable)
    if (id !== current?.id) {
      await rm(join(store.root, 'previousHealthy'), { force: true })
    }
    await atomicReleaseWrite(join(store.root, 'active'), id)
    if (id !== current?.id)
      this.log({ event: 'installed-release-registered', id, version: release.version })
  }

  private async matchesRunningHost(release: DesktopRelease): Promise<boolean> {
    return (
      release.version === this.options.currentVersion &&
      (await sameReleasePath(release.executable, this.options.executable))
    )
  }

  private async profileStillCurrent(): Promise<boolean> {
    if (!this.prepared) return false
    const prepared = JSON.parse(
      await readFile(join(this.options.store.slot(this.prepared.id), 'prepared.json'), 'utf8')
    ) as { sourceRevision: string }
    return (
      prepared.sourceRevision ===
      (await profileRevision(currentCoreProfile(this.options.dataDirectory)))
    )
  }

  private async prepareHostEnvironment(release: DesktopRelease): Promise<void> {
    const request = join(this.options.store.slot(release.id), 'prepare-request.json')
    await atomicReleaseWrite(
      request,
      JSON.stringify({
        release,
        storeRoot: this.options.store.root,
        sourceProfile: await realpath(currentCoreProfile(this.options.dataDirectory)),
      })
    )
    const environment = { ...process.env }
    for (const key of [
      'WEWORK_RELEASE_SUPERVISED',
      'WEWORK_ACTIVE_RELEASE_ID',
      'WEWORK_RELEASE_ROOT',
      'ELECTRON_RUN_AS_NODE',
    ])
      delete environment[key]
    await prepareReleaseProcess(
      release.executable,
      [
        join(release.resources, 'app.asar', 'dist', 'runtime', 'release-preparation-cli.js'),
        request,
      ],
      {
        env: { ...environment, ELECTRON_RUN_AS_NODE: '1' },
        progress: 'stdout',
        releaseId: release.id,
        version: release.version,
        stop: child => terminateProcessTree(child, 10_000),
      }
    )
  }

  createInstallAction(version = this.pending?.version): () => Promise<void> {
    this.assertReady(version)
    return () => {
      this.assertReady(version)
      const release = this.prepared!
      const pending = this.pending!
      const channel = this.channel
      this.progress = { ...this.progress, phase: 'installing' }
      this.installPromise = Promise.resolve()
        .then(() => this.install(release, pending, channel))
        .catch(error => {
          this.failInstall(error)
          throw error
        })
        .finally(() => {
          this.installPromise = null
        })
      return this.installPromise
    }
  }

  private assertNotInstalling(): void {
    if (this.installPromise || this.stopping) throw new Error('An update operation is in progress')
  }

  private assertReady(version: string | undefined): void {
    this.assertNotInstalling()
    if (
      this.downloadTask ||
      this.checkTask ||
      !version ||
      !this.prepared ||
      this.prepared.version !== version ||
      this.pending?.version !== version
    )
      throw new Error('The pending Wework update is not ready')
  }

  private async install(
    release: DesktopRelease,
    pending: UpgradeRelease,
    channel: WeworkUpdateChannel
  ): Promise<void> {
    const catalog = await this.readCatalog(channel)
    const target = upgradeTargets(catalog, this.options.currentVersion).find(
      r => r.version === release.version
    )
    if (!target || !matchesRelease(pending, target))
      throw new Error('The verified upgrade path was revoked or changed')
    const retry = releaseRetryConfirmation(
      catalog,
      this.options.currentVersion,
      target,
      await this.options.store.rollbackHistory()
    )
    if (retry && retry.token !== this.preparedRetryToken)
      throw new Error('The update retry confirmation changed. Check for updates again.')
    if (!(await this.profileStillCurrent()))
      throw new Error(
        'Plugins changed after preparation. Prepare the update again before restarting.'
      )
    // No new recovery snapshot may be staged while startup maintenance scans.
    await this.snapshotMaintenance
    this.stopping = true
    await this.shutdownForUpdate()
    if (!(await this.profileStillCurrent()))
      throw new Error('Plugin configuration changed before shutdown completed')
    const store = this.options.store
    const current = await store.active()
    if (!current) throw new Error('Current release is missing')
    const snapshot = await snapshotReleaseData(
      this.options.dataDirectory,
      store.root,
      this.options.executorHome,
      current.readableDataSchemas.includes(release.dataSchema) &&
        this.options.preferencesUnreadable?.()
    )
    if (current.id.startsWith('installed-')) {
      const profileRoot = join(store.slot(current.id), `retained-profile-${randomUUID()}`)
      // Record recovery's destination before moving the stopped writer's profile.
      await store.save({ ...current, profileRoot })
      await retainReleaseProfile(this.options.dataDirectory, profileRoot)
    }
    await store.activate(release, snapshot)
    this.options.restart()
  }

  async previousRelease(): Promise<{ version: string; restoreRequired: boolean } | null> {
    const store = this.options.store
    const previousId = await optionalText(join(store.root, 'previousHealthy'))
    if (!previousId) return null
    const current = await store.active().catch(missingRelease)
    if (!current || !(await this.matchesRunningHost(current))) return null
    const previous = await store.read(previousId).catch(missingRelease)
    if (!previous) return null
    return {
      version: previous.version,
      restoreRequired: !previous.readableDataSchemas.includes(current.dataSchema),
    }
  }

  createRollbackAction(restoreConfirmed: boolean): () => Promise<void> {
    return () => {
      if (this.installPromise) return this.installPromise
      if (this.downloadTask || this.checkTask || this.stopping)
        return Promise.reject(new Error('An update operation is in progress'))
      this.progress = { ...this.progress, phase: 'installing' }
      this.installPromise = (async () => {
        const previous = await this.previousRelease()
        if (!previous) throw new Error('No previous healthy release is available')
        if (previous.restoreRequired && !restoreConfirmed)
          throw new Error('Restoring pre-update data requires confirmation')
        const store = this.options.store
        await this.snapshotMaintenance
        this.stopping = true
        await this.shutdownForUpdate()
        const activation = await store.requestRollback()
        if (
          process.env.WEWORK_E2E_CONTROL_URL &&
          process.env.WEWORK_E2E_ROLLBACK_FAILURE === 'after-journal'
        ) {
          await atomicReleaseWrite(join(store.root, 'rollback-interrupted'), activation.token)
          process.exit(3)
        }
        // Bootstrap resumes this journal before restoring data and selecting the
        // retained host. Clearing it here would turn rollback into ordinary startup.
        this.options.restart()
      })()
        .catch(error => {
          this.failInstall(error)
          throw error
        })
        .finally(() => {
          this.installPromise = null
        })
      return this.installPromise
    }
  }

  private failInstall(error: unknown): void {
    this.progress = {
      ...this.progress,
      phase: 'failed',
      failure: {
        message: error instanceof Error ? error.message : String(error),
        stage: 'install',
      },
    }
    this.log({
      event: 'release-operation-failed',
      stopping: this.stopping,
      message: this.progress.failure?.message,
    })
    this.options.onInstallFailure?.(error, this.stopping)
  }

  private shutdownForUpdate(): Promise<void> {
    return runWithTimeout(
      signal => this.options.shutdown(signal),
      this.options.shutdownTimeoutMs ?? UPDATE_SHUTDOWN_TIMEOUT_MS,
      'Desktop services did not stop before the update timed out'
    )
  }

  private log(event: Record<string, unknown>): void {
    try {
      this.options.log?.(event)
    } catch {
      console.error('[app-update] failed to persist release operation log')
    }
  }
}

function summarizePruneFailures(failures: ReleasePruneFailure[]) {
  return failures.slice(0, 10).map(failure => ({
    kind: failure.kind,
    path: failure.path,
    reason: failure.reason.replace(/https?:\/\/[^\s]+/g, '[URL removed]').slice(0, 500),
  }))
}

function missingRelease(error: unknown): null {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  return null
}

function matchesRelease(left: UpgradeRelease | null, right: UpgradeRelease): boolean {
  return (
    left?.version === right.version &&
    left.sha256 === right.sha256 &&
    left.sourceSha === right.sourceSha &&
    left.bytes === right.bytes &&
    left.dataSchema === right.dataSchema &&
    left.readableDataSchemas.length === right.readableDataSchemas.length &&
    left.readableDataSchemas.every((schema, index) => right.readableDataSchemas[index] === schema)
  )
}

function ownedPath(root: string, path: string): string {
  if (typeof path !== 'string' || isAbsolute(path) || /[\r\n\\]/.test(path))
    throw new Error('Unsafe release package path')
  const resolved = resolve(root, path)
  const offset = relative(root, resolved)
  if (!offset || offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset))
    throw new Error('Release package path escapes its slot')
  return resolved
}
