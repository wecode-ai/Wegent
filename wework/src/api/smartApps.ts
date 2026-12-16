import { observeOperation } from '@/telemetry/observeOperation'
import type { createHttpClient } from './http'
import type { PluginShareGroupSearchItem, PluginShareUserSearchItem } from './plugins'
import { sha256Hex } from './fileHash'
import { resolveApiUrl } from './resolveApiUrl'

export interface SmartAppMarketplaceTag {
  id: string
  name_zh: string
  name_en: string
  sort: number
  enabled: boolean
}

export interface SmartAppAccessTarget {
  entityType: 'user' | 'namespace'
  entityId: string
  displayName: string
}

export interface SmartAppMarketplaceItem {
  id: number
  name: string
  displayName: string
  summary: string
  descriptionMd: string
  sourceType: 'official' | 'user'
  ownerUserId: number
  ownerDisplayName: string
  accessRole: 'official' | 'owner' | 'public' | 'recipient'
  visibility: 'private' | 'restricted' | 'public'
  tags: string[]
  iconUrl: string
  screenshotUrls: string[]
  featured: boolean
  latestReleaseId: number
  version: string
  releaseNotes: string
  sizeBytes: number
  requirements: Record<string, unknown>
  extensions: Record<string, unknown>
  releaseExtensions: Record<string, unknown>
  scanStatus: 'passed' | 'failed'
  updatedAt: string
  publishedAt: string
}

export interface SmartAppDownloadDescriptor {
  smartAppId: number
  releaseId: number
  version: string
  filename: string
  downloadUrl: string
  sha256: string
  sizeBytes: number
  expiresAt: string
}

export interface SmartAppAccess {
  smartAppId: number
  scope: 'private' | 'restricted' | 'public'
  targets: SmartAppAccessTarget[]
  isListed: boolean
  latestReleaseId: number
  version: string
}

interface SmartAppSubmissionMetadataBase {
  name: string
  displayName: string
  version: string
  summary: string
  descriptionMd: string
  tags: string[]
  /** Omit on a new version to keep the current marketplace icon. */
  iconDataUrl?: string
  /** Omit on a new version to keep the current screenshots. */
  screenshotDataUrls?: string[]
  releaseNotes: string
  extensions?: Record<string, unknown>
  releaseExtensions?: Record<string, unknown>
  targets: SmartAppAccessTarget[]
}

export interface SmartAppNewSubmissionMetadata extends SmartAppSubmissionMetadataBase {
  smartAppId?: never
  scope: 'restricted' | 'public'
  iconDataUrl: string
}

export interface SmartAppExistingSubmissionMetadata extends SmartAppSubmissionMetadataBase {
  smartAppId: number
  scope?: 'private' | 'restricted' | 'public'
}

export type SmartAppSubmissionMetadata =
  | SmartAppNewSubmissionMetadata
  | SmartAppExistingSubmissionMetadata

interface SmartAppSubmissionInitResponse {
  submissionId: number
  smartAppId: number
  uploadUrl: string
  expiresAt: string
}

export interface SmartAppPreparedPackage {
  filename: string
  sha256: string
  sizeBytes: number
}

export interface SmartAppSubmissionCompleteResponse {
  submission: {
    id: number
    smartAppId: number
    version: string
    status: 'uploading' | 'scanning' | 'published' | 'rejected' | 'cancelled'
    error: string
    createdAt: string
  }
  item: SmartAppMarketplaceItem | null
}

export function createSmartAppsApi(client: ReturnType<typeof createHttpClient>, apiBaseUrl = '') {
  const initSubmission = async (
    packageInfo: SmartAppPreparedPackage,
    metadata: SmartAppSubmissionMetadata
  ) => {
    const initialized = await client.post<SmartAppSubmissionInitResponse>(
      '/smart-apps/submissions/init',
      {
        ...metadata,
        ...packageInfo,
      }
    )
    return {
      ...initialized,
      uploadUrl: resolveApiUrl(initialized.uploadUrl, apiBaseUrl),
    }
  }
  const completeSubmission = (id: number) =>
    client.post<SmartAppSubmissionCompleteResponse>(`/smart-apps/submissions/${id}/complete`)
  const cancelSubmission = (id: number) => client.post(`/smart-apps/submissions/${id}/cancel`)

  return {
    requestProjectReleases<T>(path: string, init?: RequestInit) {
      if (path.split('?')[0] !== '/api/v1/smart-apps/project-releases') {
        throw new Error('Unexpected publisher endpoint')
      }
      return client.requestJson<T>(path.slice('/api'.length), init)
    },
    listMarketplace(params: { q?: string; source?: string; tag?: string } = {}) {
      const query = new URLSearchParams()
      if (params.q?.trim()) query.set('q', params.q.trim())
      if (params.source) query.set('source', params.source)
      if (params.tag) query.set('tag', params.tag)
      const queryString = query.toString()
      const suffix = queryString ? `?${queryString}` : ''
      return client.get<{ items: SmartAppMarketplaceItem[] }>(`/smart-apps/marketplace${suffix}`)
    },
    listOwned() {
      return client.get<{ items: SmartAppMarketplaceItem[] }>('/smart-apps/owned')
    },
    listTags() {
      return client.get<{ version: number; items: SmartAppMarketplaceTag[] }>(
        '/resource-library/tags'
      )
    },
    async searchUsers(query: string) {
      const response = await client.get<{ users: PluginShareUserSearchItem[] }>(
        `/users/search?q=${encodeURIComponent(query)}&limit=20`
      )
      return response.users
    },
    async searchGroups(query: string) {
      const response = await client.get<{ items: PluginShareGroupSearchItem[] }>(
        `/groups/search?q=${encodeURIComponent(query)}&limit=20`
      )
      return response.items
    },
    getItem(id: number) {
      return client.get<SmartAppMarketplaceItem>(`/smart-apps/marketplace/${id}`)
    },
    async getDownload(id: number) {
      const descriptor = await client.post<SmartAppDownloadDescriptor>(
        `/smart-apps/marketplace/${id}/download`
      )
      return {
        ...descriptor,
        downloadUrl: resolveApiUrl(descriptor.downloadUrl, apiBaseUrl),
      }
    },
    getAccess(id: number) {
      return client.get<SmartAppAccess>(`/smart-apps/${id}/access`)
    },
    updateAccess(id: number, access: Pick<SmartAppAccess, 'scope' | 'targets'>) {
      return observeOperation('smart_app.share', () =>
        client.put<SmartAppAccess>(`/smart-apps/${id}/access`, access)
      )
    },
    initSubmission,
    completeSubmission,
    cancelSubmission,
    async publish(file: File, metadata: SmartAppSubmissionMetadata) {
      const sha256 = await sha256Hex(file)
      const initialized = await initSubmission(
        { filename: file.name, sha256, sizeBytes: file.size },
        metadata
      )
      try {
        const transport = globalThis.fetch.bind(globalThis)
        const upload = await transport(initialized.uploadUrl, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/zip' },
          body: file,
        })
        if (!upload.ok) throw new Error(`Smart app upload failed with HTTP ${upload.status}`)
        return await completeSubmission(initialized.submissionId)
      } catch (error) {
        await cancelSubmission(initialized.submissionId).catch(() => undefined)
        throw error
      }
    },
  }
}

export type SmartAppsApi = ReturnType<typeof createSmartAppsApi>
