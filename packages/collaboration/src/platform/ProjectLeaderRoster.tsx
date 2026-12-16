// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { type ReactNode, useMemo, useState } from 'react'
import { ListPagination } from '../controls/ListPagination'
import { navigationMessages } from './navigationMessages'
import { Bot, UserRound } from 'lucide-react'
import { Button } from '../markdown/Button'
import type { CollaborationGroup } from '../types'
import { participantKey } from './agentTeamRoles'
import { agentMarketMessages } from './agentMarketModel'
import { agentTeamMessages } from './agentTeamMessages'
import type { GroupConfigurationModel } from './useGroupConfiguration'
import styles from './AgentTeamPanel.module.css'

type Root = {
  kind: 'agent' | 'human'
  name: string
  assignments: {
    group: CollaborationGroup
    members: CollaborationGroup['members']
    attached: boolean
  }[]
}

// Keep historical human-led assignments addressable without turning each
// assignment into a separate top-level entry in the agent directory.
function leaderDirectory({
  candidates,
  groups,
  availableGroups,
  locale,
}: Pick<GroupConfigurationModel, 'candidates' | 'groups' | 'availableGroups' | 'locale'>) {
  const copy = agentTeamMessages[locale]
  const names = new Map(candidates.map(candidate => [candidate.value, candidate.name]))
  const roots = new Map<string, Root>()
  const assistants = new Set<string>()
  const included = new Set(groups.map(group => group.id))
  for (const group of [...groups, ...availableGroups]) {
    const key = participantKey(group.leader)
    const root: Root = roots.get(key) ?? {
      kind: group.leader.kind,
      name: names.get(key) || group.leader.name || copy.unknown,
      assignments: [],
    }
    const attached = included.has(group.id)
    const members = group.members.filter(member => {
      const memberKey = participantKey(member)
      if (memberKey === key) return false
      if (attached) assistants.add(memberKey)
      return true
    })
    root.assignments.push({ group, members, attached })
    roots.set(key, root)
  }
  for (const candidate of candidates) {
    if (
      candidate.kind === 'agent' &&
      !roots.has(candidate.value) &&
      !assistants.has(candidate.value)
    ) {
      roots.set(candidate.value, {
        kind: candidate.kind,
        name: candidate.name,
        assignments: [],
      })
    }
  }
  return { roots: [...roots], names, hasAssistants: assistants.size > 0 }
}

function RosterPage<T>({
  items,
  size,
  testId,
  locale,
  children,
}: {
  items: T[]
  size: number
  testId: string
  locale: GroupConfigurationModel['locale']
  children(rows: T[]): ReactNode
}) {
  const [index, openPage] = useState(0)
  const pages = Math.ceil(items.length / size)
  const page = Math.max(0, Math.min(index, pages - 1))
  return (
    <>
      {children(items.slice(page * size, (page + 1) * size))}
      <ListPagination
        page={page}
        pages={pages}
        testId={testId}
        navigation={navigationMessages[locale]}
        openPage={openPage}
      />
    </>
  )
}

