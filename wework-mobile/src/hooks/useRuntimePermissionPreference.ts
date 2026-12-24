import { recordMobileDiagnosticFailure } from '@/services/mobileDiagnostics'
import { useCallback, useEffect, useRef, useReducer } from 'react'
import {
  loadRuntimeCommandApprovalMode,
  loadRuntimePermissionMode,
  saveRuntimeCommandApprovalMode,
  saveRuntimePermissionMode,
  type RuntimeCommandApprovalMode,
  type RuntimePermissionMode,
} from '@/services/runtimePermissionPreference'

interface Preference {
  permissionMode?: RuntimePermissionMode
  commandApproval?: RuntimeCommandApprovalMode
}
export function useRuntimePermissionPreference(scope?: string | null) {
  const byTarget = useRef(new Map<string | null | undefined, Preference>())
  const [, refresh] = useReducer(value => value + 1, 0)
  let current = byTarget.current.get(scope)
  if (!current) {
    current = {}
    byTarget.current.set(scope, current)
  }
  const preference = current
  useEffect(() => {
    if (scope === null) return
    let active = true
    if (!preference.permissionMode)
      void loadRuntimePermissionMode(scope)
        .then(mode => {
          if (active && !preference.permissionMode) {
            preference.permissionMode = mode
            refresh()
          }
        })
        .catch(cause =>
          recordMobileDiagnosticFailure('Failed to load runtime permission preference', cause)
        )
    if (!preference.commandApproval)
      void loadRuntimeCommandApprovalMode(scope)
        .then(mode => {
          if (active && !preference.commandApproval) {
            preference.commandApproval = mode
            refresh()
          }
        })
        .catch(cause =>
          recordMobileDiagnosticFailure('Failed to load runtime command approval preference', cause)
        )
    return () => {
      active = false
    }
  }, [scope, preference])
  const selectPermissionMode = useCallback(
    (mode: RuntimePermissionMode) => {
      if (scope === null) return
      preference.permissionMode = mode
      refresh()
      void saveRuntimePermissionMode(mode, scope).catch(cause =>
        recordMobileDiagnosticFailure('Failed to save runtime permission preference', cause)
      )
    },
    [scope, preference]
  )
  const selectCommandApproval = useCallback(
    (mode: RuntimeCommandApprovalMode) => {
      if (scope === null) return
      preference.commandApproval = mode
      refresh()
      void saveRuntimeCommandApprovalMode(mode, scope).catch(cause =>
        recordMobileDiagnosticFailure('Failed to save runtime command approval preference', cause)
      )
    },
    [scope, preference]
  )
  return {
    permissionMode: preference.permissionMode ?? 'read-only',
    commandApproval: preference.commandApproval ?? 'manual',
    selectPermissionMode,
    selectCommandApproval,
  }
}
