// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ModelCategoryType } from '@/apis/models'

export interface ModelPreference {
  modelName: string
  modelType?: string
  forceOverride: boolean
  updatedAt: number
  modelCategoryType?: ModelCategoryType
}

// The same model category can have separate conversation, summary and wiki choices.
export type ModelPreferenceScope = 'summary' | 'wiki'

// Preserve existing keys. The default LLM has no suffix and category precedes purpose.
function getGlobalKey(
  teamId: number,
  modelCategoryType?: ModelCategoryType,
  scope?: ModelPreferenceScope
): string {
  const category = modelCategoryType && modelCategoryType !== 'llm' ? `:${modelCategoryType}` : ''
  return `wegent_model_pref_${teamId}${category}${scope ? `:${scope}` : ''}`
}

function parsePreference(json: string | null): ModelPreference | null {
  if (!json) return null
  try {
    const parsed = JSON.parse(json)
    // Validate required fields
    if (typeof parsed.modelName !== 'string' || typeof parsed.updatedAt !== 'number') {
      return null
    }
    const preference: ModelPreference = {
      modelName: parsed.modelName,
      modelType: parsed.modelType,
      forceOverride: Boolean(parsed.forceOverride),
      updatedAt: parsed.updatedAt,
    }
    if (typeof parsed.modelCategoryType === 'string') {
      preference.modelCategoryType = parsed.modelCategoryType
    }
    return preference
  } catch {
    return null
  }
}

/**
 * Save global model preference (team-level)
 * Used when user selects a model in a new chat session
 */
export function saveGlobalModelPreference(
  teamId: number,
  preference: ModelPreference,
  modelCategoryType?: ModelCategoryType,
  scope?: ModelPreferenceScope
): void {
  if (!teamId || isNaN(teamId)) {
    console.warn('[modelPreferences] Invalid team ID, not saving:', teamId)
    return
  }

  try {
    const key = getGlobalKey(teamId, modelCategoryType ?? preference.modelCategoryType, scope)
    localStorage.setItem(key, JSON.stringify(preference))
  } catch (error) {
    console.warn('[modelPreferences] Failed to save global preference:', error)
  }
}

export function getGlobalModelPreference(
  teamId: number,
  modelCategoryType?: ModelCategoryType,
  scope?: ModelPreferenceScope
): ModelPreference | null {
  if (!teamId || isNaN(teamId)) {
    return null
  }

  try {
    const globalKey = getGlobalKey(teamId, modelCategoryType, scope)
    return parsePreference(localStorage.getItem(globalKey))
  } catch (error) {
    console.warn('[modelPreferences] Failed to get global preference:', error)
    return null
  }
}