export function ProjectLeaderRoster({ model }: { model: GroupConfigurationModel }) {
  const { candidates, groups, availableGroups, locale, messages, canManage, collectionState } =
    model
  const copy = agentTeamMessages[locale]
  const { roots, names, hasAssistants } = useMemo(
    () => leaderDirectory({ candidates, groups, availableGroups, locale }),
    [candidates, groups, availableGroups, locale]
  )
  if (collectionState === 'loading' && !roots.length) return <p role="status">{copy.loading}</p>
  if (collectionState === 'error' && !roots.length) return null
  return (
    <div className={styles.panel}>
      {hasAssistants && (
        <p className="text-sm text-text-secondary">{agentMarketMessages[locale].assistantScope}</p>
      )}
      <RosterPage items={roots} size={15} testId="project-leaders" locale={locale}>
        {rows =>
          rows.map(([key, root]) => {
            const Icon = root.kind === 'agent' ? Bot : UserRound
            return (
              <section key={key} className={styles.tree} data-testid={'project-leader-' + key}>
                <div className={styles.node}>
                  <span className={styles.avatar}>
                    <Icon aria-hidden="true" />
                  </span>
                  <span className={styles.identity}>
                    <strong>{root.name}</strong>
                    <small>{root.assignments.length ? copy.lead : copy.independent}</small>
                  </span>
                  {canManage && root.kind === 'agent' && names.has(key) && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-testid={'project-leader-configure-' + key}
                      onClick={() => {
                        model.setLeader(key)
                        model.setCreateMembers([
                          {
                            kind: 'agent',
                            id: key.slice('agent:'.length),
                            responsibility: '',
                          },
                        ])
                        model.setName(root.name)
                        model.setDescription('')
                        model.setFormOpen(true)
                      }}
                    >
                      {copy.add}
                    </Button>
                  )}
                </div>
                {root.assignments.length > 0 && (
                  <RosterPage
                    items={root.assignments}
                    size={3}
                    testId={'project-assignments-' + key}
                    locale={locale}
                  >
                    {assignments => (
                      <ul>
                        {assignments.map(assignment => (
                          <Assignment
                            key={assignment.group.id}
                            assignment={assignment}
                            names={names}
                            model={model}
                          />
                        ))}
                      </ul>
                    )}
                  </RosterPage>
                )}
              </section>
            )
          })
        }
      </RosterPage>
      {!roots.length && <p className={styles.hint}>{messages.noProjectGroups}</p>}
    </div>
  )
}

function Assignment({
  assignment,
  model,
  names,
}: {
  assignment: Root['assignments'][number]
  model: GroupConfigurationModel
  names: ReadonlyMap<string, string>
}) {
  const { locale, messages, canManage } = model
  const copy = agentTeamMessages[locale]
  const { group, members: assignees, attached } = assignment
  return (
    <li>
      <div
        className={styles.node}
        data-testid={
          (attached ? 'collaboration-group-' : 'collaboration-group-available-') + group.id
        }
      >
        <div className={styles.identity}>
          <strong>{group.name}</strong>
          {group.binding_required && (
            <small role="status" data-testid={'collaboration-group-binding-needed-' + group.id}>
              {locale === 'zh-CN' ? '请重新绑定协作成员' : 'Rebind assistants'}
            </small>
          )}
          <RosterPage
            items={assignees}
            size={5}
            testId={'project-assistants-' + group.id}
            locale={locale}
          >
            {members =>
              members.map(member => {
                const id = participantKey(member)
                return (
                  <small key={id}>
                    {names.get(id) || member.name || copy.unknown}
                    {member.responsibility && ' · ' + member.responsibility}
                  </small>
                )
              })
            }
          </RosterPage>
        </div>
        {attached ? (
          <>
            <Button
              variant="ghost"
              type="button"
              size="sm"
              data-testid={'collaboration-group-manage-' + group.id}
              onClick={() => model.setSelectedGroupId(group.id)}
            >
              {messages.manageGroup}
            </Button>
            {canManage && (
              <Button
                variant="ghost"
                type="button"
                size="sm"
                data-testid={'collaboration-group-remove-' + group.id}
                onClick={() =>
                  model.setPendingRemoval({
                    group,
                    prefix: 'collaboration-group-delete',
                  })
                }
              >
                {group.owner_type === 'project'
                  ? messages.deleteProjectGroup
                  : messages.removeFromProject}
              </Button>
            )}
          </>
        ) : (
          canManage &&
          model.commands.addCollaborationGroup && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid={'collaboration-group-add-' + group.id}
              onClick={() => {
                model.setError(null)
                void model.commands
                  .addCollaborationGroup?.(group.id)
                  .catch(() => model.setError(messages.operationFailed))
              }}
            >
              {locale === 'zh-CN' ? '添加到项目' : 'Add to project'}
            </Button>
          )
        )}
      </div>
    </li>
  )
}
