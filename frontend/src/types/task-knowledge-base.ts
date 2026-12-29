// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Types for task knowledge base binding feature
 */

import type { ExternalKnowledgeRef } from './context'

export interface BoundKnowledgeBaseDetail {
  id: number
  name: string
  namespace: string
  display_name: string
  description?: string
  document_count: number
  bound_by: string
  bound_at: string
}

export interface BoundKnowledgeBaseListResponse {
  items: BoundKnowledgeBaseDetail[]
  total: number
  max_limit: number
}

export interface UnbindKnowledgeBaseResponse {
  message: string
  kb_name: string
  kb_namespace: string
}

export interface BoundExternalKnowledgeRefListResponse {
  items: ExternalKnowledgeRef[]
  total: number
}

export interface RemoveExternalKnowledgeRefResponse {
  message: string
  items: ExternalKnowledgeRef[]
  total: number
}
