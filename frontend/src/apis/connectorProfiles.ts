// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorAuthType, ConnectorConnection } from './admin'
import { apiClient } from './client'

interface ReleaseIdentity {
  digest: string
  piece: string
  version: string
}

export interface ConnectorRelease extends ReleaseIdentity {
  name: string
  description: string
  tool_count: number
  auth_type: 'none' | 'bearer'
}

export interface ConnectorReleaseDetail extends Omit<ConnectorRelease, 'auth_type'> {
  auth_type: ConnectorAuthType
  credential_fields: ConnectorCredentialField[]
  tools: { name: string; display_name: string; description: string }[]
}

export interface ConnectorImport {
  slug: string
  name: string
  auth_type: ConnectorAuthType
  tools: string[]
  allowed_roles: string[]
  revision: string | null
}

export interface ConnectorProfile {
  slug: string
  name: string
  description: string
  auth_type: ConnectorAuthType
  tools: string[]
  enabled: boolean
  needs_reactivation?: boolean
  revision: string
  allowed_roles: string[]
  release?: ReleaseIdentity
}

export interface ConnectorCredentialField {
  key: string
  label: string
  secret: boolean
}

interface PackageVersion {
  package: string
  version: string
}

export interface ConnectorListing extends PackageVersion {
  name: string
  description: string
  installed: boolean
}

interface AuthChoice {
  type: string
  display_name: string
}

export interface InstalledPiece extends PackageVersion {
  name: string
  sha256: string
  problem?: 'unsupported_bundle' | 'no_actions' | 'unsupported_auth'
  auth: AuthChoice[]
  actions: {
    name: string
    display_name: string
    description: string
    require_auth: boolean
    outputs: string[]
  }[]
}

export interface PieceReview extends PackageVersion {
  sha256: string
  tools: string[]
  auth?: AuthChoice
  host?: string
  method?: 'GET' | 'POST'
  outputs: Record<string, string[]>
}

export const connectorProfileApis = {
  searchConnectorMarketplace(
    query: string,
    installed: boolean,
    offset: number,
    signal: AbortSignal
  ): Promise<{ total: number; items: ConnectorListing[] }> {
    return apiClient.post(
      '/admin/connector-marketplace/search',
      { query, installed, offset },
      { signal }
    )
  },

  installConnectorPackage({ package: name, version }: PackageVersion): Promise<InstalledPiece> {
    return apiClient.post('/admin/connector-marketplace/install', { package: name, version })
  },

  publishConnectorPackage(review: PieceReview): Promise<ConnectorRelease> {
    return apiClient.post('/admin/connector-marketplace/publish', review)
  },

  getConnectorReleases(signal: AbortSignal): Promise<ConnectorRelease[] | null> {
    return apiClient.get('/admin/connector-releases', { cache: 'no-store', signal })
  },

  getConnectorRelease(digest: string, signal?: AbortSignal): Promise<ConnectorReleaseDetail> {
    return apiClient.get(`/admin/connector-releases/${encodeURIComponent(digest)}`, {
      cache: 'no-store',
      signal,
    })
  },

  importConnectorRelease(digest: string, payload: ConnectorImport): Promise<ConnectorProfile> {
    return apiClient.post(`/admin/connector-releases/${encodeURIComponent(digest)}/import`, payload)
  },

  getConnectorProfiles(signal?: AbortSignal): Promise<ConnectorProfile[]> {
    return apiClient.get('/admin/connector-profiles', { cache: 'no-store', signal })
  },

  setConnectorProfileEnabled(
    slug: string,
    enabled: boolean,
    revision: string
  ): Promise<ConnectorProfile> {
    return apiClient.put(`/admin/connector-profiles/${encodeURIComponent(slug)}`, {
      enabled,
      revision,
    })
  },

  saveConnectorCredentials(
    slug: string,
    fields: Record<string, string>,
    revision: string
  ): Promise<ConnectorConnection> {
    return apiClient.requestJson(`/connector-apps/${encodeURIComponent(slug)}/credentials`, {
      method: 'PUT',
      body: JSON.stringify({ fields, revision }),
      cache: 'no-store',
      redirect: 'error',
    })
  },
}
