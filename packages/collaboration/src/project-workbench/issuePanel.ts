import type { Installation, WorkbenchClient } from './client'
import { negotiateCapabilities } from './protocol'

export function panelTitle(installation: Installation, disabled?: readonly string[]) {
  const { release, enabled, archived, approved } = installation
  const title = release.manifest.issuePanel?.title
  if (!enabled || archived || !release.granted || typeof title !== 'string' || !title.trim())
    return null
  const capabilities = negotiateCapabilities(release.manifest, approved, disabled)
  return capabilities?.includes('ui.issuePanel') && capabilities.includes('issues.read')
    ? title.trim()
    : null
}

// Only the server can supply the panel context. Never infer it from a URL or app message.
export function forIssue(client: WorkbenchClient, issueId: string): WorkbenchClient {
  return {
    ...client,
    async launch(installationId, signal) {
      const session = await client.launch(installationId, signal, issueId)
      const { context } = session
      if (
        context.surface !== 'issuePanel' ||
        context.issueId !== issueId ||
        context.installationId !== installationId ||
        String(context.project.id) !== client.projectId ||
        !context.capabilities.includes('ui.issuePanel') ||
        !context.capabilities.includes('issues.read')
      ) {
        void client.call(session.sessionId, 'session.close', {}).catch(() => {})
        throw new Error('ISSUE_PANEL_UNAVAILABLE')
      }
      return session
    },
  }
}
