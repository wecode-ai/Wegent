import { CollapsibleRoot, CollapsibleTrigger, CollapsiblePanel } from '../controls/Collapsible'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { memo } from 'react'
import type { CollaborationLocale } from '../i18n'
import type { CollaborationTemplate } from './types'
import { templateRoles } from './templateLeader'
import { templateMessages } from './messages'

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
  const agents = new Map(resources.agents?.map(agent => [agent.key, agent.name]))
  const target = resources.groups.find(
    group => group.key === resources.project.taskAssignment?.groupKey
  )
  const boardStages = resources.project.board?.tags
  const stages = resources.groups[0]?.stages
  const sameStages =
    resources.groups.length === 1 &&
    boardStages?.length === stages.length &&
    stages.every((stage, index) => stage.name === boardStages[index])
  const leader = target && templateRoles(target)[0]
  return (
    <div className="collaboration-template-preview" data-testid="collaboration-template-preview">
      {showDescription && document.spec.description && (
        <p className="collaboration-template-muted">{document.spec.description}</p>
      )}
      {resources.groups.map(group => (
        <section key={group.key}>
          <div className="collaboration-template-roles">
            {templateRoles(group).map(role => (
              <div
                key={role.key}
                className={
                  role.key === group.leaderRole
                    ? 'collaboration-template-leader'
                    : 'collaboration-template-assistant'
                }
              >
                <strong>
                  {role.key === group.leaderRole ? m.leader + ' · ' : ''}
                  {(role.agentKey && agents.get(role.agentKey)) || role.name}
                </strong>
                {(role.agentKey || role.defaultKind === 'agent') && (
                  <span className="collaboration-template-meta">
                    {role.agentKey
                      ? ` · ${m.autoCreate}`
                      : locale === 'zh-CN'
                        ? ' · 默认智能体'
                        : ' · Agent by default'}
                  </span>
                )}
                <p>{role.responsibility}</p>
              </div>
            ))}
          </div>
          {group.stages.length > 0 && !sameStages && (
            <>
              <h4>{m.stages}</h4>
              <ol className="collaboration-template-stages">
                {group.stages.map(stage => (
                  <li key={stage.key}>{stage.name}</li>
                ))}
              </ol>
            </>
          )}
          {(group.instructions || group.stages.length > 0) && (
            <CollapsibleRoot>
              <CollapsibleTrigger data-testid="template-preview-toggle">
                {m.instructions}
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <p>{group.instructions}</p>
                {group.stages.map(stage => (
                  <p key={stage.key}>
                    <strong>{stage.name}</strong> ·{' '}
                    {[stage.description, ...stage.deliverables, stage.acceptance]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                ))}
              </CollapsiblePanel>
            </CollapsibleRoot>
          )}
        </section>
      ))}
      <span className="collaboration-template-meta">
        {m.version} {document.spec.version}
      </span>
      {(resources.project.taskAssignment || !!boardStages?.length) && (
        <div className="collaboration-template-muted" data-testid="template-project-defaults">
          <p>
            {locale === 'zh-CN'
              ? '项目默认设置（在项目内应用时生效）'
              : 'Project defaults (applied when used in a project)'}
          </p>
          {resources.project.taskAssignment?.enabled && (
            <p>
              {locale === 'zh-CN'
                ? '配置运行环境并启用规则后，新事项交给 '
                : 'After you configure the runtime and enable the rule, new issues go to '}
              {(leader?.agentKey && agents.get(leader.agentKey)) || leader?.name}
            </p>
          )}
          {resources.project.taskAssignment && <p>{m.externalBoardDraft}</p>}
          {!!boardStages?.length && (
            <p>
              {locale === 'zh-CN' ? '阶段看板：' : 'Stage board: '}
              {boardStages.join(' → ')}
            </p>
          )}
        </div>
      )}
      {agents.size > 0 && (
        <p data-testid="template-preview-agents" className="collaboration-template-muted">
          {m.embeddedAgents}
        </p>
      )}
    </div>
  )
})
