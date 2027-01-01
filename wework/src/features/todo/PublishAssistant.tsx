import {
  useCallback,
  useImperativeHandle,
  useMemo,
  useState,
  type ReactNode,
  type Ref,
} from 'react'
import { usePanelData } from '@wegent/collaboration/platform'
import {
  AgentPageHeader,
  AgentResourceCreator,
  AgentStudioContext,
  canShareWithProject,
  createSharedAgentBindingInput,
  normalizeProjectAgent,
  type CollaborationProject,
  type SharedWorkspaceApi,
} from '@wegent/collaboration'
import { SelectField } from '@wegent/collaboration/controls/SelectField'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { TransientNotice } from '@/components/common/TransientNotice'
import { useTranslation } from '@/hooks/useTranslation'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { assistantTemplates } from '@/features/collaboration/assistantTemplates'
import { formatOperationError } from '@/lib/operation-error'
import { WeworkAgentResourceForm } from '@/features/collaboration/WeworkAgentResourceForm'
import { useWorkspaceTabsReader } from '@/features/workspace-tabs/workspaceTabsContextValue'
import type { AgentResourceOwnerGroup } from '@/api/agentResources'
import { useStandInPanelNavigation } from './useStandInPanelNavigation'

export interface PublishHandle {
  requestLeave(action: () => void): void
}
type PublishSource = { id: string; name: string; device?: string; deviceName?: string | null }
export type Publication =
  | { mode: 'create'; source: PublishSource }
  | { mode: 'notice' | 'edit'; agent: PublishedAgent }

interface Props {
  ref: Ref<PublishHandle>
  publication: Publication
  active: boolean
  services: WorkbenchServices
  userId: number
  projects: CollaborationProject[]
  api: SharedWorkspaceApi
  change(next?: Publication): void
}

class PublishValidationError extends Error {}

interface PublishedAgent {
  teamId: number
  name: string
  namespace: string
  groupName?: string
  projectName?: string
}
interface SavedCopy extends PublishedAgent {
  groupId?: number
  projectId?: string
}

function AgentStudio({
  groupName,
  source,
  children,
}: {
  groupName: string
  source?: PublishSource
  children: ReactNode
}) {
  const { t, i18n } = useTranslation('common')
  const parent = t('standIn.title')
  return (
    <div className="min-w-0 flex-1">
      <AgentStudioContext.Provider
        value={{
          locale: i18n.language.startsWith('zh') ? 'zh-CN' : 'en',
          tab: 'basics',
          select: () => {},
          creating: !!source,
          parentTitle: parent,
          backLabel: parent,
          maintainer: groupName,
          dirtyAccess: false,
          savingAccess: false,
          subtitle: source
            ? t('standIn.personal.from_assistant', { name: source.name })
            : undefined,
        }}
      >
        {children}
      </AgentStudioContext.Provider>
    </div>
  )
}

export function PublishAssistant(props: Props) {
  const { publication } = props
  if (publication.mode === 'create') return <PublishDraft {...props} source={publication.source} />
  return <PublishedAssistant {...props} agent={publication.agent} />
}

