export type SmartAppStopMode = 'explicit' | 'unused' | 'restart' | 'edit'

export function harnessAppInstallationIdFromPath(path: string): string | null {
  const match = path.match(/^\/app\/harness-([^/]+)$/)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch (error) {
    if (error instanceof URIError) return null
    throw error
  }
}
