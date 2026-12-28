import {
  resolveRuntimeProviderExtension,
  type LocalPluginInstallSource,
  type RuntimeLocalPluginApi as LocalCodexPluginApi,
} from '@/providers'
import { ApiError } from '@/api/http'
import { raceWithTimeout } from '@/lib/promise-timeout'
import {
  getKnownLocalExecutorDeviceId,
  getInitializedBundledPluginMarketplace,
} from '@/desktop/localExecutor'
import { isPersonalMarketplaceId } from '@/features/plugins/builtinPlugins'
import { readStoredCloudConnection } from '@/features/cloud-connection/cloudConnectionStorage'
import { beginOperation } from '@/telemetry/operationBus'
import type { InstalledPlugin, PluginMarketplaceItem } from '@/types/api'
import {
  hasLocalCodexMaterialization,
  linkedCloudPluginId,
} from '@/components/plugins/installedPluginMerge'
import { toInstalledPluginItem } from '@/components/plugins/installedPluginPresentation'
import { installedPluginMarketplaceId } from '@/components/plugins/pluginDistribution'
import {
  createdPluginSlugFromKey,
  isPackableCreatedPlugin,
  personalPluginListingType,
} from '../pluginOwnerLocalPackage'
import {
  createDefaultPluginApi,
  readOwnedPersonalPluginRelease,
} from '@/components/plugins/workspace/marketplaceWorkspaceHelpers'
import type { PluginWorkspaceServices } from './pluginWorkspaceTypes'

interface PersonalPluginCloudScope {
  apiBaseUrl?: string
  userId?: number | null
  getToken(): string | null | undefined
  onInstalled(): void
}

type LocalPluginSource = InstalledPlugin | LocalPluginInstallSource
type AccountApi = ReturnType<typeof createDefaultPluginApi>
type PersonalPluginSyncListing = Pick<PluginMarketplaceItem, 'id' | 'name'>

class PersonalPluginInstallError extends Error {}

interface BackgroundInstall {
  cancelled: boolean
  isCurrent(): boolean
  publication: Promise<number | undefined>
  settled?: Promise<void>
  completed?: boolean
  listingId?: number
}

const pending = new Map<string, BackgroundInstall>()
const workKey = (device: string, pluginKey: string) =>
  JSON.stringify([device, createdPluginSlugFromKey(pluginKey)])

export function isLocalPersonalPlugin(plugin: InstalledPlugin): boolean {
  return (
    isPersonalMarketplaceId(installedPluginMarketplaceId(plugin) ?? '') &&
    isPackableCreatedPlugin(toInstalledPluginItem(plugin))
  )
}

/** A retained source survives uninstall. Only an installed author copy can be repaired. */
export function personalPluginRepairSource(
  listing: PluginMarketplaceItem | null,
  created: InstalledPlugin | undefined,
  installed: InstalledPlugin | undefined
): LocalPluginSource | undefined {
  if (listing?.accessRole !== 'owner' || listing.visibility !== 'personal') return
  if (created && isLocalPersonalPlugin(created)) {
    const linked = linkedCloudPluginId(created)
    if (
      created.spec.installState !== 'installed' ||
      (linked !== null && linked !== Number(listing.id))
    )
      return
    if (linked === null || listing.accountInstalled === false) return created
    return
  }
  // Legacy unscoped links leave a materialized account row whose device state
  // can still be not_installed. findImportedInstall verifies the author source.
  if (installed?.spec.pluginId === Number(listing.id) && hasLocalCodexMaterialization(installed))
    return listing.localPersonalSource ?? undefined
}

export function ownedPersonalPluginSourceKey(item: PluginMarketplaceItem | null | undefined) {
  if (item?.visibility !== 'personal' || item.accessRole !== 'owner') return
  return item.localPersonalSource?.pluginName ?? item.name
}

/** Stop later writes and settle publication and installation before removal preflight. */
export async function cancelPersonalPluginCloudInstall(pluginKey: string | undefined) {
  const device = getKnownLocalExecutorDeviceId()
  if (!pluginKey || !device) return
  const job = pending.get(workKey(device, pluginKey))
  if (!job) return
  job.cancelled = true
  await job.settled?.catch(() => undefined)
}

/** An import can publish the first private release while the share dialog is open. */
export async function waitForPersonalPluginPublication(pluginKey: string) {
  const device = getKnownLocalExecutorDeviceId()
  if (!device) return
  const job = pending.get(workKey(device, pluginKey))
  if (!job || job.cancelled || !job.isCurrent()) return
  // Only detach this dialog. The import owns the upload and may still finish.
  return raceWithTimeout(
    job.publication,
    30_000,
    () =>
      new ApiError(
        'Personal plugin publication is still pending',
        408,
        'PLUGIN_PUBLICATION_TIMEOUT'
      )
  )
}

