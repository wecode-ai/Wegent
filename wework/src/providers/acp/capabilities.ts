import type { RuntimeProviderCapabilities } from '../contracts'

export const acpCapabilities: RuntimeProviderCapabilities = {
  supportsGoal: false,
  supportsSupervisor: true,
  supportsQueuedGuidance: false,
  supportsParallelLaunch: true,
  supportsTaskFork: false,
  supportsReplyPrediction: false,
  supportsAgentPlugins: false,
  supportsLazyTurnNavigation: true,
  requiresExecutorWarmup: false,
  requiresModelCatalogReady: false,
  usesProxyResolution: false,
  isInstanceBound: true,
  supportsCloudModels: false,
  supportsBackgroundReview: false,
  supportsNativeCliFallback: false,
  supportsCreationProfiles: false,
}
