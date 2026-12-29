import type { RuntimeTaskAddress } from '@/types/api'
import { ApiError, type HttpClient } from './http'

type Receipt = { current: { cloud_project_id: string } | null }

function selection(receipt: Receipt) {
  if (receipt?.current === null) return null
  const projectId = receipt?.current?.cloud_project_id
  if (typeof projectId !== 'string' || !projectId) throw new Error('Missing cloud unlink receipt')
  return projectId
}

export class UncertainCloudUnlink extends DOMException {
  readonly verify: () => Promise<string | null>
  constructor(verify: () => Promise<string | null>, timedOut: boolean) {
    super('Missing cloud unlink receipt', timedOut ? 'TimeoutError' : 'NetworkError')
    this.verify = verify
  }
}

export function isUncertainUnlink(error: unknown): boolean {
  return (
    error instanceof UncertainCloudUnlink ||
    (error instanceof Error && error.name === 'TimeoutError')
  )
}

export async function unlinkCloudTask(
  client: HttpClient,
  task: RuntimeTaskAddress,
  issue?: { projectId: string; itemId: string }
) {
  const scope = client.getCacheScope?.()
  const signal = AbortSignal.timeout(45_000)
  const { deviceId, taskId } = task
  const endpoint = issue
    ? '/v1/loop-items/' + encodeURIComponent(issue.itemId) + '/tasks'
    : '/v1/runtime-tasks/cloud-context'
  const body = issue
    ? { ...task, expectedProjectId: issue.projectId }
    : { ...task, returnSelection: true }
  try {
    return selection(await client.delete<Receipt>(endpoint, body, { signal }))
  } catch (error) {
    if (scope !== client.getCacheScope?.()) throw error
    if (
      error instanceof ApiError &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408
    )
      throw error
    // A lost receipt never authorizes another DELETE. Verify against the original writer scope.
    const query = new URLSearchParams({ device_id: deviceId, task_id: taskId })
    const verify = async () => {
      if (scope !== client.getCacheScope?.()) throw new Error('Account changed')
      const receipt = await client.get<Receipt>('/v1/runtime-tasks/cloud-selection?' + query, {
        cache: 'no-store',
        signal: AbortSignal.timeout(5_000),
      })
      if (scope !== client.getCacheScope?.()) throw new Error('Account changed')
      return selection(receipt)
    }
    const uncertain = new UncertainCloudUnlink(verify, signal.aborted)
    if (!signal.aborted) throw uncertain
    const current = await verify().catch(() => {
      throw uncertain
    })
    if (current === null) return null
    throw uncertain
  }
}
