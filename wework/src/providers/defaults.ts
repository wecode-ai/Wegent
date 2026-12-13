import { modelSelectionKey } from '@wegent/collaboration/controls/model-ui'
import type {
  RuntimeProviderConversationPolicy,
  RuntimeProviderRoutingPolicy,
  RuntimeProviderStandInPolicy,
} from './contracts'

export function createDefaultStandInPolicy(options: {
  loadNativeCatalogInitially: boolean
}): RuntimeProviderStandInPolicy {
  return {
    loadNativeCatalogInitially: options.loadNativeCatalogInitially,
    indexCatalogEntry(entry, context) {
      context.bySelection.set(modelSelectionKey(entry.model), entry)
    },
    resolveModelIdentity(model, _options, context) {
      return context.bySelection.get(modelSelectionKey(model))?.identity ?? null
    },
    resolveDisplayModel(_models, model, context) {
      return context.bySelection.get(modelSelectionKey(model))?.model ?? model
    },
  }
}

export const defaultRoutingPolicy: RuntimeProviderRoutingPolicy = {
  validateAgentRouting() {
    return true
  },
  formatAgentModelLabel(_model, _selectedModel, fallbackName) {
    return fallbackName
  },
  formatAgentModelOptionPrefix() {
    return ''
  },
  filterEnvironmentAccountLabel(model) {
    return model.account_label
  },
}

export function createDefaultConversationPolicy(
  overrides: Partial<RuntimeProviderConversationPolicy> = {}
): RuntimeProviderConversationPolicy {
  return {
    compactMode: 'unsupported',
    messageSequence: {
      supported: true,
      normalOnly: false,
      showDuringApproval: false,
    },
    usesLegacyHistory: false,
    preparesRollbackPayload: false,
    omitRuntimeInTaskAddress: false,
    resumesGoalWithContinuationMessage: false,
    optimisticReplaceOnMessageEdit: true,
    preloadTurnNavigationOnPartialTranscript: false,
    resolveMessageEditPolicy() {
      return { kind: 'none' }
    },
    shouldRefreshTranscriptAfterTurn() {
      return false
    },
    resolveImplicitThreadId() {
      return null
    },
    ...overrides,
  }
}
