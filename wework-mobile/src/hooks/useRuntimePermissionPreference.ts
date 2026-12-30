import { useCallback, useEffect, useRef, useReducer } from 'react'
import { showErrorAlert } from '@/services/errorAlerts'
import {
  loadRuntimePermissionPreference,
  saveRuntimePermissionPreference,
  type RuntimeCommandApprovalMode,
  type RuntimePermissionMode,
  type RuntimePermissionPreference,
} from '@/services/runtimePermissionPreference'

const RESTRICTED: RuntimePermissionPreference = {
  permissionMode: 'read-only',
  commandApproval: 'manual',
}

interface Preference {
  value?: RuntimePermissionPreference
  pending?: RuntimePermissionPreference
}

export function useRuntimePermissionPreference(scope: string | null) {
  const byTarget = useRef(new Map<string | null, Preference>())
  const [, refresh] = useReducer(value => value + 1, 0)
  let current = byTarget.current.get(scope)
  if (!current) {
    current = {}
    byTarget.current.set(scope, current)
  }
  const preference = current
  useEffect(() => {
    if (scope === null || preference.value || preference.pending) return
    let active = true
    void loadRuntimePermissionPreference(scope).then(
      value => {
        if (!active || preference.value || preference.pending) return
        preference.value = value
        refresh()
      },
      cause => {
        if (active && !preference.value && !preference.pending)
          showErrorAlert(cause, { title: '无法读取执行权限，已切换为只读' })
      }
    )
    return () => {
      active = false
    }
  }, [scope, preference])

  const save = useCallback(
    (next: RuntimePermissionPreference) => {
      if (scope === null) return
      const previous = preference.pending ?? preference.value
      if (
        previous &&
        previous !== RESTRICTED &&
        previous.permissionMode === next.permissionMode &&
        previous.commandApproval === next.commandApproval
      )
        return
      preference.value = undefined
      preference.pending = next
      refresh()
      void saveRuntimePermissionPreference(next, scope).then(
        () => {
          if (preference.pending !== next) return
          preference.pending = undefined
          preference.value = next
          refresh()
        },
        cause => {
          if (preference.pending !== next) return
          preference.pending = undefined
          preference.value = RESTRICTED
          refresh()
          showErrorAlert(cause, { title: '无法保存执行权限，已切换为只读' })
        }
      )
    },
    [scope, preference]
  )
  const selectPermissionMode = useCallback(
    (permissionMode: RuntimePermissionMode, commandApproval?: RuntimeCommandApprovalMode) => {
      const previous = preference.pending ?? preference.value ?? RESTRICTED
      save({ permissionMode, commandApproval: commandApproval ?? previous.commandApproval })
    },
    [save, preference]
  )
  const selectCommandApproval = useCallback(
    (commandApproval: RuntimeCommandApprovalMode) => {
      const previous = preference.pending ?? preference.value ?? RESTRICTED
      save({ permissionMode: previous.permissionMode, commandApproval })
    },
    [save, preference]
  )
  return {
    ...(preference.value ?? RESTRICTED),
    selectPermissionMode,
    selectCommandApproval,
  }
}