function PublishedAssistant({
  ref,
  agent,
  publication,
  change,
  active,
  services,
}: Props & { agent: PublishedAgent }) {
  const { t } = useTranslation('common')
  const close = useStableEvent(() => change())
  const view = useStableEvent(() => change({ mode: 'edit', agent }))
  const label = t('standIn.personal.view_created')
  const action = useMemo(
    () => ({
      label,
      testId: 'publish-view',
      pending: false,
      onClick: view,
    }),
    [label, view]
  )
  const [discard, setDiscard] = useState(false)
  const navigation = useStandInPanelNavigation(publication.mode === 'edit', false, () =>
    setDiscard(true)
  )
  useImperativeHandle(ref, () => ({
    requestLeave: action =>
      navigation.requestLeave(() => {
        close()
        action()
      }),
  }))
  if (publication.mode === 'notice') {
    const summary = agent.projectName
      ? agent.groupName
        ? 'share_group_project'
        : 'share_project'
      : 'share_group'
    return (
      <TransientNotice
        visible={active}
        testId="publish-success"
        tone="success"
        message={t(`standIn.personal.${summary}`, {
          name: agent.name,
          group: agent.groupName,
          project: agent.projectName,
        })}
        action={action}
        onClear={close}
      />
    )
  }
  const groupName = agent.groupName || t('standIn.personal.only_me')
  return (
    <AgentStudio groupName={groupName}>
      <WeworkAgentResourceForm
        editingTeamId={agent.teamId}
        api={services.agentResourceApi!}
        namespace={agent.namespace}
        workspaceName={groupName}
        pluginApi={services.pluginApi}
        deviceApi={services.deviceApi}
        onClose={() => navigation.requestLeave(close)}
        onSaved={async () => close()}
      />
      <DiscardDialog {...{ discard, navigation, setDiscard, close }} name={agent.name} editing />
    </AgentStudio>
  )
}

