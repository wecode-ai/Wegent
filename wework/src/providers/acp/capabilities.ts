import type { RuntimeProviderCapabilities } from '../contracts'

export const acpCapabilities: RuntimeProviderCapabilities = {
  supportsGoal: false,
  supportsSupervisor: true,
  supportsQueuedGuidance: false,
  supportsParallelLaunch: false,
  supportsTaskFork: false,
  supportsReplyPrediction: false,
  supportsAgentPlugins: false,
  supportsLazyTurnNavigation: false,
  requiresExecutorWarmup: false,
  requiresModelCatalogReady: false,
  usesProxyResolution: false,
  isInstanceBound: true,
  showsAccountSources: false,
  supportsCloudModels: false,
  supportsBackgroundReview: false,
  supportsNativeCliFallback: false,
  supportsCreationProfiles: false,
}
