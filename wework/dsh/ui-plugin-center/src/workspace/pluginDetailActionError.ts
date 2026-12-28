export interface PluginDetailActionError {
  pluginId: string | number
  message: string
  connectorSlug?: string
  source?: 'detail-read' | 'auth-health' | 'configuration'
}
