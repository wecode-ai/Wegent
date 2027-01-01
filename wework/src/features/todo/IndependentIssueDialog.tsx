import { useContext, useMemo, useState } from 'react'
import { weworkProjectAgentConfigurationHost } from '@/features/collaboration/WeworkProjectAgentConfigurationHost'
import { IssueRunSettings } from './IssueRunSettings'
import { createIssueRunSession, selectedIssueRun, type IssueRunDraft } from './issueRunDraft'
import {
  cloudRunnerModels,
  createCollaborationTranslator,
  type ProjectAgentConfigurationHost,
} from '@wegent/collaboration'
import {
  IndependentIssueDialog as SharedIndependentIssueDialog,
  PersonalIssueTranslation,
  issueAgentBinding,
  useIssueBindings,
  type IndependentIssueDialogProps,
} from '@wegent/collaboration/platform'
import { DefaultRunnerSetting } from '@/components/settings/DefaultRunnerSetting'
import { useTranslation } from '@/hooks/useTranslation'
import { CloudConnectionContext } from '@/features/cloud-connection/CloudConnectionContext'
import { useWorkbench, useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { saveBlobToDownloads } from '@/lib/blobDownload'
import type { PersonalIssuesApi } from '@/api/personalIssues'
import { useIndependentIssueTaskActions } from './useIndependentIssueTaskActions'
import { IssueProjectEnvironmentPicker } from './IssueProjectEnvironmentPicker'
import { SharedIssueSourceButton } from './SharedIssueSourceButton'
import { TaskDescriptionEditor } from './TaskDescriptionEditor'
import { usePeerIssueActivity } from './peerIssueActivity'
import { TaskIssueShareFiles } from './TaskIssueShareFiles'

export function IndependentIssueDialog(
  props: Omit<
    IndependentIssueDialogProps,
    | 'api'
    | 'issueObserver'
    | 'ShareFiles'
    | 'renderExecutionSettings'
    | 'renderDescriptionEditor'
    | 'translateIssueDetail'
    | 'taskActions'
    | 'attachments'
    | 'commentSendKey'
    | 'commentDraftScope'
    | 'renderSourceAction'
    | 'saveAttachment'
  > & { api: PersonalIssuesApi }
) {
  const { t, i18n } = useTranslation('common')
  const translateDetail = createCollaborationTranslator(
    i18n.language.startsWith('zh') ? 'zh-CN' : 'en'
  )
  const { api, collaborationApi } = props
  const peerIssueActivity = usePeerIssueActivity()
  const workbench = useWorkbench()
  const { workspaceTabId } = useWorkbenchPaneContext()
  const cloud = useContext(CloudConnectionContext)
  const { agentResourceApi } = workbench.services
  const devices = workbench.state.devices
  const models = useMemo<ProjectAgentConfigurationHost | undefined>(
    () =>
      agentResourceApi
        ? {
            ...weworkProjectAgentConfigurationHost,
            async listTemplateCloudAgentModels(runtime) {
              return cloudRunnerModels(await agentResourceApi.listModels()).filter(
                model => model.runtime === runtime
              )
            },
          }
        : undefined,
    [agentResourceApi]
  )
  const runHost = useMemo(
    () => (models ? { models, devices: async () => devices ?? [] } : undefined),
    [models, devices]
  )
  const { bindings, bind, clear } = useIssueBindings(props.issueId)
  const [choice, setChoice] = useState<{ issueId: string | null; draft: IssueRunDraft }>()
  const run = choice?.issueId === props.issueId ? choice?.draft : undefined
  const session = useMemo(
    () => createIssueRunSession(workbench.services, api),
    [workbench.services, api]
  )
  const resetRun = () => {
    setChoice(undefined)
    clear()
  }
  const taskActions = useIndependentIssueTaskActions(api, session, run, resetRun)
  return (
    <PersonalIssueTranslation.Provider value={(key, options) => t(key, options)}>
      <SharedIndependentIssueDialog
        {...props}
        runHost={runHost}
        issueObserver={peerIssueActivity}
        bindings={bindings}
        clearBindings={resetRun}
        onSaved={issue => {
          clear()
          if (!props.issueId && run && issue) setChoice({ issueId: issue.id, draft: run })
          props.onSaved(issue)
        }}
        locale={i18n.language.startsWith('zh') ? 'zh-CN' : 'en'}
        ShareFiles={TaskIssueShareFiles}
        translateIssueDetail={translateDetail}
        attachments={
          collaborationApi?.attachments ?? workbench.services.sharedWorkspaceApi?.attachments
        }
        commentSendKey={workbench.state.user?.preferences?.send_key}
        commentDraftScope={JSON.stringify([workspaceTabId, cloud?.apiBaseUrl, cloud?.user?.id])}
        saveAttachment={saveBlobToDownloads}
        renderDescriptionEditor={context => (
          <TaskDescriptionEditor
            testId={context.testId}
            value={context.value}
            ariaLabel={t('todo.issue_description_label')}
            placeholder={context.placeholder}
            onChange={context.onChange}
            readAttachment={context.readAttachment}
            onInlineAttachmentIdsChange={context.onInlineAttachmentIdsChange}
            disabled={!context.editable}
          />
        )}
        renderExecutionSettings={(projectId, busy, resource, fixedRouting, bindingIssueId) =>
          projectId && collaborationApi ? (
            <IssueProjectEnvironmentPicker
              key={projectId}
              api={collaborationApi}
              projectId={projectId}
              disabled={busy}
            />
          ) : resource ? (
            <IssueRunSettings
              key={resource.kind + resource.id}
              issueId={bindingIssueId}
              session={session}
              busy={busy}
              resource={resource}
              fixedRouting={fixedRouting}
              draft={
                !selectedIssueRun(run, resource) &&
                resource.kind === 'agent' &&
                resource.team_id &&
                bindings?.has(resource.team_id)
                  ? {
                      resource,
                      settings: {
                        enabled: true,
                        prompt: '',
                        version: 0,
                        ...bindings.get(resource.team_id)!,
                      },
                    }
                  : run
              }
              reset={resetRun}
              onChange={draft => {
                setChoice({ issueId: props.issueId, draft })
                if (resource.kind === 'agent' && resource.team_id)
                  bind(resource.team_id, issueAgentBinding(draft.settings))
              }}
            />
          ) : (
            <DefaultRunnerSetting compact confirmChanges />
          )
        }
        taskActions={taskActions}
        renderSourceAction={(issueId, onOpen) => (
          <SharedIssueSourceButton api={api} issueId={issueId} onOpen={onOpen} />
        )}
      />
    </PersonalIssueTranslation.Provider>
  )
}
