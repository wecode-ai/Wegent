import type { PersonalStandInSettings, StandInIdentity } from '@/api/personalStandIn'
import type { StandInExecutorApi, StandInProposal } from '@/api/standIn'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import type { DeviceInfo, RuntimeWorkListResponse } from '@/types/api'
import type { CollaborationProject } from '@wegent/collaboration'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { dequal } from 'dequal'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { useMemo, useSyncExternalStore } from 'react'
import { StandInGhostEvidence } from './StandInGhostEvidence'
import { StandInProposalDiff } from './StandInProposalDiff'
import { canResumeStandInProposal, hasUnrevertedTransferWork } from './resolveStandInProposal'
import {
  hasStandInWorkspaceChange,
  normalizeStandInWorkspace,
  useStandInDeviceProjects,
  type StandInDeviceProjectLookup,
} from './useStandInRuntimeWork'

export function StandInProposalCard({
  proposal,
  current,
  busy,
  onResolve,
  projects,
  currentDeviceId,
  result,
  api,
  deviceId,
  devices,
  runtimeWork,
  runtimeWorkApi,
}: {
  proposal: StandInProposal
  current: PersonalStandInSettings
  busy: boolean
  projects: CollaborationProject[]
  currentDeviceId?: string
  onResolve(accept: boolean, options?: { discardPartialTransfer?: boolean }): Promise<void>
  result?: 'accepted' | 'rejected'
  api?: StandInExecutorApi
  deviceId?: string
  devices?: ReadonlyArray<
    Pick<DeviceInfo, 'device_id'> & Partial<Pick<DeviceInfo, 'name' | 'app_device_id'>>
  >
  runtimeWork?: RuntimeWorkListResponse | null
  runtimeWorkApi?: WorkbenchServices['runtimeWorkApi']
}) {
  const { t } = useTranslation('common')
  const normalizeForDiff = <
    T extends { version?: unknown; workspace?: StandInIdentity['workspace'] },
  >(
    value: T | undefined
  ) =>
    value
      ? {
          ...value,
          version: undefined,
          workspace: normalizeStandInWorkspace(value.workspace),
        }
      : undefined
  const changed = proposal.settings.roles.filter(role => {
    const previous = current.roles.find(row => row.id === role.id)
    if (!dequal(normalizeForDiff(role), normalizeForDiff(previous))) return true
    const nextDevice = role.executionDeviceId || proposal.settings.executionDeviceId || deviceId
    const prevDevice = previous
      ? previous.executionDeviceId || current.executionDeviceId || deviceId
      : undefined
    return hasStandInWorkspaceChange(role.workspace, previous?.workspace, nextDevice, prevDevice)
  })
  const removed = current.roles.filter(
    role => !proposal.settings.roles.some(row => row.id === role.id)
  )
  const primaryNextDevice = proposal.settings.executionDeviceId || deviceId
  const primaryPrevDevice = current.executionDeviceId || deviceId
  const primaryWorkspaceChanged =
    Boolean(proposal.settings.primary) &&
    hasStandInWorkspaceChange(
      proposal.settings.primary?.workspace,
      current.primary?.workspace,
      primaryNextDevice,
      primaryPrevDevice
    )
  const primaryChanged =
    Boolean(proposal.settings.primary) &&
    (!dequal(normalizeForDiff(current.primary), normalizeForDiff(proposal.settings.primary)) ||
      primaryWorkspaceChanged)
  const { workspaceProjectLookups, hasWorkspaceChange } = useMemo(() => {
    const byDevice = new Map<string, Set<string>>()
    const recordProject = (
      targetDeviceId: string | undefined,
      workspace: StandInIdentity['workspace']
    ) => {
      const key = normalizeStandInWorkspace(workspace)?.projectKey
      if (!targetDeviceId || !key) return
      let keys = byDevice.get(targetDeviceId)
      if (!keys) {
        keys = new Set<string>()
        byDevice.set(targetDeviceId, keys)
      }
      keys.add(key)
    }
    let workspaceChanged = false
    for (const role of changed) {
      const previous = current.roles.find(row => row.id === role.id)
      const nextDevice = role.executionDeviceId || proposal.settings.executionDeviceId || deviceId
      const prevDevice = previous
        ? previous.executionDeviceId || current.executionDeviceId || deviceId
        : undefined
      if (!hasStandInWorkspaceChange(role.workspace, previous?.workspace, nextDevice, prevDevice)) {
        continue
      }
      workspaceChanged = true
      recordProject(nextDevice, role.workspace)
      recordProject(prevDevice, previous?.workspace)
    }
    if (primaryWorkspaceChanged) {
      workspaceChanged = true
      recordProject(primaryNextDevice, proposal.settings.primary?.workspace)
      recordProject(primaryPrevDevice, current.primary?.workspace)
    }
    const lookups: StandInDeviceProjectLookup[] = [...byDevice.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, keys]) => [id, [...keys].sort()] as const)
    return { workspaceProjectLookups: lookups, hasWorkspaceChange: workspaceChanged }
  }, [
    changed,
    current,
    deviceId,
    primaryNextDevice,
    primaryPrevDevice,
    primaryWorkspaceChanged,
    proposal.settings,
  ])
  const {
    projects: deviceProjects,
    error: deviceProjectsError,
    retrying: retryingDeviceProjects,
    retry: retryDeviceProjects,
  } = useStandInDeviceProjects(runtimeWorkApi, workspaceProjectLookups, runtimeWork, proposal.id)
  const deviceNamesById = useMemo(() => {
    if (!devices?.length) return undefined
    const names: Record<string, string> = {}
    for (const device of devices) {
      const label = device.name?.trim()
      if (label) {
        names[device.device_id] = label
        if (device.app_device_id) names[device.app_device_id] = label
      }
    }
    return names
  }, [devices])
  const providerId = '@wegent/dsh-connection-dingtalk/dingtalk'
  const needsAccount = [proposal.settings.primary, ...changed].some(identity =>
    identity?.connections?.some(source => source.providerId === providerId && source.profile)
  )
  const catalog = useMemo(
    () => createAsyncResource(deviceId ?? '', () => api!.connectionProviders(deviceId!)),
    [api, deviceId]
  )
  const snapshot = useSyncExternalStore(
    needsAccount && api && deviceId ? catalog.subscribe : subscribeIdleResource,
    catalog.getSnapshot,
    getIdleResourceSnapshot
  )
  const account = snapshot.data?.items.find(item => item.id === providerId)?.availability
  const partialApplied = hasUnrevertedTransferWork(proposal.transferRecovery)
  const stale =
    proposal.settings.executionDeviceId === current.executionDeviceId &&
    proposal.settings.version !== current.version &&
    !canResumeStandInProposal(proposal, current.executionDeviceId, current.version)
  const primaryDeviceChanged = Boolean(
    proposal.targetPrimaryDeviceId && proposal.targetPrimaryDeviceId !== current.executionDeviceId
  )
  const title = t(
    `standIn.workspace.${result ? `proposal_${result}` : proposal.training ? 'ghost_proposal_title' : 'proposal_title'}`
  )
  return (
    <section
      aria-label={title}
      data-testid={result ? 'stand-in-proposal-result' : 'stand-in-proposal'}
      role={result ? 'status' : undefined}
      className="mb-3 flex shrink-0 flex-col overflow-hidden rounded-lg border border-border"
    >
      <header className="shrink-0 border-b border-border px-4 py-3">
        <h2 className="font-medium">{title}</h2>
      </header>
      <div className="px-4" data-testid="stand-in-proposal-details">
        <p className="break-words border-b border-border py-3 text-sm leading-relaxed text-text-secondary">
          {proposal.summary}
        </p>
        {proposal.training ? (
          <StandInGhostEvidence training={proposal.training} resolved={!!result} />
        ) : (
          <div className="divide-y divide-border">
            {changed.map(role => {
              const previous = current.roles.find(row => row.id === role.id)
              return (
                <StandInProposalDiff
                  key={role.id}
                  name={t(
                    previous
                      ? 'standIn.workspace.update_role'
                      : 'standIn.workspace.proposal_create_role',
                    { name: role.name || t('standIn.personal.unnamed_assistant') }
                  )}
                  identity={role}
                  previous={previous}
                  projects={projects}
                  currentDeviceId={currentDeviceId}
                  profileDeviceId={current.executionDeviceId}
                  dingTalkAccount={account}
                  deviceId={
                    role.executionDeviceId || proposal.settings.executionDeviceId || deviceId
                  }
                  previousDeviceId={
                    previous?.executionDeviceId || current.executionDeviceId || deviceId
                  }
                  deviceProjects={deviceProjects}
                  deviceNamesById={deviceNamesById}
                />
              )
            })}
            {removed.map(role => (
              <p key={role.id} className="py-3 text-sm">
                {t('standIn.workspace.remove_role', {
                  name: role.name || t('standIn.personal.unnamed_assistant'),
                })}
              </p>
            ))}
            {(primaryChanged || primaryDeviceChanged) &&
              (proposal.settings.primary || primaryDeviceChanged) && (
                <StandInProposalDiff
                  name={t('standIn.workspace.update_primary')}
                  identity={{
                    ...proposal.settings.primary,
                    executionDeviceId: proposal.targetPrimaryDeviceId ?? current.executionDeviceId,
                  }}
                  previous={{
                    ...current.primary,
                    executionDeviceId: current.executionDeviceId,
                  }}
                  projects={projects}
                  currentDeviceId={currentDeviceId}
                  dingTalkAccount={account}
                  deviceId={
                    proposal.targetPrimaryDeviceId ||
                    proposal.settings.executionDeviceId ||
                    deviceId
                  }
                  previousDeviceId={current.executionDeviceId || deviceId}
                  deviceProjects={deviceProjects}
                  deviceNamesById={deviceNamesById}
                />
              )}
            {hasWorkspaceChange && (
              <p
                className="py-2 text-xs text-text-muted"
                data-testid="stand-in-proposal-workspace-scope"
              >
                {t('standIn.workspace.workspace_new_tasks_only')}
              </p>
            )}
            {deviceProjectsError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 py-2 text-xs text-error"
                data-testid="stand-in-proposal-workspace-error"
              >
                <span>{deviceProjectsError}</span>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="stand-in-proposal-workspace-retry"
                  disabled={retryingDeviceProjects}
                  onClick={retryDeviceProjects}
                  className="shrink-0 rounded px-2 py-1 text-xs font-medium text-text-primary hover:bg-muted disabled:opacity-50"
                >
                  {t('standIn.reload')}
                </ControlButton>
              </div>
            )}
          </div>
        )}
      </div>
      {!result && (
        <footer className="shrink-0 border-t border-border bg-background px-4 py-3">
          <p className="mt-2 text-xs text-text-muted">
            {t(
              stale
                ? 'standIn.workspace.proposal_stale'
                : partialApplied
                  ? 'standIn.workspace.proposal_partial_transfer_help'
                  : 'standIn.workspace.proposal_help'
            )}
          </p>
          <div className="mt-3 flex justify-end gap-2">
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="stand-in-proposal-reject"
              disabled={busy}
              onClick={() =>
                void onResolve(false, partialApplied ? { discardPartialTransfer: true } : undefined)
              }
              className="min-h-8 rounded-md px-3 text-sm hover:bg-muted"
            >
              {t(
                partialApplied
                  ? 'standIn.workspace.proposal_stop_keep_changes'
                  : 'standIn.workspace.proposal_reject'
              )}
            </ControlButton>
            <ControlButton
              variant="primary"
              size="sm"
              type="button"
              data-testid="stand-in-proposal-accept"
              disabled={busy || stale}
              onClick={() => void onResolve(true)}
              className="min-h-8 rounded-md bg-text-primary px-3 text-sm text-background disabled:opacity-50"
            >
              {t(
                partialApplied
                  ? 'standIn.workspace.proposal_resume'
                  : 'standIn.workspace.proposal_accept'
              )}
            </ControlButton>
          </div>
        </footer>
      )}
    </section>
  )
}
