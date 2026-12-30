import { TextField as ControlInput } from '../controls/TextField'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from '../controls/SelectParts'
import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { templateRoles } from './templateLeader'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { X } from 'lucide-react'
import type { CollaborationGroupMember, CollaborationProject } from '../types'
import { isLocalExternalBoard } from '../project-manage/provider'
import { platformMessages } from '../platform/platformMessages'
import type { CollaborationLocale } from '../i18n'
import type { ProjectCreateCollaborationGroupDraft } from '../project-create/types'
import type { CollaborationTemplate } from './types'
import { createTemplateBindingsDraft } from './templateBindingsDraft'
import { templateAgentId, templateModelTargets, templateRoutingResolver } from './agents'
import {
  createTemplateModelScope,
  TemplateModelFields,
  type TemplateModelConfiguration,
} from './TemplateModelSelection'
import type { TemplateRoutingResolver } from './types'
import { templateFailureMessage, templateMessages } from './messages'
import { TemplateDialog } from './TemplateDialog'
import { PartialTemplateApplyError, TemplateConfigurationError } from './apply'

export interface TemplateParticipant extends CollaborationGroupMember {
  label: string
}

export function TemplateBindings({
  document,
  locale,
  candidates,
  currentUserId,
  disabled,
  onChange,
  environmentHint,
}: {
  document: CollaborationTemplate
  locale: CollaborationLocale
  candidates: TemplateParticipant[]
  currentUserId?: number
  disabled?: boolean
  environmentHint?: string
  onChange(
    drafts: ProjectCreateCollaborationGroupDraft[] | null,
    document: CollaborationTemplate
  ): void
}) {
  const m = templateMessages[locale]
  const bindingErrorId = useId()
  const [source] = useState(() => createTemplateBindingsDraft(document, candidates, currentUserId))
  const subscribe = useCallback(
    (notify: () => void) => source.subscribe(notify, onChange, document, candidates, currentUserId),
    [source, onChange, document, candidates, currentUserId]
  )
  const { configured, bindings, unboundRoles, validation, customizing } = useSyncExternalStore(
    subscribe,
    source.getSnapshot,
    source.getSnapshot
  )
  const agents = new Map(
    configured.spec.resources.collaboration.agents?.map(agent => [
      templateAgentId(agent.key),
      agent.name,
    ])
  )
  const agentCandidates = candidates.filter(candidate => candidate.kind === 'agent')
  const removeButton = (groupKey: string, roleKey: string, name: string, leader: boolean) => (
    <ControlButton
      variant="unstyled"
      type="button"
      className="collaboration-template-choice collaboration-template-icon-button"
      data-testid={`template-remove-role-${groupKey}-${roleKey}`}
      disabled={disabled || leader}
      aria-label={leader ? m.keepLeader : m.removeRole.replace('{name}', name)}
      onClick={() => source.removeRole(groupKey, roleKey)}
    >
      <X size={16} aria-hidden="true" />
    </ControlButton>
  )
  return (
    <div className="collaboration-template-bindings" data-testid="template-bindings">
      <strong>{document.spec.displayName}</strong>
      {!!document.spec.resources.collaboration.agents?.length && (
        <p className="collaboration-template-muted" data-testid="template-agents-summary">
          <strong>
            {m.agentsCount.replace(
              '{count}',
              String(
                new Set(
                  Object.values(bindings)
                    .flatMap(roles => Object.values(roles))
                    .filter(member => member.id.startsWith('template-agent:'))
                    .map(member => member.id)
                ).size
              )
            )}
          </strong>{' '}
          {environmentHint ?? m.environmentHint}
        </p>
      )}
      {configured.spec.resources.collaboration.groups.map(group => {
        const leader = bindings[group.key]?.[group.leaderRole]
        const agentName = leader?.kind === 'agent' ? agents.get(leader.id) : undefined
        const roles = templateRoles(group)
        const showRoster =
          group.roles.every(role => !!role.agentKey) &&
          !customizing[group.key] &&
          unboundRoles[group.key].size === 0
        const inlineName = showRoster && agentName !== undefined
        const nameField = (
          <label className="collaboration-template-field">
            <span>
              {agentName !== undefined ? m.leaderName : m.groupName}
              {inlineName && (
                <span className={roles[0].name === agentName ? 'sr-only' : undefined}>
                  {' · ' + roles[0].name}
                </span>
              )}
            </span>
            <ControlInput
              disabled={disabled}
              data-testid={`template-group-name-${group.key}`}
              value={agentName ?? group.name}
              onChange={event => source.rename(group.key, event.target.value)}
            />
          </label>
        )
        return (
          <section key={group.key}>
            {leader?.kind === 'agent' && agentName === undefined && (
              <strong>
                {m.leader} · {leader.name}
              </strong>
            )}
            {!inlineName && nameField}
            {unboundRoles[group.key].size > 0 && (
              <p
                id={`${bindingErrorId}-${group.key}`}
                role="alert"
                className="collaboration-template-error"
                data-testid={`template-unbound-${group.key}`}
              >
                {m.unbound}
              </p>
            )}
            {showRoster && (
              <ul
                className="collaboration-template-agent-roster"
                data-testid={`template-roster-${group.key}`}
              >
                {roles.map(role => (
                  <li
                    key={role.key}
                    className={
                      role.key === group.leaderRole
                        ? 'collaboration-template-leader'
                        : 'collaboration-template-assistant'
                    }
                  >
                    <div className="collaboration-template-role-heading">
                      {inlineName && role.key === group.leaderRole ? (
                        nameField
                      ) : (
                        <strong>
                          {role.key === group.leaderRole ? m.leader + ' · ' : ''}
                          {role.name}
                        </strong>
                      )}
                      {removeButton(group.key, role.key, role.name, role.key === group.leaderRole)}
                    </div>
                    <span>
                      {role.key !== group.leaderRole &&
                      bindings[group.key]?.[role.key]?.name !== role.name
                        ? `${bindings[group.key]?.[role.key]?.name ?? m.choose} · `
                        : ''}
                      {role.responsibility}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <CollapsibleRoot
              open={group.roles.every(role => !!role.agentKey) ? !!customizing[group.key] : true}
              onOpenChange={open => source.customize(group.key, open)}
            >
              <CollapsibleTrigger data-testid={`template-customize-${group.key}`}>
                {m.customizeMembers}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                {(customizing[group.key] || !group.roles.every(role => !!role.agentKey)) &&
                  roles.map(role => (
                    <div
                      className={`collaboration-template-binding ${role.key === group.leaderRole ? 'collaboration-template-leader' : 'collaboration-template-assistant'}`}
                      key={role.key}
                    >
                      <div>
                        <div className="collaboration-template-role-heading">
                          <strong>
                            {role.key === group.leaderRole ? m.leader + ' · ' : ''}
                            {role.name}
                          </strong>
                          {removeButton(
                            group.key,
                            role.key,
                            role.name,
                            role.key === group.leaderRole
                          )}
                        </div>
                        <p>{role.responsibility}</p>
                      </div>
                      <label className="collaboration-template-field">
                        <span className="sr-only">{role.name}</span>
                        <SelectRoot
                          disabled={disabled}
                          value={String(
                            bindings[group.key]?.[role.key]
                              ? `${bindings[group.key][role.key].kind}:${bindings[group.key][role.key].id}`
                              : ''
                          )}
                          onValueChange={selectedValue => {
                            if (selectedValue === null) return
                            return source.assign(group.key, role.key, selectedValue)
                          }}
                        >
                          <SelectTrigger
                            data-testid={`template-role-${group.key}-${role.key}`}
                            data-value={
                              bindings[group.key]?.[role.key]
                                ? `${bindings[group.key][role.key].kind}:${bindings[group.key][role.key].id}`
                                : ''
                            }
                            aria-invalid={unboundRoles[group.key].has(role.key) || undefined}
                            aria-describedby={
                              unboundRoles[group.key].has(role.key)
                                ? `${bindingErrorId}-${group.key}`
                                : undefined
                            }
                          />
                          <SelectContent>
                            {role.agentKey && (
                              <SelectItem value={`agent:${templateAgentId(role.agentKey)}`}>
                                {m.autoCreate} · {agents.get(templateAgentId(role.agentKey))}
                              </SelectItem>
                            )}
                            <SelectItem value="">
                              {role.key === group.leaderRole && role.defaultKind !== 'human'
                                ? m.chooseLead
                                : m.choose}
                            </SelectItem>
                            {(role.key === group.leaderRole && role.defaultKind !== 'human'
                              ? agentCandidates
                              : candidates
                            ).map(candidate => (
                              <SelectItem
                                key={`${candidate.kind}:${candidate.id}`}
                                value={`${candidate.kind}:${candidate.id}`}
                              >
                                {candidate.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </SelectRoot>
                      </label>
                    </div>
                  ))}
              </CollapsiblePanel>
            </CollapsibleRoot>
          </section>
        )
      })}
      {validation.error === 'leader_executor' && (
        <p role="alert" className="collaboration-template-error">
          {m.bindError}
        </p>
      )}
      {validation.error?.includes('.name') && (
        <p role="alert" className="collaboration-template-error">
          {m.duplicateGroup}
        </p>
      )}
    </div>
  )
}

function ProjectChanges({
  project,
  document,
  locale,
}: {
  project: CollaborationProject
  document: CollaborationTemplate
  locale: CollaborationLocale
}) {
  const m = templateMessages[locale]
  const labels = platformMessages[locale]
  const { board, taskAssignment } = document.spec.resources.collaboration.project
  const location = project.project_store === 'local' ? labels.localSource : labels.cloudSource
  return (
    <div className="mb-4 grid gap-1 break-words text-sm" data-testid="template-project-changes">
      <p className="font-medium">
        {[project.name, project.project_key, project.workspace_context?.name, location]
          .filter(Boolean)
          .join(' · ')}
      </p>
      {board && (
        <p>
          {locale === 'zh-CN'
            ? `将新增看板「${board.name}」并设为项目默认看板。`
            : `This adds “${board.name}” and makes it the default project board.`}
        </p>
      )}
      {taskAssignment && (
        <p role="status" className="collaboration-template-muted">
          {isLocalExternalBoard(project)
            ? m.externalBoardDraft
            : taskAssignment.enabled
              ? m.routingSetup
              : m.routingDisabled}
        </p>
      )}
      {project.leader_agent_id && <p className="collaboration-template-muted">{m.existingHint}</p>}
    </div>
  )
}

export function TemplateBindingsDialog({
  document,
  locale,
  project,
  candidates,
  currentUserId,
  existingNames = [],
  onApply,
  onClose,
  renderConfiguration,
  modelConfiguration,
}: {
  document: CollaborationTemplate
  locale: CollaborationLocale
  project?: CollaborationProject
  candidates: TemplateParticipant[]
  currentUserId?: number
  existingNames?: string[]
  onApply(
    drafts: ProjectCreateCollaborationGroupDraft[],
    document: CollaborationTemplate,
    resolveRouting?: TemplateRoutingResolver
  ): Promise<void>
  onClose(): void
  renderConfiguration?(disabled: boolean): ReactNode
  modelConfiguration?: TemplateModelConfiguration
}) {
  const m = templateMessages[locale]
  const [selection, setSelection] = useState<{
    drafts: ProjectCreateCollaborationGroupDraft[]
    document: CollaborationTemplate
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [configurationMounted, setConfigurationMounted] = useState(false)
  const { host, location, projectId, environmentId } = modelConfiguration ?? {}
  const modelScope = useMemo(() => {
    if (!host || !location) return null
    return createTemplateModelScope({
      host,
      location,
      projectId,
      environmentId,
    })
  }, [host, location, projectId, environmentId])
  const targets = selection
    ? Array.from(templateModelTargets(selection.document, selection.drafts))
    : []
  const requiresDeviceModels = targets.some(([, agent]) => agent.runtime === 'acp')
  const configurationPanel = (requiresDeviceModels || configurationMounted) && (
    <>
      {renderConfiguration?.(busy || failed)}
      {host?.listTemplateAgentModels && modelScope && (
        <TemplateModelFields
          scope={modelScope}
          targets={targets}
          locale={locale}
          disabled={busy || failed}
          onSelected={() =>
            setError(current => (current === m.acpModelSelectionRequired ? null : current))
          }
        />
      )}
    </>
  )
  return (
    <TemplateDialog
      title={m.bindingsTitle}
      description={m.bindingsHint}
      closeLabel={m.close}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="template-bindings-cancel"
            disabled={busy}
            onClick={onClose}
          >
            {m.cancel}
          </ControlButton>
          <ControlButton
            variant="unstyled"
            type="button"
            className="collaboration-primary-button"
            data-testid="template-bindings-apply"
            disabled={!selection || busy || failed}
            onClick={async () => {
              if (!selection) return
              if (
                selection.drafts.some(
                  group => !group.name.trim() || existingNames.includes(group.name.trim())
                ) ||
                new Set(selection.drafts.map(group => group.name.trim())).size !==
                  selection.drafts.length
              ) {
                setError(m.duplicateGroup)
                return
              }
              setBusy(true)
              setError(null)
              try {
                const args = [selection.drafts, selection.document] as const
                if (modelScope) {
                  await onApply(
                    ...args,
                    templateRoutingResolver(environmentId, Object.fromEntries(modelScope.models))
                  )
                } else {
                  await onApply(...args)
                }
                onClose()
              } catch (error) {
                setFailed(error instanceof PartialTemplateApplyError)
                setError(
                  [
                    'template_model_default_unavailable',
                    'template_model_unavailable',
                    'template_model_selection_required',
                    'template_environment_unavailable',
                  ].includes(error instanceof Error ? error.message : '')
                    ? templateFailureMessage(error, locale)
                    : error instanceof TemplateConfigurationError
                      ? error.message
                      : m.failed
                )
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? m.saving : m.apply}
          </ControlButton>
        </>
      }
    >
      {project && <ProjectChanges project={project} document={document} locale={locale} />}
      <TemplateBindings
        document={document}
        locale={locale}
        environmentHint={
          host?.listTemplateAgentModels && !requiresDeviceModels ? m.selectedModelHint : undefined
        }
        disabled={busy || failed}
        candidates={candidates}
        currentUserId={currentUserId}
        onChange={(drafts, document) => setSelection(drafts ? { drafts, document } : null)}
      />
      {requiresDeviceModels ? (
        <section
          data-testid="template-runtime-configuration"
          className="collaboration-runtime-disclosure"
        >
          <p className="collaboration-runtime-hint">{m.requiredDeviceModels}</p>
          {configurationPanel}
        </section>
      ) : renderConfiguration || (host?.listTemplateAgentModels && targets.length > 0) ? (
        <CollapsibleRoot
          className="collaboration-runtime-disclosure"
          data-testid="template-runtime-configuration"
          onOpenChange={open => {
            if (open) setConfigurationMounted(true)
          }}
        >
          <CollapsibleTrigger data-testid="template-bindings-toggle">
            <span>{m.optionalRuntimeConfiguration}</span>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <p className="collaboration-runtime-hint">{m.deferredRuntimeHint}</p>
            {configurationPanel}
          </CollapsiblePanel>
        </CollapsibleRoot>
      ) : null}
      {error && (
        <p role="alert" className="collaboration-template-error">
          {error}
        </p>
      )}
    </TemplateDialog>
  )
}