function PublishDraft({
  ref,
  source,
  services,
  userId,
  projects,
  api,
  change,
}: Props & { source: PublishSource }) {
  const { t, i18n } = useTranslation('common')
  const close = () => change()
  const readTabs = useWorkspaceTabsReader()
  const resources = services.agentResourceApi!
  const [selectedGroup, setSelectedGroup] = useState<AgentResourceOwnerGroup>()
  const group = selectedGroup?.name ?? 'default'
  const [project, setProject] = useState('')
  const [discard, setDiscard] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState<SavedCopy>()
  const load = useCallback(async () => {
    const options = await assistantTemplates({ ...services, userId }, source.name, source.device)
    const selected = options.find(item => item.id === source.id)
    if (!selected) throw Error('Assistant unavailable')
    return selected.read()
  }, [source, services, userId])
  const origin = usePanelData(load)
  const listGroups = useCallback(
    (signal: AbortSignal) => resources.listOwnerGroups(undefined, signal),
    [resources]
  )
  const {
    data: groups,
    loading: loadingGroups,
    error: groupError,
    refresh: refreshGroups,
    setData: setGroups,
  } = usePanelData(listGroups)
  const template = origin.data
  const navigation = useStandInPanelNavigation(!!template && !saved, busy, () => setDiscard(true))
  useImperativeHandle(ref, () => ({
    requestLeave: action =>
      navigation.requestLeave(() => {
        close()
        action()
      }),
  }))
  const back = () => navigation.requestLeave(close)
  const options = useMemo(
    () =>
      projects
        .filter(
          p =>
            p.project_store !== 'local' &&
            !!p.workspace_id &&
            canShareWithProject(p.workspace_access_role) &&
            (p.access_role === undefined ||
              p.access_role === 'Owner' ||
              p.access_role === 'Maintainer')
        )
        .map(p => ({ label: p.name, value: p.id })),
    [projects]
  )
  const groupMap = useMemo(() => new Map(groups?.map(item => [item.name, item])), [groups])
  const projectMap = useMemo(
    () => new Map(options.map(item => [item.value, item.label])),
    [options]
  )
  const groupUnavailable = !!selectedGroup && groupMap.get(group)?.id !== selectedGroup.id
  const projectName = projectMap.get(project)
  const groupName = selectedGroup
    ? selectedGroup.displayName || selectedGroup.name
    : t('standIn.personal.only_me')
  const targetReady =
    !groupUnavailable &&
    (group === 'default' || !!(selectedGroup?.id && api.resources?.agentAccess)) &&
    (!!selectedGroup || !!projectName) &&
    (!project || !!projectName)
  const groupOptions = useMemo(
    () => [
      { label: t('standIn.personal.only_me'), value: 'default' },
      ...[...groupMap.values()].map(g => ({ label: g.displayName, value: g.name })),
    ],
    [groupMap, t]
  )
  const projectOptions = useMemo(
    () => [{ label: t('standIn.personal.no_project'), value: 'none' }, ...options],
    [options, t]
  )
  const destination = useMemo(
    () => (disabled: boolean) => (
      <div className="grid gap-3 md:grid-cols-2">
        <div className="min-w-0 space-y-1.5">
          <span className="font-medium">{t('standIn.personal.group_target')}</span>
          <SelectField
            className="w-full"
            testId="publish-group"
            accessibleLabel={t('standIn.personal.group_target')}
            value={groupUnavailable ? '' : group}
            placeholder={groupUnavailable ? selectedGroup?.displayName : undefined}
            invalid={groupUnavailable}
            disabled={disabled || loadingGroups}
            onChange={name => setSelectedGroup(groupMap.get(name))}
            options={groupOptions}
          />
          {(!!groupError || groupUnavailable) && (
            <Button
              variant="ghost"
              type="button"
              size="sm"
              data-testid="publish-groups-retry"
              disabled={disabled || loadingGroups}
              onClick={() => void refreshGroups()}
            >
              {t(groupError ? 'standIn.personal.retry_groups' : 'standIn.personal.retry_template')}
            </Button>
          )}
        </div>
        <div className="min-w-0 space-y-1.5">
          <span className="font-medium">{t('standIn.personal.project_target')}</span>
          <SelectField
            className="w-full"
            testId="publish-project"
            accessibleLabel={t('standIn.personal.project_target')}
            value={project || 'none'}
            disabled={disabled}
            onChange={value => setProject(value === 'none' ? '' : value)}
            options={projectOptions}
          />
        </div>
        {groupUnavailable ? (
          <p
            className="text-sm text-destructive md:col-span-2"
            role="alert"
            data-testid="publish-group-unavailable"
          >
            {t('standIn.personal.publish_group_unavailable')}
          </p>
        ) : (
          <p className="text-sm text-text-secondary md:col-span-2" role="status">
            {targetReady ? t('standIn.personal.copy_notice') : t('standIn.personal.pick_target')}
          </p>
        )}
      </div>
    ),
    [
      t,
      group,
      project,
      groupOptions,
      groupMap,
      groupUnavailable,
      selectedGroup,
      projectOptions,
      loadingGroups,
      groupError,
      refreshGroups,
      targetReady,
    ]
  )

  async function validate() {
    if (!targetReady || !template || busy) throw Error(t('standIn.personal.pick_target'))
    const [fresh, owners] = await Promise.all([
      load(),
      selectedGroup ? resources.listOwnerGroups(group) : [],
    ])
    if (fresh.prompt !== template.prompt)
      throw new PublishValidationError(t('standIn.personal.copy_failed'))
    if (
      selectedGroup &&
      !owners.some(owner => owner.id === selectedGroup.id && owner.name === group)
    ) {
      setGroups(previous => previous?.filter(item => item.name !== group) ?? [])
      return false
    }
    return true
  }

  // Keep the submitted form in place until sharing finishes. On failure only
  // retry the outstanding grant or project binding, never the create operation.
  async function share(copy: SavedCopy) {
    if (busy) return
    setBusy(true)
    let pending = copy
    try {
      if (copy.groupId) {
        await api.resources!.agentAccess!.change(copy.teamId, [
          { entity_type: 'namespace', entity_id: String(copy.groupId), role: 'Developer' },
        ])
        pending = { ...copy, groupId: undefined }
      }
      if (copy.projectId) {
        // A lost response can leave a committed binding behind.
        const existing =
          saved &&
          !saved.groupId &&
          (await api.agents.list(copy.projectId, { forceRefresh: true })).some(row => {
            const binding = normalizeProjectAgent(row)
            return binding.status === 'active' && binding.wegentTeamId === copy.teamId
          })
        if (!existing)
          await api.agents.create(
            copy.projectId,
            createSharedAgentBindingInput({ name: copy.name, team_id: copy.teamId })
          )
      }
      change({ mode: 'notice', agent: copy })
    } catch (cause) {
      setSaved(pending)
      setError(formatOperationError(cause, t('standIn.personal.share_failed')))
    } finally {
      setBusy(false)
    }
  }

  const parent = t('standIn.title')
  if (!template || saved)
    return (
      <section className="flex min-w-0 flex-1 flex-col">
        <AgentPageHeader
          back={parent}
          parentTitle={parent}
          title={t('standIn.personal.publish_agent')}
          busy={busy}
          testId="publish-done"
          onBack={close}
        />
        <div className="mx-auto grid w-full max-w-4xl gap-3 p-5">
          {saved ? (
            <div role="alert" className="space-y-2">
              <p>
                {t(
                  saved.groupId
                    ? 'standIn.personal.group_incomplete'
                    : 'standIn.personal.project_incomplete',
                  {
                    name: saved.name,
                    group: saved.groupName,
                    project: saved.projectName,
                  }
                )}
              </p>
              <p className="text-sm text-destructive">{error}</p>
              <Button
                data-testid="publish-retry-share"
                disabled={busy}
                aria-busy={busy}
                onClick={() => void share(saved)}
              >
                {t(busy ? 'standIn.loading' : 'standIn.personal.retry_share')}
              </Button>
            </div>
          ) : origin.loading ? (
            <p role="status">{t('standIn.loading')}</p>
          ) : (
            <div role="alert">
              {source.deviceName
                ? t('standIn.personal.source_read_failed', { device: source.deviceName })
                : t('standIn.personal.copy_failed')}
              <Button
                variant="ghost"
                data-testid="publish-retry"
                onClick={() => void origin.refresh()}
              >
                {t('standIn.personal.retry_template')}
              </Button>
            </div>
          )}
        </div>
      </section>
    )
  return (
    <AgentStudio groupName={groupName} source={source}>
      <AgentResourceCreator
        api={resources}
        namespace="default"
        workspaceName={groupName}
        prefix="publish"
        pluginApi={services.pluginApi}
        language={i18n.language}
        formatError={(cause, fallback) =>
          cause instanceof PublishValidationError
            ? cause.message
            : formatOperationError(cause, fallback)
        }
        translate={(key, fallback, options) =>
          String(t(key, { ...options, defaultValue: fallback ?? key }))
        }
        publish={{
          template,
          namespace: group,
          destination,
          disabled: !targetReady,
          managePlugins: readTabs
            ? () => readTabs().openTab('auxiliary', { contentRoute: '/plugins' })
            : undefined,
          saveLabel: t('standIn.personal.publish_save'),
          validate,
          setBusy,
        }}
        onClose={back}
        onCreated={created =>
          share({
            ...created,
            namespace: group,
            groupId: selectedGroup?.id,
            groupName: selectedGroup ? groupName : undefined,
            projectId: project,
            projectName,
          })
        }
      />
      <DiscardDialog {...{ discard, navigation, setDiscard, close }} name={source.name} />
    </AgentStudio>
  )
}

function DiscardDialog({
  discard,
  navigation,
  setDiscard,
  close,
  name,
  editing,
}: {
  discard: boolean
  navigation: ReturnType<typeof useStandInPanelNavigation>
  setDiscard(value: boolean): void
  close(): void
  name: string
  editing?: boolean
}) {
  const { t } = useTranslation('common')
  return (
    <ConfirmDialog
      open={discard}
      title={t(editing ? 'standIn.personal.discard_agent_edits' : 'standIn.personal.discard_copy')}
      description={editing ? name : t('standIn.personal.from_assistant', { name })}
      cancelLabel={t('standIn.personal.keep_editing')}
      confirmLabel={t('standIn.personal.discard')}
      cancelTestId="publish-keep"
      confirmTestId="publish-discard"
      onClose={() => {
        navigation.cancelLeave()
        setDiscard(false)
      }}
      onConfirm={() => {
        setDiscard(false)
        navigation.confirmLeave(close)
      }}
    />
  )
}
