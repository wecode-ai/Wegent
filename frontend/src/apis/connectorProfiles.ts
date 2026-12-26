// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorAuthType, ConnectorConnection } from './admin'
import { apiClient } from './client'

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
}

export interface ConnectorCredentialField {
  key: string
  label: string
  secret: boolean
}

export const connectorProfileApis = {
  getConnectorProfiles(): Promise<ConnectorProfile[]> {
    return apiClient.get('/admin/connector-profiles', { cache: 'no-store' })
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
