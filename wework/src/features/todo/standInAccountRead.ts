import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import { ApiError } from '@/api/http'
import { LOCAL_USER } from '@/api/local/localSession'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { LocalRuntimeSidebarIdentity } from '@/lib/local-runtime-sidebar-identity'

export interface AccountReadState {
  revision: number
  identity?: LocalRuntimeSidebarIdentity
  selectionStarted: boolean
}

export function beginAccountRead(
  revision: number,
  identity: LocalRuntimeSidebarIdentity | undefined
): AccountReadState {
  return { revision, identity: identity && { ...identity }, selectionStarted: false }
}

export async function readStopAccount(
  services: WorkbenchServices,
  userId: number,
  observed: PersonalAssistantAccount | undefined
): Promise<PersonalAssistantAccount | undefined> {
  const cloud = services.personalAssistantAccountApi
  if (userId === LOCAL_USER.id || !cloud || !observed) return undefined
  const account = await cloud.get()
  if (!account) throw new ApiError('Personal assistant account is unavailable', 404)
  return account
}
