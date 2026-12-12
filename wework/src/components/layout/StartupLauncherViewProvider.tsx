import { useState, type ReactNode } from 'react'
import {
  createWorkspaceTabMenuIntent,
  StartupLauncherViewContext,
  type RecoveryScope,
} from './startupLauncherViewRecovery'

/** Preserve local launcher and chrome intent during the initial cloud profile recovery. */
export function StartupLauncherViewProvider({
  children,
  localUserId,
  ownershipKey,
  restoring,
  connected,
}: {
  children: ReactNode
  localUserId: number | null
  ownershipKey: string
  restoring: boolean
  connected: boolean
}) {
  const [scope, setScope] = useState<RecoveryScope>(() => ({
    localUserId,
    ownershipKey,
    phase: restoring ? 'capture' : 'idle',
    views: new Map(),
    workspaceTabMenu: createWorkspaceTabMenuIntent(),
  }))
  if (scope.localUserId !== localUserId) {
    setScope({
      localUserId,
      ownershipKey,
      phase: restoring ? 'capture' : 'idle',
      views: new Map(),
      workspaceTabMenu: createWorkspaceTabMenuIntent(),
    })
  } else if (scope.ownershipKey !== ownershipKey || (scope.phase === 'capture' && !restoring)) {
    const restored = scope.phase === 'capture' && connected && scope.ownershipKey !== ownershipKey
    // Copy the captured view before the previous account's pane can publish cleanup.
    setScope({
      localUserId,
      ownershipKey,
      phase: restored ? 'restore' : 'idle',
      views: restored ? new Map(scope.views) : new Map(),
      workspaceTabMenu: createWorkspaceTabMenuIntent(restored && scope.workspaceTabMenu.isOpen()),
    })
  }
  return (
    <StartupLauncherViewContext.Provider value={scope.phase === 'idle' ? null : scope}>
      {children}
    </StartupLauncherViewContext.Provider>
  )
}
