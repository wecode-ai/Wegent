import type { RuntimeProviderCapabilities } from '../contracts'

export const claudeCodeCapabilities: RuntimeProviderCapabilities = {
  supportsGoal: true,
  supportsSupervisor: true,
  supportsQueuedGuidance: false,
  supportsParallelLaunch: false,
  supportsTaskFork: false,
  supportsReplyPrediction: false,
  supportsAgentPlugins: false,
  supportsLazyTurnNavigation: true,
  requiresExecutorWarmup: false,
  requiresModelCatalogReady: false,
  usesProxyResolution: true,
  isInstanceBound: false,
  showsAccountSources: true,
  supportsCloudModels: true,
  supportsBackgroundReview: false,
  supportsNativeCliFallback: true,
  supportsCreationProfiles: true,
}
