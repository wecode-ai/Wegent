import { DialogSurface } from '../controls/DialogSurface'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0
import { ChevronRight, FolderOpen, X } from 'lucide-react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useMemo, useState, useSyncExternalStore } from 'react'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { PlatformMessages } from './platformMessages'
import type { ResourceCatalogKind } from './resourceCatalogModel'

export function ResourceBindingDialog({
  workspaceApi,
  kind,
  messages,
  onBind,
  onClose,
}: {
  workspaceApi: NonNullable<SharedWorkspaceApi['workspaces']>
  kind: ResourceCatalogKind
  messages: PlatformMessages
  onBind(workspaceId: string): Promise<void>
  onClose(): void
}) {
  // Membership may have changed in another account while this page stayed open.
  const choices = useMemo(
    () =>
      createAsyncResource('resource-sharing-workspaces', async () =>
        (await workspaceApi.list()).filter(workspace => workspace.location === 'cloud')
      ),
    [workspaceApi]
  )
  const { data: workspaces, status } = useSyncExternalStore(
    choices.subscribe,
    choices.getSnapshot,
    choices.getSnapshot
  )
  const [failed, setFailed] = useState(false)
  const [pendingWorkspaceId, setPendingWorkspaceId] = useState<string | null>(null)
  return (
    <div
      className="collaboration-resource-dialog-backdrop"
      role="presentation"
      onMouseDown={() => onClose()}
    >
      <DialogSurface
        onClose={onClose}
        render={
          <section
            className="collaboration-resource-dialog"
            aria-label={messages.chooseSpace}
            onMouseDown={event => event.stopPropagation()}
          />
        }
      >
        <header>
          <div>
            <h2>{messages.chooseSpace}</h2>
            <p>{messages.chooseSpaceHint}</p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            aria-label={messages.cancel}
            onClick={() => onClose()}
          >
            <X aria-hidden="true" />
          </ControlButton>
        </header>
        <div className="collaboration-resource-space-options">
          {failed && <p role="alert">{messages.bindingsSaveFailed}</p>}
          {status === 'error' ? (
            <p role="alert">{messages.loadFailed}</p>
          ) : !workspaces ? (
            <p role="status">{messages.loading}</p>
          ) : workspaces.length ? (
            workspaces.map(workspace => (
              <ControlButton
                variant="unstyled"
                type="button"
                key={workspace.id}
                data-testid={`collaboration-${kind}-space-${workspace.id}`}
                disabled={pendingWorkspaceId !== null}
                onClick={() => {
                  setFailed(false)
                  setPendingWorkspaceId(workspace.id)
                  void onBind(workspace.id)
                    .then(onClose, () => setFailed(true))
                    .finally(() => setPendingWorkspaceId(null))
                }}
              >
                <FolderOpen aria-hidden="true" />
                <span>
                  <strong>{workspace.name}</strong>
                </span>
                <ChevronRight aria-hidden="true" />
              </ControlButton>
            ))
          ) : (
            <p>{messages.noAvailableSpaces}</p>
          )}
        </div>
      </DialogSurface>
    </div>
  )
}
