import type { RuntimeProviderRoutingPolicy } from '../contracts'

export const acpRoutingPolicy: RuntimeProviderRoutingPolicy = {
  validateAgentRouting(routing) {
    return (
      routing.executionPolicy?.mode === 'fixed' &&
      routing.modelPolicy?.mode === 'fixed' &&
      routing.modelPolicy.model?.source === 'native' &&
      routing.modelPolicy.model.runtime === 'acp'
    )
  },

  formatAgentModelLabel(model, selectedModel, fallbackName) {
    return `${selectedModel?.account_label || model.provider} · ${fallbackName}`
  },

  formatAgentModelOptionPrefix(model) {
    return `${model.account_label || model.provider} · `
  },

  filterEnvironmentAccountLabel() {
    return undefined
  },
}
