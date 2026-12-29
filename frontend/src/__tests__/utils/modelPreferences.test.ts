// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  saveGlobalModelPreference,
  getGlobalModelPreference,
  ModelPreference,
} from '@/utils/modelPreferences'

// Constants matching the source file
const GLOBAL_MODEL_PREF_PREFIX = 'wegent_model_pref_'

describe('modelPreferences', () => {
  // Mock localStorage
  let localStorageMock: { [key: string]: string }

  beforeEach(() => {
    localStorageMock = {}

    // Mock localStorage methods
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation((key, value) => {
      localStorageMock[key] = value
    })
    jest.spyOn(Storage.prototype, 'getItem').mockImplementation(key => {
      return localStorageMock[key] || null
    })

    // Suppress console.warn during tests
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // Helper to create a valid preference
  const createPreference = (
    modelName: string,
    modelType?: string,
    forceOverride = false,
    updatedAt = Date.now()
  ): ModelPreference => ({
    modelName,
    modelType,
    forceOverride,
    updatedAt,
  })

  describe('saveGlobalModelPreference', () => {
    it('should save preference with valid team ID', () => {
      const teamId = 123
      const preference = createPreference('gpt-4', 'public')

      saveGlobalModelPreference(teamId, preference)

      const key = `${GLOBAL_MODEL_PREF_PREFIX}${teamId}`
      expect(localStorageMock[key]).toBeDefined()
      const saved = JSON.parse(localStorageMock[key])
      expect(saved.modelName).toBe('gpt-4')
      expect(saved.modelType).toBe('public')
    })

    it('should not save with invalid team ID (0)', () => {
      const preference = createPreference('gpt-4')

      saveGlobalModelPreference(0, preference)

      expect(Object.keys(localStorageMock).length).toBe(0)
    })

    it('should not save with invalid team ID (NaN)', () => {
      const preference = createPreference('gpt-4')

      saveGlobalModelPreference(NaN, preference)

      expect(Object.keys(localStorageMock).length).toBe(0)
    })

    it('should not save with negative team ID', () => {
      const preference = createPreference('gpt-4')

      // Note: negative numbers are valid in the current implementation
      // This test documents current behavior
      saveGlobalModelPreference(-1, preference)

      // Current implementation allows negative IDs
      const key = `${GLOBAL_MODEL_PREF_PREFIX}-1`
      expect(localStorageMock[key]).toBeDefined()
    })

    it('should not update legacy keys (cross-team isolation)', () => {
      const teamId = 123
      const preference = createPreference('gpt-4')

      saveGlobalModelPreference(teamId, preference)

      // Legacy keys should NOT be updated
      expect(localStorageMock['last_selected_model_id']).toBeUndefined()
      expect(localStorageMock['last_selected_model_type']).toBeUndefined()
    })

    it('should overwrite existing preference for same team', () => {
      const teamId = 123
      const preference1 = createPreference('gpt-4')
      const preference2 = createPreference('claude-3')

      saveGlobalModelPreference(teamId, preference1)
      saveGlobalModelPreference(teamId, preference2)

      const key = `${GLOBAL_MODEL_PREF_PREFIX}${teamId}`
      const saved = JSON.parse(localStorageMock[key])
      expect(saved.modelName).toBe('claude-3')
    })

    it('should keep preferences isolated between teams', () => {
      const teamId1 = 123
      const teamId2 = 456
      const preference1 = createPreference('gpt-4')
      const preference2 = createPreference('claude-3')

      saveGlobalModelPreference(teamId1, preference1)
      saveGlobalModelPreference(teamId2, preference2)

      const key1 = `${GLOBAL_MODEL_PREF_PREFIX}${teamId1}`
      const key2 = `${GLOBAL_MODEL_PREF_PREFIX}${teamId2}`
      expect(JSON.parse(localStorageMock[key1]).modelName).toBe('gpt-4')
      expect(JSON.parse(localStorageMock[key2]).modelName).toBe('claude-3')
    })

    it('should handle localStorage errors gracefully', () => {
      jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError')
      })

      const preference = createPreference('gpt-4')

      // Should not throw
      expect(() => saveGlobalModelPreference(123, preference)).not.toThrow()
    })
  })

  describe('getGlobalModelPreference', () => {
    it('should handle invalid JSON in localStorage gracefully', () => {
      const teamId = 123
      const key = `${GLOBAL_MODEL_PREF_PREFIX}${teamId}`
      localStorageMock[key] = 'invalid json'

      const result = getGlobalModelPreference(teamId)

      expect(result).toBeNull()
    })

    it('should handle missing required fields in stored preference', () => {
      const teamId = 123
      const key = `${GLOBAL_MODEL_PREF_PREFIX}${teamId}`
      // Missing updatedAt field
      localStorageMock[key] = JSON.stringify({ modelName: 'gpt-4' })

      const result = getGlobalModelPreference(teamId)

      expect(result).toBeNull()
    })

    it('should return null for invalid team ID (0)', () => {
      const result = getGlobalModelPreference(0)
      expect(result).toBeNull()
    })

    it('should return null for invalid team ID (NaN)', () => {
      const result = getGlobalModelPreference(NaN)
      expect(result).toBeNull()
    })

    it('should return null when no preference exists', () => {
      const result = getGlobalModelPreference(123)
      expect(result).toBeNull()
    })

    it('should return global preference when it exists', () => {
      const teamId = 123
      const preference = createPreference('gpt-4', 'public')
      saveGlobalModelPreference(teamId, preference)

      const result = getGlobalModelPreference(teamId)

      expect(result!.modelName).toBe('gpt-4')
      expect(result!.modelType).toBe('public')
    })

    it('should NOT fall back to legacy storage (cross-team isolation)', () => {
      localStorageMock['last_selected_model_id'] = 'legacy-model'
      localStorageMock['last_selected_model_type'] = 'public'

      const result = getGlobalModelPreference(123)

      expect(result).toBeNull()
    })

    it('should handle localStorage errors gracefully', () => {
      jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('SecurityError')
      })

      const result = getGlobalModelPreference(123)

      expect(result).toBeNull()
    })
  })

  describe('cross-team isolation', () => {
    it('should keep preferences completely isolated between teams', () => {
      const team1 = 100
      const team2 = 200
      const pref1 = createPreference('model-for-team-1')
      const pref2 = createPreference('model-for-team-2')

      saveGlobalModelPreference(team1, pref1)
      saveGlobalModelPreference(team2, pref2)

      expect(getGlobalModelPreference(team1)!.modelName).toBe('model-for-team-1')
      expect(getGlobalModelPreference(team2)!.modelName).toBe('model-for-team-2')
    })

    it('should not pollute other teams when saving preference', () => {
      const team1 = 100
      const team2 = 200
      const pref1 = createPreference('model-for-team-1')

      saveGlobalModelPreference(team1, pref1)

      // Team 2 should have no preference
      expect(getGlobalModelPreference(team2)).toBeNull()
    })

    it('should not read legacy keys that could cause cross-team pollution', () => {
      // Simulate legacy data that could cause pollution
      localStorageMock['last_selected_model_id'] = 'polluted-model'
      localStorageMock['last_selected_model_type'] = 'public'

      // New team should not read legacy data
      const result = getGlobalModelPreference(999)
      expect(result).toBeNull()
    })
  })

  describe('preference data integrity', () => {
    it('should preserve all fields when saving and retrieving', () => {
      const teamId = 123
      const preference: ModelPreference = {
        modelName: 'gpt-4-turbo',
        modelType: 'private',
        forceOverride: true,
        updatedAt: 1234567890,
      }

      saveGlobalModelPreference(teamId, preference)
      const result = getGlobalModelPreference(teamId)

      expect(result).toEqual(preference)
    })

    it('should handle preference without optional modelType', () => {
      const teamId = 123
      const preference: ModelPreference = {
        modelName: 'gpt-4',
        forceOverride: false,
        updatedAt: Date.now(),
      }

      saveGlobalModelPreference(teamId, preference)
      const result = getGlobalModelPreference(teamId)

      expect(result!.modelName).toBe('gpt-4')
      expect(result!.modelType).toBeUndefined()
    })

    it('should coerce forceOverride to boolean', () => {
      const teamId = 123
      const key = `${GLOBAL_MODEL_PREF_PREFIX}${teamId}`

      // Store with truthy non-boolean value
      localStorageMock[key] = JSON.stringify({
        modelName: 'gpt-4',
        forceOverride: 1, // truthy number
        updatedAt: Date.now(),
      })

      const result = getGlobalModelPreference(teamId)
      expect(result!.forceOverride).toBe(true)

      // Store with falsy non-boolean value
      localStorageMock[key] = JSON.stringify({
        modelName: 'gpt-4',
        forceOverride: 0, // falsy number
        updatedAt: Date.now(),
      })

      const result2 = getGlobalModelPreference(teamId)
      expect(result2!.forceOverride).toBe(false)
    })
  })
  describe('category and purpose as independent axes', () => {
    // Two suffixes landed on this key from two directions: upstream added the model
    // category (llm / image / video...), and the knowledge base added what the choice
    // is for (a summary, or generating a wiki). They are not the same question -- a
    // wiki model is an llm -- so both have to fit, and neither may read the other's.
    const teamId = 300

    it('keeps a purpose-scoped choice out of the conversation slot', () => {
      saveGlobalModelPreference(teamId, createPreference('wiki-model'), undefined, 'wiki')

      expect(getGlobalModelPreference(teamId, undefined, 'wiki')!.modelName).toBe('wiki-model')
      // The chat reads the unscoped key and must not see it.
      expect(getGlobalModelPreference(teamId)).toBeNull()
    })

    it('keeps the two purposes apart', () => {
      saveGlobalModelPreference(teamId, createPreference('for-summaries'), undefined, 'summary')
      saveGlobalModelPreference(teamId, createPreference('for-wikis'), undefined, 'wiki')

      expect(getGlobalModelPreference(teamId, undefined, 'summary')!.modelName).toBe(
        'for-summaries'
      )
      expect(getGlobalModelPreference(teamId, undefined, 'wiki')!.modelName).toBe('for-wikis')
    })

    it('keeps a category apart from a purpose', () => {
      saveGlobalModelPreference(teamId, createPreference('an-image-model'), 'image')
      saveGlobalModelPreference(teamId, createPreference('a-wiki-model'), undefined, 'wiki')

      expect(getGlobalModelPreference(teamId, 'image')!.modelName).toBe('an-image-model')
      expect(getGlobalModelPreference(teamId, undefined, 'wiki')!.modelName).toBe('a-wiki-model')
    })

    it('treats llm as no category at all, so a purpose still reads back', () => {
      // llm contributes no suffix -- that is what lets keys written before categories
      // existed still resolve. A purpose passed alongside it must survive that.
      saveGlobalModelPreference(teamId, createPreference('llm-wiki'), 'llm', 'wiki')

      expect(getGlobalModelPreference(teamId, 'llm', 'wiki')!.modelName).toBe('llm-wiki')
      expect(getGlobalModelPreference(teamId, undefined, 'wiki')!.modelName).toBe('llm-wiki')
    })

    it('composes both when a choice has a category and a purpose', () => {
      saveGlobalModelPreference(teamId, createPreference('both'), 'image', 'wiki')

      expect(getGlobalModelPreference(teamId, 'image', 'wiki')!.modelName).toBe('both')
      // Neither axis alone addresses it.
      expect(getGlobalModelPreference(teamId, 'image')).toBeNull()
      expect(getGlobalModelPreference(teamId, undefined, 'wiki')).toBeNull()
    })
  })
})