function sourceKey(source: LocalPluginSource): string | undefined {
  if ('spec' in source)
    return isLocalPersonalPlugin(source) ? source.spec.source.pluginKey : undefined
  if (getInitializedBundledPluginMarketplace()?.defaultPluginNames?.includes(source.pluginName))
    return undefined
  return source.pluginName
}

async function readPackageVersion(file: File): Promise<string> {
  const { default: JSZip } = await import('jszip')
  const archive = await JSZip.loadAsync(file)
  const manifestFile =
    archive.file('.codex-plugin/plugin.json') ?? archive.file('.claude-plugin/plugin.json')
  const manifest: unknown = manifestFile && JSON.parse(await manifestFile.async('string'))
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !('version' in manifest) ||
    typeof manifest.version !== 'string' ||
    !manifest.version.trim()
  ) {
    throw new PersonalPluginInstallError('Personal plugin package version is unavailable')
  }
  return manifest.version.trim()
}

async function publishFirstRelease(
  api: AccountApi,
  local: LocalCodexPluginApi,
  plugin: InstalledPlugin,
  slug: string,
  requireCurrent: () => void
) {
  requireCurrent()
  const detailed = await local.readInstalledPluginDetail(plugin)
  requireCurrent()
  const file = await local.packageCreatedPlugin(plugin, requireCurrent)
  const version = await readPackageVersion(file)
  const completed = await api.publishSubmission(
    file,
    {
      slug,
      displayName: plugin.spec.displayName || plugin.spec.source.pluginKey,
      version,
      listingType: personalPluginListingType(detailed),
      reuseExistingListingType: true,
      purpose: 'restricted_share',
      visibility: 'personal',
      targets: [],
      allowCopy: false,
      privateFirstInstall: true,
      restoreDeleted: true,
    },
    requireCurrent
  )
  if (
    completed.submission.status !== 'approved' ||
    completed.plugin?.latestReleaseId !== completed.submission.releaseId
  ) {
    throw new PersonalPluginInstallError('First private plugin release was not approved')
  }
  return completed.plugin
}

async function findImportedInstall(
  local: LocalCodexPluginApi,
  source: LocalPluginInstallSource,
  selectedListing?: PersonalPluginSyncListing
) {
  const { items, sourceReads } = await local.listInstalledPlugins({
    refresh: true,
    requireComplete: true,
  })
  // An unscoped legacy link is absent from the current-account projection. The
  // executor's author-source receipt still identifies what the store installed.
  const hasAuthorReceipt =
    selectedListing &&
    sourceReads?.store?.items?.some(
      store =>
        store.spec.sourcePayload?.materialization === 'author_source' &&
        linkedCloudPluginId(store) === Number(selectedListing.id) &&
        store.spec.source.pluginKey === source.pluginName
    )
  const candidates = hasAuthorReceipt ? (sourceReads?.personal?.items ?? []) : items
  return candidates.find(plugin => {
    const path = plugin.spec.sourcePayload?.marketplacePath
    return (
      plugin.spec.source.pluginKey === source.pluginName &&
      plugin.spec.installState === 'installed' &&
      isLocalPersonalPlugin(plugin) &&
      typeof path === 'string' &&
      resolveRuntimeProviderExtension('plugins').normalizeMarketplaceSource(path) ===
        resolveRuntimeProviderExtension('plugins').normalizeMarketplaceSource(
          source.marketplacePath
        )
    )
  })
}

type PersonalReleasePlan =
  | { restoreDeleted: true; pluginId: number }
  | {
      restoreDeleted: false
      pluginId: number
      releaseId: number
      firstRelease: boolean
      installed: boolean
    }

