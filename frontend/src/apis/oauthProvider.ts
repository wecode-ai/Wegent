// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { apiClient } from './client'

export type OAuthClientType = 'public' | 'confidential'

export interface OAuthClient {
  id: number
  owner_user_id: number
  owner_user_name?: string | null
  name: string
  namespace: string
  client_id: string
  client_type: OAuthClientType
  redirect_uris: string[]
  description: string
  is_active: boolean
  created_at: string
  updated_at: string
  client_secret?: string | null
}

export interface OAuthClientCreateRequest {
  long_lived?: boolean
  name: string
  client_type: OAuthClientType
  redirect_uris: string[]
  description?: string
}

export interface OAuthClientUpdateRequest extends Partial<OAuthClientCreateRequest> {
  enabled?: boolean
}
export interface OAuthClientAdminUpdateRequest {
  enabled: boolean
}

export interface OAuthClientListResponse {
  items: OAuthClient[]
  total: number
}

export interface OAuthAuthorizationRequest {
  redirect_url?: string
  long_lived?: boolean
  request_id: string
  client_name: string
  client_id: string
  developer?: string
  purpose?: string
  scope: string
  redirect_uri: string
}

export interface OAuthAuthorizationDecision {
  redirect_url: string
}

export type OAuthCatalog = {
  items: Pick<OAuthClient, 'id' | 'name' | 'client_type' | 'is_active'>[]
  next: number | null
}
export const oauthClientApis = {
  catalog: (before?: number) =>
    apiClient.get<OAuthCatalog>('/oauth-clients/catalog' + page(before)),
  details: (id: number) => apiClient.get<OAuthClient>(`/oauth-clients/${id}`),
  async getOAuthClients(): Promise<OAuthClientListResponse> {
    return apiClient.get('/oauth-clients')
  },

  async createOAuthClient(data: OAuthClientCreateRequest): Promise<OAuthClient> {
    return apiClient.post('/oauth-clients', data)
  },

  async updateOAuthClient(id: number, data: OAuthClientUpdateRequest): Promise<OAuthClient> {
    return apiClient.put(`/oauth-clients/${id}`, data)
  },

  async rotateOAuthClientSecret(id: number): Promise<OAuthClient> {
    return apiClient.post(`/oauth-clients/${id}/rotate-secret`)
  },

  async deleteOAuthClient(id: number): Promise<void> {
    return apiClient.delete(`/oauth-clients/${id}`)
  },
}

export const oauthClientAdminApis = {
  async getOAuthClients(): Promise<OAuthClientListResponse> {
    return apiClient.get('/admin/oauth-clients')
  },

  async updateOAuthClient(id: number, data: OAuthClientAdminUpdateRequest): Promise<OAuthClient> {
    return apiClient.put(`/admin/oauth-clients/${id}`, data)
  },

  async deleteOAuthClient(id: number): Promise<void> {
    return apiClient.delete(`/admin/oauth-clients/${id}`)
  },
}

function requestPath(id: string) {
  const endpoint = id.startsWith('model_') ? 'delegated/requests' : 'authorization-requests'
  return `/external/oauth/${endpoint}/${encodeURIComponent(id)}`
}

export const oauthAuthorizationApis = {
  async getRequest(requestId: string): Promise<OAuthAuthorizationRequest> {
    if (requestId.startsWith('model_')) return apiClient.post(requestPath(requestId) + '/resume')
    return apiClient.get(requestPath(requestId))
  },

  async approve(requestId: string): Promise<OAuthAuthorizationDecision> {
    return apiClient.post(`${requestPath(requestId)}/approve`)
  },

  async deny(requestId: string): Promise<OAuthAuthorizationDecision> {
    return apiClient.post(`${requestPath(requestId)}/deny`)
  },
}

export type OAuthReview = {
  id: number
  owner_id: number
  owner: string
  client_kind_id: number
  name: string
  purpose: string
  long_lived?: boolean
  status: 'pending' | 'approved' | 'rejected' | 'expired'
  version: string
}

export type ModelGrant = { id: number; name: string; developer: string; expires: string | null }

export type ModelGrantPage = { items: ModelGrant[]; next: number | null }

const page = (before?: number) => (before ? '?before=' + before : '')

export type AppUsage = { calls: number; reported: number; tokens: number }
export type GrantCall = { completed_at: string; tokens: number | null }

export const modelDelegationApis = {
  appUsage: (id: number) => apiClient.get<AppUsage>(`/oauth-clients/${id}/usage`),
  history: (id: number) => apiClient.get<GrantCall[]>(`/oauth-model-grants/${id}/usage`),
  reviews: (before?: number) => apiClient.get<OAuthReview[]>('/admin/oauth-reviews' + page(before)),
  review: async (id: number): Promise<OAuthReview | null> =>
    (await apiClient.get<OAuthReview[]>('/oauth-reviews?client_kind_id=' + id))[0] ?? null,
  apply: (client_kind_id: number, purpose: string) =>
    apiClient.post('/oauth-reviews', { client_kind_id, purpose }),
  decide: (version: string, approved: boolean) =>
    apiClient.post(`/admin/oauth-reviews/${encodeURIComponent(version)}`, { approved }),
  grants: (before?: number) => apiClient.get<ModelGrantPage>('/oauth-model-grants' + page(before)),
  revoke: (id: number) => apiClient.delete(`/oauth-model-grants/${id}`),
}
