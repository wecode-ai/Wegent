import {
  DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE,
  DEFAULT_RUNTIME_PERMISSION_MODE,
} from '@wegent/chat-core/runtime-permission'
import {
  newStandInRole,
  type PersonalStandInSettings,
  type StandInProjectRef,
} from '@/api/personalStandIn'

export interface InitialStandInRoleRequest {
  project?: StandInProjectRef
  projectRoleName?: string
}

/** Invoke only for an explicit creation action or an actively observed ready source. */
export function createStandInRoleDraft(
  current: PersonalStandInSettings,
  request: InitialStandInRoleRequest
) {
  const role = newStandInRole(current.executionDeviceId)
  role.enabled = true
  role.taskPermissions = {
    permissionMode: DEFAULT_RUNTIME_PERMISSION_MODE,
    commandApproval: DEFAULT_RUNTIME_COMMAND_APPROVAL_MODE,
  }
  if (request.project) {
    role.name = request.projectRoleName ?? ''
    role.collaboration = {
      ...role.collaboration,
      enabled: true,
      allProjects: false,
      projects: [request.project],
    }
  }
  return { draft: { ...current, roles: [...current.roles, role] }, role }
}

export function editedReferencedTeam(
  previous: { teamRef?: string | null; name?: string; prompt: string } | undefined,
  next: { name?: string; prompt: string }
) {
  return Boolean(
    previous?.teamRef?.startsWith('LA-') &&
    (previous.prompt !== next.prompt || previous.name !== next.name)
  )
}