async function personalReleasePlan(
  api: AccountApi,
  local: LocalCodexPluginApi,
  plugin: InstalledPlugin,
  slug: string,
  requireCurrent: () => void,
  selectedListing?: PersonalPluginSyncListing
): Promise<PersonalReleasePlan> {
  let listing = await readOwnedPersonalPluginRelease(api, slug)
  requireCurrent()
  if (selectedListing && (!listing || Number(listing.id) !== Number(selectedListing.id)))
    throw new PersonalPluginInstallError(
      'Selected personal plugin cloud identity was not confirmed'
    )
  const linkedId = linkedCloudPluginId(plugin)
  if (linkedId !== null && listing && linkedId !== Number(listing.id))
    throw new PersonalPluginInstallError('Personal plugin is linked to a different cloud source')
  if (!listing && linkedId !== null) return { restoreDeleted: true, pluginId: linkedId }
  let firstRelease = false
  if (!listing?.latestReleaseId) {
    try {
      listing = await publishFirstRelease(api, local, plugin, slug, requireCurrent)
      firstRelease = true
    } catch (error) {
      requireCurrent()
      if (error instanceof ApiError && error.errorCode === 'PRIVATE_PLUGIN_REINSTALL_REQUIRED') {
        const detail = error.detail as { pluginId?: unknown } | undefined
        const pluginId = Number(detail?.pluginId)
        if (
          Number.isSafeInteger(pluginId) &&
          pluginId > 0 &&
          (!selectedListing || pluginId === Number(selectedListing.id))
        )
          return { restoreDeleted: true, pluginId }
      }
      if (!(error instanceof ApiError) || error.errorCode !== 'PRIVATE_FIRST_INSTALL_CONFLICT')
        throw error
      listing = await readOwnedPersonalPluginRelease(api, slug)
      if (!listing?.latestReleaseId) throw error
    }
  }
  const pluginId = Number(listing.id)
  const releaseId = listing.latestReleaseId
  if (!Number.isSafeInteger(pluginId) || pluginId <= 0 || !releaseId)
    throw new PersonalPluginInstallError('Personal plugin cloud release identity is unavailable')
  if (selectedListing && pluginId !== Number(selectedListing.id))
    throw new PersonalPluginInstallError('Selected personal plugin cloud identity changed')
  return {
    restoreDeleted: false,
    pluginId,
    releaseId,
    firstRelease,
    installed: listing.installedPluginId != null,
  }
}

async function syncPersonalInstall(
  api: AccountApi,
  local: LocalCodexPluginApi,
  source: LocalPluginSource,
  pluginKey: string,
  job: BackgroundInstall,
  publicationSettled: (pluginId?: number) => void,
  selectedListing?: PersonalPluginSyncListing
) {
  const requireCurrent = () => {
    if (job.cancelled || !job.isCurrent()) {
      throw new DOMException('Personal plugin install scope changed', 'AbortError')
    }
  }
  requireCurrent()
  const sourceSlug = createdPluginSlugFromKey(pluginKey)
  const plugin =
    'spec' in source ? source : await findImportedInstall(local, source, selectedListing)
  if (!plugin) {
    requireCurrent()
    throw new PersonalPluginInstallError('Installed personal plugin source is unavailable')
  }
  requireCurrent()
  if (selectedListing) {
    const selectedId = Number(selectedListing.id)
    const linkedId = linkedCloudPluginId(plugin)
    if (
      !Number.isSafeInteger(selectedId) ||
      selectedId <= 0 ||
      (linkedId !== null
        ? linkedId !== selectedId
        : sourceSlug !== createdPluginSlugFromKey(selectedListing.name))
    )
      throw new PersonalPluginInstallError(
        'Local personal plugin does not match the selected cloud source'
      )
  }
  const plan = await personalReleasePlan(
    api,
    local,
    plugin,
    selectedListing ? createdPluginSlugFromKey(selectedListing.name) : sourceSlug,
    requireCurrent,
    selectedListing
  )
  requireCurrent()
  if (plan.restoreDeleted) {
    const response = await api.installMarketplacePluginForAccount(plan.pluginId, undefined, true)
    const restored = response.plugin
    requireCurrent()
    if (restored.spec.pluginId !== plan.pluginId || !restored.spec.releaseId)
      throw new PersonalPluginInstallError('Restored private plugin identity was not confirmed')
    publicationSettled(plan.pluginId)
    await local.linkPersonalPluginRelease(plugin, plan.pluginId, restored.spec.releaseId, {
      isCurrent: () => !job.cancelled && job.isCurrent(),
      accountInstall: 'updateRelease',
    })
    return
  }
  publicationSettled(plan.pluginId)
  await local.linkPersonalPluginRelease(plugin, plan.pluginId, plan.releaseId, {
    isCurrent: () => !job.cancelled && job.isCurrent(),
    accountInstall: plan.firstRelease ? 'updateRelease' : 'keepRelease',
  })
  requireCurrent()
  if (!plan.installed) {
    // The existing account install endpoint delivers to devices in the background.
    await api.installMarketplacePluginForAccount(
      plan.pluginId,
      plan.firstRelease ? plan.releaseId : undefined
    )
  }
}

/** Keep account and executor ownership independent of the plugin page's lifetime. */
export function capturePersonalPluginInstallScope() {
  const session = readStoredCloudConnection()
  const device = getKnownLocalExecutorDeviceId()
  return () => {
    const current = readStoredCloudConnection()
    return (
      current?.apiBaseUrl === session?.apiBaseUrl &&
      current?.user.id === session?.user.id &&
      current?.connectedAt === session?.connectedAt &&
      (!device || getKnownLocalExecutorDeviceId() === device)
    )
  }
}

