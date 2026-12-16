import type { WorkbenchRuntime, WorkbenchParams } from './client'

type Listener = (event: WorkbenchParams) => void
const issueListeners = new WeakMap<WorkbenchRuntime, Set<Listener>>()

export function subscribeToIssueChanges(
  client: WorkbenchRuntime,
  listener: Listener,
) {
  const handlers = issueListeners.get(client) ?? new Set<Listener>()
  issueListeners.set(client, handlers)
  handlers.add(listener)
  return () => handlers.delete(listener)
}

export function notifyWorkbenchIssue(
  client: WorkbenchRuntime,
  issueId: string,
  revision: string | number,
  type = 'issue.updated',
) {
  for (const listener of issueListeners.get(client) ?? [])
    listener({ type, issueId, revision })
}

export function mutationEvent(
  method: string,
  params: WorkbenchParams,
  result: unknown,
): WorkbenchParams | undefined {
  const record = result as WorkbenchParams | null
  const revision = record?.revision ?? record?.updated_at
  if (method === 'data.put' || method === 'data.delete')
    return {
      type: 'data.changed',
      collection: params.collection,
      key: params.key,
      revision,
    }
  const issueId = String(params.issueId ?? record?.id ?? '')
  if (!issueId) return
  switch (method) {
    case 'issues.create':
      return { type: 'issue.created', issueId, revision }
    case 'issues.update':
    case 'issues.transition':
      return { type: 'issue.updated', issueId, revision }
    case 'comments.create':
      return { type: 'comment.created', issueId, revision }
  }
}
