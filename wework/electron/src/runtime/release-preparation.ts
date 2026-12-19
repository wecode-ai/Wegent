import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { materializeBundledRuntimes } from './bundled-runtime-materializer.js'
import { ComponentUpdateManager } from './component-update-manager.js'
import { prepareCoreDshRuntime } from './core-dsh-runtime.js'
import { bundledPluginsCacheDirectory } from './desktop-components.js'
import { cloneReleaseProfile, profileRevision } from './release-profile.js'
import {
  atomicReleaseWrite,
  ReleaseStore,
  sameReleasePath,
  type DesktopRelease,
} from './release-store.js'
import { assertExecutorWorkbenchCompatibility } from './workbench-executor-schema.js'
import { RotatingLog } from './rotating-log.js'
import { recoverReleaseLayout } from './release-layout-recovery.js'
import { prepareMacosReleaseInstallation } from './macos-release-installation.js'
import { assertCredentialStorageCompatibility } from './credential-storage-compatibility.js'

export interface ReleasePreparationRequest {
  release: DesktopRelease
  storeRoot: string
  sourceProfile: string
}

export interface ReleasePreparationStage {
  event: 'release-preparation-stage'
  releaseId: string
  version: string
  stage: string
}

export async function assertReleasePreparationIdentity(
  release: DesktopRelease,
  resources: string,
  version: string,
  dataSchema: number,
  readableDataSchemas: number[]
): Promise<void> {
  if (
    version !== release.version ||
    dataSchema !== release.dataSchema ||
    JSON.stringify([...readableDataSchemas].sort()) !==
      JSON.stringify([...release.readableDataSchemas].sort())
  )
    throw new Error('Target release identity does not match the selected package')
  // Module URLs resolve aliases such as macOS /tmp before reaching this CLI.
  if (!(await sameReleasePath(resources, release.resources)))
    throw new Error('Target release identity does not match the selected package')
}

export async function preparationStep<T>(
  log: Pick<RotatingLog, 'write'>,
  release: Pick<DesktopRelease, 'id' | 'version'>,
  stage: string,
  run: () => Promise<T>,
  onProgress?: (event: ReleasePreparationStage) => void
): Promise<T> {
  const startedAt = performance.now()
  const event: ReleasePreparationStage = {
    event: 'release-preparation-stage',
    releaseId: release.id,
    version: release.version,
    stage,
  }
  onProgress?.(event)
  const write = (phase: string) =>
    log
      .write(
        'supervisor',
        JSON.stringify({
          ...event,
          phase,
          elapsedMs: Math.round(performance.now() - startedAt),
        })
      )
      .catch(error => {
        console.error('[release-preparation-log]', error)
      })
  await write('started')
  try {
    const result = await run()
    await write('completed')
    return result
  } catch (error) {
    await write('failed')
    throw error
  }
}

/** Runs in the target package, before importing main or opening any live application data. */
export async function prepareReleaseEnvironment(
  requestFile: string,
  resources: string,
  version: string,
  dataSchema: number,
  readableDataSchemas: number[],
  onProgress?: (event: ReleasePreparationStage) => void
): Promise<void> {
  const request = JSON.parse(await readFile(requestFile, 'utf8')) as ReleasePreparationRequest
  const { release } = request
  await assertReleasePreparationIdentity(
    release,
    resources,
    version,
    dataSchema,
    readableDataSchemas
  )
  const store = new ReleaseStore(request.storeRoot)
  await assertCredentialStorageCompatibility(store, resources)
  const log = new RotatingLog({
    path: join(dirname(request.storeRoot), 'logs', 'release-preparation.log'),
  })
  const step = <T>(stage: string, run: () => Promise<T>) =>
    preparationStep(log, release, stage, run, onProgress)
  const sourceRevision = await step('profile-copy', () =>
    cloneReleaseProfile(request.sourceProfile, release.profileRoot)
  )
  const bundledAssetsOnly: typeof fetch = async () => {
    throw new Error('The complete release package is missing preparation assets')
  }
  const manager = new ComponentUpdateManager({
    // Codex's plugin cache can retain executable paths after a rollback.
    bundledPluginsCache: bundledPluginsCacheDirectory(dirname(store.root)),
    resourcesRoot: resources,
    dataDirectory: store.slot(release.id),
    currentAppVersion: version,
    updateBaseUrl: '',
    fetch: bundledAssetsOnly,
    validateExecutor: path =>
      assertExecutorWorkbenchCompatibility({ ...process.env, WEWORK_EXECUTOR_PATH: path }),
  })
  const components = await step('components', () => manager.prepareStartup())
  await step('runtimes', () =>
    materializeBundledRuntimes(components.coreDsh, release.runtimeRoot, ['core', 'workbench'], {
      fetch: bundledAssetsOnly,
      // This stable program store is outside prunable release slots. Each slot
      // keeps its own mutable catalog and profile, including during rollback.
      reuseRoot: join(dirname(request.storeRoot), 'managed-runtimes', 'dsh'),
      immutableRoot: join(dirname(request.storeRoot), 'managed-runtimes', 'dsh', '.prepared'),
    })
  )
  const preparationHome = join(store.slot(release.id), 'preparation')
  // The prepared profile is isolated; DSH's live data stays in the stable DSH_HOME.
  await mkdir(join(preparationHome, 'dsh-core', 'profiles'), { recursive: true, mode: 0o700 })
  const { symlink } = await import('node:fs/promises')
  await rm(join(preparationHome, 'dsh-core', 'profiles', 'wework-core'), { force: true })
  await symlink(
    release.profileRoot,
    join(preparationHome, 'dsh-core', 'profiles', 'wework-core'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  await step('profile-prepare', () =>
    prepareCoreDshRuntime({
      runtimeRoot: release.runtimeRoot,
      dataDirectory: preparationHome,
      environment: {
        ...process.env,
        WEWORK_CORE_PLUGIN_ROOT: components.weworkCorePlugins,
        WEWORK_CORE_PLUGINS_SHA256: components.contentSha256.weworkCorePlugins,
      },
    })
  )
  if ((await profileRevision(request.sourceProfile)) !== sourceRevision)
    throw new Error('Plugin configuration changed during update preparation')
  await atomicReleaseWrite(
    join(store.slot(release.id), 'prepared.json'),
    JSON.stringify({ sourceRevision, components })
  )
  await store.save(release)
  await step('source-layout-recovery', () =>
    recoverReleaseLayout(store, request.sourceProfile, release.dataSchema)
  )
  if (process.platform === 'darwin') {
    const metadata = JSON.parse(await readFile(join(resources, 'app.asar', 'package.json'), 'utf8'))
    await step('macos-installation', () =>
      prepareMacosReleaseInstallation(store, release, metadata.weworkAppId ?? metadata.name)
    )
  }
}
