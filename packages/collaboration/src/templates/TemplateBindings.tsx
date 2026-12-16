import { TextField as ControlInput } from '../controls/TextField'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from '../controls/SelectParts'
import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { templateRoles } from './templateLeader'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { X } from 'lucide-react'
import type { CollaborationGroupMember } from '../types'
import type { CollaborationLocale } from '../i18n'
import type { ProjectCreateCollaborationGroupDraft } from '../project-create/types'
import type { CollaborationTemplate } from './types'
import { createTemplateBindingsDraft } from './templateBindingsDraft'
import { templateAgentId, templateModelTargets, templateRoutingResolver } from './agents'
import { TemplateModelSelection, type TemplateModelConfiguration } from './TemplateModelSelection'
import { createTemplateModelSources } from './templateModelCatalog'
import type { RunnerModelIdentity } from '../agent-form/runnerRouting'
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
      title={leader ? m.keepLeader : m.removeRole.replace('{name}', name)}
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
        return (
          <section key={group.key}>
            {leader?.kind === 'agent' && agentName === undefined && (
              <strong>
                {m.leader} · {leader.name}
              </strong>
            )}
            <label className="collaboration-template-field">
              <span>{agentName !== undefined ? m.leaderName : m.groupName}</span>
              <ControlInput
                disabled={disabled}
                data-testid={`template-group-name-${group.key}`}
                value={agentName ?? group.name}
                onChange={event => source.rename(group.key, event.target.value)}
              />
            </label>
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
            {group.roles.every(role => !!role.agentKey) &&
              !customizing[group.key] &&
              unboundRoles[group.key].size === 0 && (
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

export function TemplateBindingsDialog({
  document,
  locale,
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
    const configuration = { host, location, projectId, environmentId }
    const sources = new Map(
      (['codex', 'claude_code', 'acp'] as const).map(
        runtime => [runtime, createTemplateModelSources(runtime, configuration)] as const
      )
    )
    return {
      configuration,
      sources,
      models: new Map<string, RunnerModelIdentity>(),
    }
  }, [host, location, projectId, environmentId])
  let lastAcpTarget: string | undefined
  const targets = selection
    ? Array.from(templateModelTargets(selection.document, selection.drafts), target => {
        if (target[1].runtime === 'acp') lastAcpTarget = target[0]
        return target
      })
    : []
  const requiresDeviceModels = Boolean(lastAcpTarget)
  const configurationPanel = (requiresDeviceModels || configurationMounted) && (
    <>
      {renderConfiguration?.(busy || failed)}
      {host?.listTemplateAgentModels &&
        modelScope &&
        targets.map(([key, agent]) => (
          <TemplateModelSelection
            key={JSON.stringify([key, location, projectId, environmentId])}
            runtime={agent.runtime}
            selectionKey={key}
            agentName={agent.runtime === 'acp' ? agent.name : undefined}
            showRuntime={targets.length > 1}
            showRefresh={agent.runtime !== 'acp' || key === lastAcpTarget}
            configuration={modelScope.configuration}
            sources={modelScope.sources.get(agent.runtime)}
            locale={locale}
            disabled={busy || failed}
            onChange={model => {
              if (model) {
                modelScope.models.set(key, model)
                setError(current => (current === m.acpModelSelectionRequired ? null : current))
              } else modelScope.models.delete(key)
            }}
          />
        ))}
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
      <p className="collaboration-template-muted">{m.existingHint}</p>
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
