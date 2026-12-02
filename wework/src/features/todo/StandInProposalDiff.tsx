import {
  CollapsibleRoot,
  CollapsibleTrigger,
  CollapsiblePanel,
} from '@wegent/collaboration/controls/Collapsible'
import type { CollaborationProject } from '@wegent/collaboration'
import { dequal } from 'dequal'
import type { ConnectionProviderDescriptor } from '@/api/standIn'
import type { StandInIdentity, StandInRole } from '@/api/personalStandIn'
import { useTranslation } from '@/hooks/useTranslation'
import { StandInProposalSources } from './StandInProposalSources'
import {
  hasStandInWorkspaceChange,
  normalizeStandInWorkspace,
  type StandInDeviceProjectInfo,
} from './useStandInRuntimeWork'

type Identity = Partial<StandInIdentity & StandInRole>
type WorkspaceQualifier = 'none' | 'device' | 'path' | 'device_and_path'

function resolveStandInProjectLabel(
  workspace: Identity['workspace'],
  targetDeviceId: string | undefined,
  deviceProjects: ReadonlyMap<string, ReadonlyMap<string, StandInDeviceProjectInfo>> | undefined,
  deviceNamesById: Readonly<Record<string, string>> | undefined,
  qualifier: WorkspaceQualifier = 'none'
): string | null {
  const normalized = normalizeStandInWorkspace(workspace)
  if (!normalized) return null
  const projectInfo = targetDeviceId
    ? deviceProjects?.get(targetDeviceId)?.get(normalized.projectKey)
    : undefined
  const projectName = projectInfo?.name ?? normalized.projectKey
  const deviceLabel =
    (targetDeviceId ? deviceNamesById?.[targetDeviceId]?.trim() : undefined) ||
    projectInfo?.deviceName ||
    targetDeviceId
  const pathLabel = projectInfo?.workspacePath || normalized.projectKey
  if (qualifier === 'device' && deviceLabel) return `${projectName} (${deviceLabel})`
  if (qualifier === 'path' && pathLabel) return `${projectName} (${pathLabel})`
  if (qualifier === 'device_and_path') {
    const details = [deviceLabel, pathLabel].filter(Boolean).join(' · ')
    if (details) return `${projectName} (${details})`
  }
  return projectName
}

function formatStandInWorkspace(
  workspace: Identity['workspace'],
  targetDeviceId: string | undefined,
  deviceProjects: ReadonlyMap<string, ReadonlyMap<string, StandInDeviceProjectInfo>> | undefined,
  deviceNamesById: Readonly<Record<string, string>> | undefined,
  t: ReturnType<typeof useTranslation<'common'>>['t'],
  qualifier: WorkspaceQualifier = 'none'
): string {
  const normalized = normalizeStandInWorkspace(workspace)
  if (!normalized) return t('standIn.inherit_environment')
  const qualifiedName =
    resolveStandInProjectLabel(
      workspace,
      targetDeviceId,
      deviceProjects,
      deviceNamesById,
      qualifier
    ) ?? normalized.projectKey
  const mode =
    normalized.executionMode === 'git_worktree'
      ? t('standIn.workspace.workspace_new_worktree_branch', {
          branch: normalized.branch || t('standIn.workspace.workspace_branch_head'),
        })
      : t('standIn.current_workspace')
  return `${qualifiedName} · ${mode}`
}

function formatStandInWorkspacePair(
  previousWorkspace: Identity['workspace'],
  previousDeviceId: string | undefined,
  nextWorkspace: Identity['workspace'],
  nextDeviceId: string | undefined,
  deviceProjects: ReadonlyMap<string, ReadonlyMap<string, StandInDeviceProjectInfo>> | undefined,
  deviceNamesById: Readonly<Record<string, string>> | undefined,
  t: ReturnType<typeof useTranslation<'common'>>['t']
): { before: string; after: string } {
  const format = (qualifier: WorkspaceQualifier) => ({
    before: formatStandInWorkspace(
      previousWorkspace,
      previousDeviceId,
      deviceProjects,
      deviceNamesById,
      t,
      qualifier
    ),
    after: formatStandInWorkspace(
      nextWorkspace,
      nextDeviceId,
      deviceProjects,
      deviceNamesById,
      t,
      qualifier
    ),
  })
  const labels = (qualifier: WorkspaceQualifier) => ({
    before: resolveStandInProjectLabel(
      previousWorkspace,
      previousDeviceId,
      deviceProjects,
      deviceNamesById,
      qualifier
    ),
    after: resolveStandInProjectLabel(
      nextWorkspace,
      nextDeviceId,
      deviceProjects,
      deviceNamesById,
      qualifier
    ),
  })
  const plain = format('none')
  const normalizedPrev = normalizeStandInWorkspace(previousWorkspace)
  const normalizedNext = normalizeStandInWorkspace(nextWorkspace)
  const devicesDiffer = Boolean(
    previousDeviceId && nextDeviceId && previousDeviceId !== nextDeviceId
  )
  const projectIdentityChanged =
    Boolean(normalizedPrev && normalizedNext) &&
    (devicesDiffer || normalizedPrev?.projectKey !== normalizedNext?.projectKey)
  const plainLabels = labels('none')
  if (!projectIdentityChanged || plainLabels.before !== plainLabels.after) return plain
  if (devicesDiffer) {
    const deviceLabels = labels('device')
    if (deviceLabels.before !== deviceLabels.after) return format('device')
    const deviceAndPathLabels = labels('device_and_path')
    if (deviceAndPathLabels.before !== deviceAndPathLabels.after) return format('device_and_path')
    return {
      before: `${plain.before} [${previousDeviceId}]`,
      after: `${plain.after} [${nextDeviceId}]`,
    }
  }
  const pathLabels = labels('path')
  return pathLabels.before !== pathLabels.after ? format('path') : plain
}

