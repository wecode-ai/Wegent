import type { StandInTaskPermissions } from '@/api/personalStandIn'
import type {
  RuntimeCommandApprovalMode,
  RuntimePermissionMode,
} from '@wegent/chat-core/runtime-permission'

export function standInPermissionControls(permissions?: StandInTaskPermissions) {
  const value = permissions?.permissionMode ?? 'read-only'
  const stored = permissions?.commandApproval
  // Legacy "automatic" grants ran under AI review. Only a new confirmation opts in.
  const commandApproval: RuntimeCommandApprovalMode =
    stored === 'manual'
      ? 'manual'
      : value === 'full-access' && stored === 'automatic-confirmed'
        ? 'automatic'
        : 'ai'

  function change(
    permissionMode: RuntimePermissionMode,
    approval = commandApproval
  ): StandInTaskPermissions {
    const next =
      approval === 'automatic'
        ? permissionMode === 'full-access'
          ? 'automatic-confirmed'
          : 'ai'
        : approval
    return next === 'ai' && stored === undefined
      ? { permissionMode }
      : { permissionMode, commandApproval: next }
  }

  return { value, commandApproval, change }
}
