import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationProject } from '../types'
import type { CollaborationLocale } from '../i18n'
import { useCollaborationTemplateStore } from './context'
import { downloadTemplate, templateFromProject } from './document'
import { templateFailureMessage, templateMessages } from './messages'
import { TemplateDialog } from './TemplateDialog'
import { CollaborationTemplatePage } from './CollaborationTemplatePage'
import { ProjectTemplateApplyDialog } from './ProjectTemplateApplyDialog'
import { TemplateSaveDialog, TemplateSaveResult } from './TemplateSaveDialog'
import type { CollaborationTemplate } from './types'
import { readTemplateAgents } from './agents'
import { ProjectSettingsPage } from '../project-manage/ProjectSettingsPage'

export function ProjectTemplateSettings({
  api,
  agentConfiguration,
  project,
  locale,
  currentUserId,
  canManage,
  onOpenAutomation,
  onChange,
}: {
  api: SharedWorkspaceApi
  agentConfiguration?: import('../project-agent-config/types').ProjectAgentConfigurationHost
  project: CollaborationProject
  locale: CollaborationLocale
  currentUserId?: number
  canManage: boolean
  onOpenAutomation?(): void
  onChange?(project: CollaborationProject): void
}) {
  const store = useCollaborationTemplateStore()
  const m = templateMessages[locale]
  const projectId = project.id
  const projectStore = project.project_store
  const resource = useMemo(
    () =>
      createAsyncResource(
        `${projectStore}:${projectId}`,
        async () => {
          const [groups, latest, rules] = await Promise.all([
            api.projects.listCollaborationGroups?.(projectId) ?? Promise.resolve([]),
            api.projects.get(projectId),
            api.automations?.list(projectId) ?? Promise.resolve([]),
          ])
          return {
            groups,
            project: { ...latest, automatic_processing_rules: rules },
          }
        },
        { refreshOnSubscribe: true }
      ),
    [api, projectId, projectStore]
  )
  const state = useSyncExternalStore(resource.subscribe, resource.getSnapshot, resource.getSnapshot)
  const [receipt, setReceipt] = useState<{ summary: string; routing?: string }>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<{ error: unknown } | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [selected, setSelected] = useState<CollaborationTemplate | null>(null)
  const [savedIdentity, setSavedIdentity] = useState<string>()
  const [saving, setSaving] = useState<CollaborationTemplate | null>(null)
  const [selectionScope, setSelectionScope] = useState(resource)
  if (selectionScope !== resource) {
    setSelectionScope(resource)
    setReceipt(undefined)
    setBusy(false)
    setFailure(null)
    setChoosing(false)
    setSelected(null)
    setSaving(null)
    setSavedIdentity(undefined)
  }
  const groups = state.data?.groups ?? []
  const configurationProject = state.data?.project ?? project
  const loading = busy || state.status === 'idle' || state.status === 'loading'
  const error = failure
    ? templateFailureMessage(failure.error, locale)
    : state.status === 'error'
      ? m.failed
      : null
  const reload = () => {
    setFailure(null)
    return resource.reload()
  }
  if (!store) return null
  const snapshot = async () =>
    templateFromProject(
      configurationProject,
      groups,
      `template-${crypto.randomUUID()}`,
      locale,
      await readTemplateAgents(
        await api.agents.list(project.id, { forceRefresh: true }),
        groups,
        agentConfiguration?.readTemplateAgent
      )
    )
  return (
    <ProjectSettingsPage
      title={m.projectTemplates}
      description={m.configurationHint}
      testId="project-template-settings"
    >
      {receipt && (
        <section
          role="status"
          data-testid="project-template-applied"
          className="my-3 space-y-1 rounded-lg bg-muted px-4 py-3 text-sm"
        >
          <p className="font-medium">{receipt.summary}</p>
          {receipt.routing && (
            <>
              <p>{receipt.routing}</p>
              <p>{m.newIssuesOnly}</p>
              {onOpenAutomation && (
                <ControlButton
                  type="button"
                  variant="link"
                  size="sm"
                  className="px-0"
                  data-testid="project-template-open-automation"
                  onClick={onOpenAutomation}
                >
                  {m.openAutomation}
                </ControlButton>
              )}
            </>
          )}
        </section>
      )}
      {error && (
        <p role="alert">
          {error}{' '}
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="project-template-retry"
            onClick={() => void reload()}
          >
            {m.retry}
          </ControlButton>
        </p>
      )}
      {canManage && api.projects.createCollaborationGroup && (
        <section className="flex flex-wrap items-start justify-between gap-4 border-b border-border py-5">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-medium">{m.importProject}</h2>
            <p className="mt-1 text-sm text-text-secondary">{m.importProjectHint}</p>
          </div>
          <ControlButton
            variant="outline"
            size="sm"
            type="button"
            data-testid="project-template-import"
            disabled={loading || !!error}
            onClick={() => {
              setReceipt(undefined)
              setChoosing(true)
            }}
          >
            {m.chooseTemplate}
          </ControlButton>
        </section>
      )}
      <section className="flex flex-wrap items-start justify-between gap-4 border-b border-border py-5">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-medium">{m.saveTitle}</h2>
          <TemplateSaveResult
            store={store}
            identity={savedIdentity}
            locale={locale}
            hint={m.saveHint}
          />
        </div>
        <ControlButton
          variant="outline"
          size="sm"
          type="button"
          data-testid="project-template-save"
          disabled={loading || !!error}
          onClick={async () => {
            setBusy(true)
            setFailure(null)
            try {
              const document = await snapshot()
              if (resource.hasSubscribers()) setSaving(document)
            } catch (error) {
              if (resource.hasSubscribers()) setFailure({ error })
            } finally {
              if (resource.hasSubscribers()) setBusy(false)
            }
          }}
        >
          {m.save}
        </ControlButton>
      </section>
      <section className="flex flex-wrap items-start justify-between gap-4 border-b border-border py-5">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-medium">{m.export}</h2>
          <p className="mt-1 text-sm text-text-secondary">{m.exportHint}</p>
        </div>
        <ControlButton
          variant="outline"
          size="sm"
          type="button"
          data-testid="project-template-export"
          disabled={loading || !!error}
          onClick={async () => {
            setBusy(true)
            setFailure(null)
            try {
              const document = await snapshot()
              if (resource.hasSubscribers())
                downloadTemplate(document, 'collaboration-template.yaml')
            } catch (error) {
              if (resource.hasSubscribers()) setFailure({ error })
            } finally {
              setBusy(false)
            }
          }}
        >
          {m.export}
        </ControlButton>
      </section>
      {choosing && (
        <TemplateDialog
          title={m.importTitle}
          closeLabel={m.close}
          onClose={() => setChoosing(false)}
        >
          <CollaborationTemplatePage
            embedded
            store={store}
            locale={locale}
            onUse={record => {
              setSelected(record.document)
              setChoosing(false)
            }}
          />
        </TemplateDialog>
      )}
      {selected && (
        <ProjectTemplateApplyDialog
          api={api}
          agentConfiguration={agentConfiguration}
          projectId={project.id}
          document={selected}
          locale={locale}
          currentUserId={currentUserId}
          onClose={() => {
            setSelected(null)
            void reload()
          }}
          onApplied={(latest, result) => {
            const request = selected.spec.resources.collaboration.project.taskAssignment
            setReceipt({
              summary: m.appliedSummary
                .replace('{groups}', String(result.groups.length))
                .replace('{roles}', String(result.roles))
                .replace('{name}', () => selected.spec.displayName),
              routing: !request
                ? undefined
                : result.routingEnabled
                  ? m.routingEnabled
                  : request.enabled
                    ? m.routingNeedsSetup
                    : m.routingDisabled,
            })
            setSelected(null)
            void reload()
            onChange?.(latest)
          }}
        />
      )}
      {saving && (
        <TemplateSaveDialog
          document={saving}
          store={store}
          locale={locale}
          onSaved={identity => {
            if (!resource.hasSubscribers()) return
            setSavedIdentity(identity)
            setSaving(null)
          }}
          onClose={() => setSaving(null)}
        />
      )}
    </ProjectSettingsPage>
  )
}
