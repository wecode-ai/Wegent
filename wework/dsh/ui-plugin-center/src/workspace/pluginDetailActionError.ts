export interface PluginDetailActionError {
  pluginId: string | number
  message: string
  source?: 'detail-read' | 'auth-health' | 'configuration'
}
