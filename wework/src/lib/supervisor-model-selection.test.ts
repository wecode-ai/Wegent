import { describe, expect, it } from 'vitest'
import type { UnifiedModel } from '@/types/api'
import {
  isClaudeCodeSupervisorSelection,
  isNativeSupervisorSelection,
  isSelectableSupervisorModel,
  supervisorModelNeedsCodex,
  supervisorModelSupportsDeepMode,
} from './supervisor-model-selection'

describe('supervisor-model-selection', () => {
  const codexModel: UnifiedModel = {
    name: 'gpt-5.4',
    type: 'runtime',
    runtime: { family: 'codex', provider: 'codex' },
    config: { weworkModelKind: 'codex-official' },
  }
  const localHttpModel: UnifiedModel = {
    name: 'local-model:custom-api',
    type: 'runtime',
    runtime: { family: 'codex', provider: 'codex' },
    config: { weworkModelKind: 'model-interface', upstreamApiFormat: 'openai-responses' },
  }
  const claudeCodeModel: UnifiedModel = {
    name: 'claude-sonnet-4-6',
    type: 'runtime',
    runtime: { family: 'claude_code', provider: 'claude_code' },
  }
  const acpModel: UnifiedModel = {
    name: 'acp:opencode:default',
    type: 'runtime',
    runtime: { family: 'acp', provider: 'opencode' },
    config: { providerInstanceId: 'acp-inst-1' },
  }
  const cloudModel: UnifiedModel = {
    name: 'cloud-reviewer',
    type: 'public',
    namespace: 'default',
    resourceUserId: 1,
  }

  it('allows Codex, Claude Code, HTTP API, and cloud models while rejecting generic ACP', () => {
    expect(isSelectableSupervisorModel(codexModel)).toBe(true)
    expect(isSelectableSupervisorModel(localHttpModel)).toBe(true)
    expect(isSelectableSupervisorModel(claudeCodeModel)).toBe(true)
    expect(isSelectableSupervisorModel(cloudModel)).toBe(true)
    expect(isSelectableSupervisorModel(acpModel)).toBe(false)
  })

  it('enables deep read-only mode only for Codex and Claude Code models', () => {
    expect(supervisorModelSupportsDeepMode(codexModel)).toBe(true)
    expect(supervisorModelSupportsDeepMode(claudeCodeModel)).toBe(true)
    expect(supervisorModelSupportsDeepMode(localHttpModel)).toBe(false)
    expect(supervisorModelSupportsDeepMode(cloudModel)).toBe(false)
    expect(supervisorModelSupportsDeepMode(acpModel)).toBe(false)
  })

  it('classifies Claude Code selections without treating them as Codex or generic ACP', () => {
    const claudeSelection = {
      modelName: 'claude-sonnet-4-6',
      modelType: 'runtime' as const,
      options: { runnerModelRuntime: 'claude_code' },
    }
    const acpSelection = {
      modelName: 'acp:opencode:default',
      modelType: 'runtime' as const,
      options: { providerInstanceId: 'acp-inst-1' },
    }
    expect(isClaudeCodeSupervisorSelection(claudeSelection)).toBe(true)
    expect(isNativeSupervisorSelection(claudeSelection)).toBe(false)
    expect(supervisorModelNeedsCodex(claudeSelection)).toBe(false)

    expect(isClaudeCodeSupervisorSelection(acpSelection)).toBe(false)
    expect(isNativeSupervisorSelection(acpSelection)).toBe(true)
  })
})
