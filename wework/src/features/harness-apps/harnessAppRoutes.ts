import type { HarnessAppRouteTokens } from '@/api/local/harnessApps'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'

// Only an uncommitted launch or a verified uninstall hands its routes to the
// renderer. Once start succeeds, stopping and releasing belong to the host.
export async function releaseHarnessAppRoutes(
  model: WorkbenchServices['localHarnessModelApi'],
  decision: WorkbenchServices['localDecisionRouterApi'],
  retained: HarnessAppRouteTokens
): Promise<void> {
  const proxies = new Set([retained.proxyToken, ...(retained.additionalProxyTokens ?? [])])
  const releases: Promise<unknown>[] = []
  for (const token of proxies) {
    if (token && model) releases.push(model.unregisterProxy(token))
  }
  if (retained.contextToken && model) releases.push(model.unregisterContext(retained.contextToken))
  if (retained.decisionToken && decision) releases.push(decision.unregister(retained.decisionToken))
  const results = await Promise.allSettled(releases)
  if (
    results.some(result => result.status === 'rejected') ||
    (!model &&
      (retained.contextToken || retained.proxyToken || retained.additionalProxyTokens?.length)) ||
    (!decision && retained.decisionToken)
  )
    throw new Error('Could not release all Smart app routes')
}
