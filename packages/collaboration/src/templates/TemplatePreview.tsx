// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { memo } from 'react'
import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
import { createCollaborationTranslator, type CollaborationLocale } from '../i18n'
import { templateMessages } from './messages'
import { templateRoles } from './templateLeader'
import type { CollaborationTemplate, TemplateGroup, TemplateRole, TemplateAgent } from './types'

type Resources = CollaborationTemplate['spec']['resources']['collaboration']

function ProjectDefaults({
  resources,
  locale,
}: {
  resources: Resources
  locale: CollaborationLocale
}) {
  const m = templateMessages[locale]
  const t = createCollaborationTranslator(locale)
  const { project, groups } = resources
  const { taskAssignment: rule, board } = project
  const target = groups.find(group => group.key === rule?.groupKey)
  const lead = target?.roles.find(role => role.key === target.leaderRole)
  const alternatives = new Intl.ListFormat(locale, { type: 'disjunction' })
  const filters = [
    { label: t('todo.tags'), values: rule?.tags },
    {
      label: t('todo.issue_priority'),
      values: rule?.priorities?.map(value => t('todo.priority_' + value, value)),
    },
    { label: m.source, values: rule?.sources },
  ].flatMap(({ label, values }) => (values?.length ? [{ label, values }] : []))
  const sameStages =
    groups.length === 1 &&
    board?.tags.length === groups[0].stages.length &&
    groups[0].stages.every((stage, index) => stage.name === board.tags[index])
  return (
    <div className="grid gap-1 border-b border-border pb-3" data-testid="template-project-defaults">
      {rule && target && lead ? (
        <>
          <p className="font-medium" data-testid="template-preview-routing">
            {filters.length ? m.matchingIssues : m.newIssues} → {target.name} · {lead.name}
          </p>
          {filters.map(({ label, values }) => (
            <p key={label} className="text-sm">
              <span className="mr-2 text-text-secondary">{label}</span>
              {alternatives.format(values)}
            </p>
          ))}
          <p className="collaboration-template-meta">
            {rule.enabled ? m.routingSetup : m.routingDisabled}
          </p>
          {rule.enabled && <p className="collaboration-template-meta">{m.externalBoardDraft}</p>}
        </>
      ) : (
        <p className="collaboration-template-muted">{m.noRouting}</p>
      )}
      {board && (
        <p className="collaboration-template-meta">
          {m.defaultBoard} · {board.name}
          {!sameStages && ' · ' + board.tags.join(' → ')}
        </p>
      )}
    </div>
  )
}

function WorkflowStages({ group, locale }: { group: TemplateGroup; locale: CollaborationLocale }) {
  const m = templateMessages[locale]
  const owners = new Map(group.roles.map(role => [role.key, role.name]))
  return (
    <ol className="collaboration-template-stages" aria-label={m.stages}>
      {group.stages.map(stage => (
        <li key={stage.key} data-testid={`template-stage-${group.key}:${stage.key}`}>
          <div className="collaboration-template-step">
            <div>
              <strong className="font-medium">{stage.name}</strong>
              <span className="ml-2 text-sm text-text-secondary">
                <span className="sr-only">{m.stageOwner} </span>
                {stage.ownerRole ? owners.get(stage.ownerRole) : m.unassignedRole}
              </span>
            </div>
            <div className="grid gap-1 whitespace-pre-line text-sm">
              {stage.description && <p>{stage.description}</p>}
              {stage.deliverables.length > 0 && (
                <p>
                  <span className="mr-2 text-text-secondary">{m.deliverables}</span>
                  {stage.deliverables.join(' · ')}
                </p>
              )}
              {stage.acceptance && (
                <p>
                  <span className="mr-2 text-text-secondary">{m.acceptance}</span>
                  {stage.acceptance}
                </p>
              )}
            </div>
          </div>
        </li>
      ))}
    </ol>
  )
}

function WorkflowRole({
  role,
  lead,
  agent,
  locale,
}: {
  role: TemplateRole
  lead: boolean
  agent?: TemplateAgent
  locale: CollaborationLocale
}) {
  const m = templateMessages[locale]
  const details = [
    agent && agent.name !== role.name && agent.name,
    agent
      ? m.createAgent
      : role.defaultKind === 'agent'
        ? m.defaultAgent
        : role.defaultKind === 'human' && m.defaultHuman,
    agent?.executionMode === 'manual_approval' && m.approvalRequired,
  ].filter(Boolean)
  return (
    <div className={lead ? 'collaboration-template-leader' : 'collaboration-template-assistant'}>
      <strong>
        {lead ? m.leader + ' · ' : ''}
        {role.name}
      </strong>
      {details.length > 0 && (
        <span className="collaboration-template-meta"> · {details.join(' · ')}</span>
      )}
      {role.responsibility && <p>{role.responsibility}</p>}
    </div>
  )
}

export const TemplatePreview = memo(function TemplatePreview({
  document,
  locale,
  showDescription = true,
}: {
  document: CollaborationTemplate
  locale: CollaborationLocale
  showDescription?: boolean
}) {
  const m = templateMessages[locale]
  const resources = document.spec.resources.collaboration
  const agents = new Map(resources.agents?.map(agent => [agent.key, agent]))
  const RolesHeading = resources.groups.length > 1 ? 'h4' : 'h3'
  return (
    <div className="collaboration-template-preview" data-testid="collaboration-template-preview">
      {showDescription && document.spec.description && (
        <p className="collaboration-template-muted">{document.spec.description}</p>
      )}
      <ProjectDefaults resources={resources} locale={locale} />
      {resources.groups.map(group => (
        <section key={group.key} aria-label={group.name}>
          {resources.groups.length > 1 && <h3>{group.name}</h3>}
          {group.stages.length > 0 && <WorkflowStages group={group} locale={locale} />}
          <RolesHeading>{m.roles}</RolesHeading>
          <div className="collaboration-template-roles">
            {templateRoles(group).map(role => (
              <WorkflowRole
                key={role.key}
                role={role}
                lead={role.key === group.leaderRole}
                agent={role.agentKey ? agents.get(role.agentKey) : undefined}
                locale={locale}
              />
            ))}
          </div>
          {group.instructions && (
            <CollapsibleRoot>
              <CollapsibleTrigger data-testid="template-preview-toggle">
                {m.instructions}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <p className="whitespace-pre-line">{group.instructions}</p>
              </CollapsiblePanel>
            </CollapsibleRoot>
          )}
        </section>
      ))}
      {agents.size > 0 && (
        <p data-testid="template-preview-agents" className="collaboration-template-muted">
          {m.embeddedAgents}
        </p>
      )}
      <span className="collaboration-template-meta">
        {m.version} {document.spec.version}
      </span>
    </div>
  )
})
