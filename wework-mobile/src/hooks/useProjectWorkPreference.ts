import { useEffect, useMemo, useState } from 'react'
import * as SecureStore from 'expo-secure-store'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'
import type { RuntimeDeviceWorkspace } from '@/types/runtime'
import { worktreeWorkspaceDeviceId } from '../../../packages/chat-core/src/worktree-availability'
import { ProjectWorkPreferences } from '@/services/projectWorkPreferences'
import {
  getProjectWorkPreferenceKey,
  normalizeProjectWorkPreference,
  type NormalizedProjectWorkPreference,
} from '../../../packages/chat-core/src/project-work-preferences'

const preferences = new ProjectWorkPreferences({
  read: key => SecureStore.getItemAsync(key),
  write: (key, value) =>
    SecureStore.setItemAsync(key, value, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    }),
})

interface Selection {
  key: string
  value: NormalizedProjectWorkPreference
  failure?: { operation: 'load' | 'save'; error: unknown }
}

const defaults = normalizeProjectWorkPreference()

export function useProjectWorkPreference(
  workspace: RuntimeDeviceWorkspace | null,
  projectId: number | null,
  backendSession: string | null
) {
  const deviceId = worktreeWorkspaceDeviceId(workspace)
  const owner = isPhoneLocalDeviceId(deviceId) ? 'phone' : backendSession
  const key = useMemo(() => {
    if (!workspace || !deviceId || !owner) return null
    const id = projectId ?? workspace.projectId
    const scope =
      id == null
        ? workspace.workspacePath
        : getProjectWorkPreferenceKey({
            projectId: id,
            deviceWorkspaceId: workspace.id,
            deviceId,
            workspacePath: workspace.workspacePath,
            repoRootFingerprint: workspace.repoRootFingerprint,
          })
    const identity = JSON.stringify([owner, workspace.deviceId, deviceId, scope])
    return 'wework.project-work.v1.' + bytesToHex(sha256(utf8ToBytes(identity)))
  }, [workspace, projectId, deviceId, owner])
  const [selection, setSelection] = useState<Selection | null>(null)
  const [revision, setRevision] = useState(0)
  const current = selection?.key === key ? selection : null

  function applySavingChoice(
    key: string,
    value: NormalizedProjectWorkPreference,
    done: Promise<void>
  ) {
    const next = { key, value }
    setSelection(next)
    void done.catch(error => {
      setSelection(latest =>
        latest === next ? { ...next, failure: { operation: 'save', error } } : latest
      )
    })
  }

  useEffect(() => {
    if (!key) {
      setSelection(null)
      return
    }
    const pending = preferences.pending(key)
    if (pending) {
      applySavingChoice(key, pending.value, pending.done)
      return
    }
    let active = true
    setSelection(null)
    void preferences.load(key).then(
      value => {
        if (active) setSelection({ key, value })
      },
      error => {
        if (active) setSelection({ key, value: defaults, failure: { operation: 'load', error } })
      }
    )
    return () => {
      active = false
    }
  }, [key, revision])

  function select(value: NormalizedProjectWorkPreference) {
    if (!key || !current) return
    applySavingChoice(key, value, preferences.save(key, value))
  }

  return {
    value: current?.value ?? defaults,
    loading: Boolean(key && !current),
    failure: current?.failure,
    select,
    retry: () => {
      if (current?.failure?.operation === 'save') select(current.value)
      else setRevision(value => value + 1)
    },
  }
}