/** Capture the initiating desktop account; callers can await completion when needed. */
export function capturePersonalPluginCloudInstall(
  local: LocalCodexPluginApi,
  { apiBaseUrl, userId, getToken, onInstalled }: PersonalPluginCloudScope
) {
  const session = readStoredCloudConnection()
  if (!session || session.apiBaseUrl !== apiBaseUrl || session.user.id !== userId) return undefined
  const scopeIsCurrent = capturePersonalPluginInstallScope()

  const run = async (source: LocalPluginSource, selectedListing?: PersonalPluginSyncListing) => {
    const pluginKey = sourceKey(source)
    const device = getKnownLocalExecutorDeviceId()
    if (!pluginKey || !device) return false
    const isCurrent = () => scopeIsCurrent() && getKnownLocalExecutorDeviceId() === device
    if (!isCurrent()) return false
    const key = workKey(device, pluginKey)
    const previous = pending.get(key)
    if (previous && !previous.cancelled && previous.isCurrent()) {
      await previous.settled
      if (previous.completed !== true || previous.cancelled || !isCurrent()) return false
      if (!selectedListing || previous.listingId === Number(selectedListing.id)) return true
    }
    let publicationSettled!: (pluginId?: number) => void
    const job: BackgroundInstall = {
      cancelled: false,
      isCurrent,
      publication: new Promise<number | undefined>(resolve => {
        publicationSettled = resolve
      }),
      listingId: selectedListing ? Number(selectedListing.id) : undefined,
    }
    const attempt = beginOperation('plugin.install_request')
    pending.set(key, job)
    try {
      const token = getToken()
      if (!token || !isCurrent()) {
        attempt.cancel()
        return false
      }
      job.settled = syncPersonalInstall(
        createDefaultPluginApi(apiBaseUrl, token),
        local,
        source,
        pluginKey,
        job,
        publicationSettled,
        selectedListing
      )
      await job.settled
      if (job.cancelled || !isCurrent()) {
        attempt.cancel()
        return false
      }
      attempt.succeed()
      onInstalled()
      job.completed = true
      return true
    } catch (error) {
      if (job.cancelled || !isCurrent()) {
        attempt.cancel()
        return false
      }
      attempt.fail('request')
      throw error
    } finally {
      // Even after a failed import, sharing must check the authoritative cloud state.
      publicationSettled()
      if (pending.get(key) === job) pending.delete(key)
    }
  }

  return (source: LocalPluginSource, selectedListing?: PersonalPluginSyncListing) => {
    return run(source, selectedListing).catch(error => {
      const reason =
        error instanceof ApiError
          ? error.errorCode || error.status
          : error instanceof PersonalPluginInstallError
            ? error.message
            : 'local-or-transport'
      console.warn(`[Wework] Background personal plugin install failed: ${reason}`)
      return false
    })
  }
}

export type PersonalPluginCloudInstall = ReturnType<typeof capturePersonalPluginCloudInstall>

/** Rebind the owned source, then let the existing full refresh verify its device state. */
export async function syncPersonalPluginToCurrentAccount({
  source,
  listing,
  sync,
  catalog,
  operations,
  t,
}: Pick<PluginWorkspaceServices, 'catalog' | 'operations' | 't'> & {
  source: LocalPluginSource
  listing: PluginMarketplaceItem
  sync: NonNullable<PersonalPluginCloudInstall>
}) {
  const isCurrent = catalog.captureScope()
  if (
    !isCurrent() ||
    listing.accessRole !== 'owner' ||
    listing.visibility !== 'personal' ||
    operations.getSnapshot().installingMarketplacePluginIds.has(listing.id)
  )
    return
  operations.beginInstall(listing.id)
  catalog.showNotice({
    id: `personal-account-sync-${listing.id}`,
    kind: 'authorization',
    message: t('workbench.plugins_sync_to_account_pending', '正在同步到当前账号…'),
  })
  let completed: boolean
  try {
    completed = await sync(source, { id: listing.id, name: listing.name })
  } finally {
    operations.finishInstall(listing.id)
  }
  if (!isCurrent()) return
  if (completed) {
    catalog.refresh(true)
  } else {
    catalog.showNotice({
      id: `personal-account-sync-error-${listing.id}`,
      kind: 'error',
      message: t(
        'workbench.plugins_sync_to_account_failed',
        '同步到当前账号失败，请检查连接后重试'
      ),
    })
  }
}
