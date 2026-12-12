import type { RuntimeProviderCapabilities } from '../contracts'

export const codexCapabilities: RuntimeProviderCapabilities = {
  supportsGoal: true,
  supportsSupervisor: true,
  supportsQueuedGuidance: true,
  supportsParallelLaunch: true,
  supportsTaskFork: true,
  supportsReplyPrediction: true,
  supportsAgentPlugins: true,
  supportsLazyTurnNavigation: false,
  requiresExecutorWarmup: true,
  requiresModelCatalogReady: true,
  usesProxyResolution: true,
  isInstanceBound: false,
  showsAccountSources: true,
  supportsCloudModels: true,
  supportsBackgroundReview: true,
  supportsNativeCliFallback: false,
  supportsCreationProfiles: true,
}
