import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import type { CollaborationLocale } from '../i18n'
import type { ProjectCreateCollaborationGroupDraft } from '../project-create/types'
import { CollaborationTemplatePage } from './CollaborationTemplatePage'
import { useCollaborationTemplateStore } from './context'
import { templateMessages } from './messages'
import { TemplateBindingsDialog, type TemplateParticipant } from './TemplateBindings'
import { TemplateDialog } from './TemplateDialog'
import type { TemplateModelConfiguration } from './TemplateModelSelection'
import type { CollaborationTemplate, TemplateRoutingResolver } from './types'
import type { CollaborationExecutionEnvironment } from '../types'
import type { ProjectAgentConfigurationHost } from '../project-agent-config/types'
import { TemplateProjectEnvironment } from './TemplateProjectEnvironment'
import { createTemplateWorkspaceEnvironmentResource } from './templateProjectEnvironmentResource'

const noEnvironment = () => undefined

export function GroupTemplateCreator({
  locale,
  candidates,
  currentUserId,
  existingNames,
  onApply,
  disabled,
  modelConfiguration,
  listEnvironments,
}: {
  locale: CollaborationLocale
  candidates: TemplateParticipant[]
  currentUserId?: number
  existingNames: string[]
  disabled?: boolean
  listEnvironments?(): Promise<CollaborationExecutionEnvironment[]>
  modelConfiguration?: TemplateModelConfiguration
  onApply(
    drafts: ProjectCreateCollaborationGroupDraft[],
    document: CollaborationTemplate,
    resolveRouting?: TemplateRoutingResolver
  ): Promise<void>
}) {
  const store = useCollaborationTemplateStore()
  const m = templateMessages[locale]
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const [selected, setSelected] = useState<CollaborationTemplate | null>(null)
  const requiresDevice = selected?.spec.resources.collaboration.agents?.some(
    agent => agent.runtime === 'acp'
  )
  const resource = useMemo(
    () =>
      requiresDevice && listEnvironments
        ? createTemplateWorkspaceEnvironmentResource(listEnvironments)
        : undefined,
    [requiresDevice, listEnvironments]
  )
  const environmentId = useSyncExternalStore(
    resource?.subscribeSelection ?? subscribeIdleResource,
    resource?.getSelection ?? noEnvironment,
    resource?.getSelection ?? noEnvironment
  )
  const modelHost = modelConfiguration?.host
  const host = useMemo<ProjectAgentConfigurationHost | undefined>(
    () =>
      resource && modelHost?.listTemplateAgentModels
        ? {
            ...modelHost,
            listTemplateAgentModels(runtime, context) {
              const workspaceEnvironment = resource.getSelectedEnvironment()
              if (!workspaceEnvironment || workspaceEnvironment.id !== context?.environmentId)
                throw new Error('template_environment_unavailable')
              return modelHost.listTemplateAgentModels!(runtime, {
                ...context,
                workspaceEnvironment,
              })
            },
          }
        : modelHost,
    [resource, modelHost]
  )
  if (!store) return null
  const close = () => {
    setContainer(null)
    setSelected(null)
  }
  return (
    <>
      <ControlButton
        variant="unstyled"
        type="button"
        className="collaboration-template-choice"
        data-testid="group-template-create"
        disabled={disabled}
        onClick={event => {
          // Keep the template dialog in the same workbench, outside the owning form.
          const trigger = event.currentTarget
          setContainer((trigger.form ?? trigger).parentElement)
        }}
      >
        {m.createFromTemplate}
      </ControlButton>
      {container &&
        createPortal(
          selected ? (
            <TemplateBindingsDialog
              document={selected}
              locale={locale}
              candidates={candidates}
              currentUserId={currentUserId}
              existingNames={existingNames}
              onClose={close}
              onApply={onApply}
              modelConfiguration={
                modelConfiguration && host
                  ? { ...modelConfiguration, host, ...(resource ? { environmentId } : {}) }
                  : undefined
              }
              renderConfiguration={
                resource
                  ? disabled => (
                      <TemplateProjectEnvironment
                        resource={resource}
                        locale={locale}
                        disabled={disabled}
                      />
                    )
                  : undefined
              }
            />
          ) : (
            <TemplateDialog title={m.title} closeLabel={m.close} onClose={close}>
              <CollaborationTemplatePage
                embedded
              allowPublication
                store={store}
                locale={locale}
                onUse={record => setSelected(record.document)}
              />
            </TemplateDialog>
          ),
          container
        )}
    </>
  )
}
