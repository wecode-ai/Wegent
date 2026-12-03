// @vitest-environment node

import { describe, expect, test } from 'vitest'
import {
  DEFAULT_RUNTIME_PERMISSION_MODE,
  runtimeCommandApprovalMode,
  runtimePermissionMode,
  runtimePermissionProfile,
} from './runtimePermissionMode'
import { normalizeModelOptions } from '@/lib/model-ui'
import type { UnifiedModel } from '@/types/api'

describe('runtimePermissionMode', () => {
  test('uses full access by default', () => {
    expect(runtimePermissionMode()).toBe(DEFAULT_RUNTIME_PERMISSION_MODE)
    expect(runtimePermissionProfile(runtimePermissionMode())).toBe(':danger-full-access')
  })

  test('defaults to AI command review and preserves an explicit choice', () => {
    expect(runtimeCommandApprovalMode()).toBe('ai')
    expect(runtimeCommandApprovalMode({ commandApproval: 'manual' })).toBe('manual')
    expect(runtimeCommandApprovalMode({ commandApproval: 'automatic' })).toBe('automatic')
  })

  test('maps supported modes to Codex permission profiles', () => {
    expect(runtimePermissionProfile(runtimePermissionMode({ permissionMode: 'read-only' }))).toBe(
      ':read-only'
    )
    expect(runtimePermissionProfile(runtimePermissionMode({ permissionMode: 'full-access' }))).toBe(
      ':danger-full-access'
    )
  })

  test('ignores an unknown persisted value', () => {
    expect(runtimePermissionMode({ permissionMode: 'unknown' })).toBe('full-access')
  })

  test('restores the selected turn mode for an unclassified model', () => {
    const model: UnifiedModel = { name: 'custom-responses', type: 'public' }
    expect(normalizeModelOptions(model, { collaborationMode: 'plan' })).toMatchObject({
      collaborationMode: 'plan',
    })
  })

  test('survives model option normalization and session restoration', () => {
    const model: UnifiedModel = {
      name: 'gpt-test',
      type: 'runtime',
      config: {
        ui: {
          family: 'gpt',
        },
      },
    }

    expect(normalizeModelOptions(model, { permissionMode: 'full-access' })).toMatchObject({
      permissionMode: 'full-access',
    })
  })
})
