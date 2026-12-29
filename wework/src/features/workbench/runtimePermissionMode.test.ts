// @vitest-environment node

import { describe, expect, test } from 'vitest'
import {
  DEFAULT_RUNTIME_PERMISSION_MODE,
  runtimeCommandApprovalAiHelp,
  runtimeCommandApprovalMode,
  runtimePermissionMode,
  runtimePermissionProfile,
  supportedRuntimeCommandApprovals,
} from './runtimePermissionMode'
import {
  antigravityCatalogModels,
  projectAntigravityCatalogModel,
} from './antigravityCatalogModels'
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

    const antigravityModel: UnifiedModel = {
      name: 'acp:["antigravity","gemini-4"]',
      type: 'runtime',
      runtime: { family: 'acp', provider: 'antigravity' },
    }
    expect(
      normalizeModelOptions(antigravityModel, {
        permissionMode: 'workspace-write',
        commandApproval: 'automatic',
      })
    ).toEqual({
      commandApproval: 'automatic',
    })
    expect(
      normalizeModelOptions(antigravityModel, {
        permissionMode: 'full-access',
        commandApproval: 'automatic',
      })
    ).toEqual({
      permissionMode: 'full-access',
      commandApproval: 'automatic',
    })
  })

  test('resolves ACP command approvals from model capabilities with Antigravity fallback', () => {
    expect(
      supportedRuntimeCommandApprovals({
        name: 'acp:["antigravity","model"]',
        type: 'runtime',
        runtime: { family: 'acp', provider: 'antigravity' },
        config: { supportedCommandApprovals: ['manual', 'automatic'] },
      })
    ).toEqual(['manual', 'automatic'])

    expect(
      supportedRuntimeCommandApprovals({
        name: 'acp:["antigravity","catalog"]',
        type: 'public',
        runtime: { family: 'acp', provider: 'antigravity' },
      })
    ).toEqual(['manual', 'ai', 'automatic'])

    expect(
      supportedRuntimeCommandApprovals({
        name: 'acp:["antigravity_app","native"]',
        type: 'runtime',
        runtime: { family: 'acp', provider: 'antigravity_app' },
      })
    ).toEqual(['manual', 'ai', 'automatic'])

    expect(
      supportedRuntimeCommandApprovals({
        name: 'acp:["custom","model"]',
        type: 'runtime',
        runtime: { family: 'acp', provider: 'custom' },
        config: { supportedCommandApprovals: ['manual', 'ai', 'automatic'] },
      })
    ).toEqual(['manual', 'ai', 'automatic'])

    expect(
      supportedRuntimeCommandApprovals({
        name: 'acp:["acp-opencode","model"]',
        type: 'runtime',
        runtime: { family: 'acp', provider: 'acp-opencode' },
      })
    ).toEqual([])

    const projected = antigravityCatalogModels([
      {
        name: 'cloud-openai',
        type: 'public',
        config: { interfaceProtocols: ['openai-chat-completions'] },
      },
      {
        name: 'acp:["antigravity","native"]',
        type: 'runtime',
        runtime: { family: 'acp', provider: 'antigravity' },
        config: { supportedCommandApprovals: ['manual', 'automatic'] },
      },
    ])
    expect(supportedRuntimeCommandApprovals(projected[0])).toEqual(['manual', 'automatic'])
    const projectedFromAppKey = antigravityCatalogModels([
      {
        name: 'cloud-openai-app',
        type: 'public',
        config: { interfaceProtocols: ['openai-chat-completions'] },
      },
      {
        name: 'acp:["antigravity_app","native"]',
        type: 'runtime',
        runtime: { family: 'acp', provider: 'antigravity_app' },
        config: { supportedCommandApprovals: ['manual', 'automatic'] },
      },
    ])
    expect(supportedRuntimeCommandApprovals(projectedFromAppKey[0])).toEqual([
      'manual',
      'automatic',
    ])
    const singleRestored = projectAntigravityCatalogModel(
      {
        name: 'cloud-openai-restored',
        type: 'public',
        config: { interfaceProtocols: ['openai-chat-completions'] },
      },
      ['manual', 'automatic']
    )
    expect(supportedRuntimeCommandApprovals(singleRestored)).toEqual(['manual', 'automatic'])
    expect(runtimeCommandApprovalAiHelp(projected[0], (_key, fallback) => fallback)).toBe(
      '由 AI 预审安全命令，高危操作由你确认'
    )
    expect(
      runtimeCommandApprovalAiHelp({ name: 'gpt-5', type: 'runtime' }, (_key, fallback) => fallback)
    ).toBeUndefined()
  })
})