/** Show owner-reviewable changes to a proposed identity configuration without applying them. */
export function StandInProposalDiff({
  name,
  identity,
  previous,
  projects,
  dingTalkAccount,
  deviceId,
  previousDeviceId,
  deviceProjects,
  deviceNamesById,
}: {
  name: string
  identity: Identity
  previous?: Identity
  projects: CollaborationProject[]
  dingTalkAccount?: ConnectionProviderDescriptor['availability']
  deviceId?: string
  previousDeviceId?: string
  deviceProjects?: ReadonlyMap<string, ReadonlyMap<string, StandInDeviceProjectInfo>>
  deviceNamesById?: Readonly<Record<string, string>>
}) {
  const { t } = useTranslation('common')
  const description = (value?: Identity) =>
    [value?.prompt, value?.preferences].filter(Boolean).join('\n\n')
  const descriptionChanged = description(identity) !== description(previous)
  return (
    <div className="space-y-2 py-3" data-testid="stand-in-proposal-change">
      <h3 className="font-medium">{name}</h3>
      {previous?.name && identity.name !== previous.name && (
        <p className="text-sm">
          {t('standIn.workspace.role_renamed', { before: previous.name, after: identity.name })}
        </p>
      )}
      {identity.enabled !== previous?.enabled && (
        <p className="text-sm text-text-secondary">
          {t(
            identity.enabled
              ? 'standIn.workspace.start_receiving'
              : 'standIn.workspace.stop_receiving'
          )}
        </p>
      )}
      <StandInProposalSources
        identity={identity}
        previous={previous}
        projects={projects}
        dingTalkAccount={dingTalkAccount}
      />
      {descriptionChanged && !previous && description(identity) && (
        <p className="whitespace-pre-wrap break-words text-sm">{description(identity)}</p>
      )}
      {descriptionChanged && previous && (
        <CollapsibleRoot className="text-sm">
          <CollapsibleTrigger
            className="min-h-8 cursor-pointer text-text-secondary"
            data-testid="stand-in-proposal-diff-toggle"
          >
            {t('standIn.workspace.instructions_changed')}
          </CollapsibleTrigger>
          <CollapsiblePanel>
            {previous && description(previous) && (
              <div className="mt-2">
                <p className="text-xs text-text-muted">{t('standIn.workspace.before_change')}</p>
                <p className="mt-1 whitespace-pre-wrap break-words">{description(previous)}</p>
              </div>
            )}
            <div className="mt-2">
              <p className="text-xs text-text-muted">{t('standIn.workspace.after_change')}</p>
              <p className="mt-1 whitespace-pre-wrap break-words">
                {description(identity) || t('standIn.workspace.instructions_cleared')}
              </p>
            </div>
          </CollapsiblePanel>
        </CollapsibleRoot>
      )}
      {hasStandInWorkspaceChange(
        identity.workspace,
        previous?.workspace,
        deviceId,
        previous ? (previousDeviceId ?? deviceId) : undefined
      ) && (
        <p className="break-words text-sm" data-testid="stand-in-proposal-workspace">
          {previous
            ? t(
                'standIn.workspace.workspace_changed',
                formatStandInWorkspacePair(
                  previous.workspace,
                  previousDeviceId ?? deviceId,
                  identity.workspace,
                  deviceId,
                  deviceProjects,
                  deviceNamesById,
                  t
                )
              )
            : t('standIn.workspace.workspace_set', {
                after: formatStandInWorkspace(
                  identity.workspace,
                  deviceId,
                  deviceProjects,
                  deviceNamesById,
                  t
                ),
              })}
        </p>
      )}
      {!dequal(identity.model, previous?.model) && (
        <p className="text-sm">
          {t('standIn.model_label')}：
          {identity.model?.model_id ?? t('standIn.workspace.inherited_policy')}
        </p>
      )}
      {!dequal(identity.modelOptions, previous?.modelOptions) && (
        <p className="text-sm">{t('standIn.workspace.model_options_changed')}</p>
      )}
    </div>
  )
}
