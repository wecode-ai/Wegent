// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useRef, useState } from 'react'
import { SearchableSelect, type SearchableSelectOption } from '../controls/SearchableSelect'
import { requestFailureMessage } from '../controls/requestFailure'
import type { CollaborationTranslate } from '../i18n'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationProject } from '../types'
import type { ProjectAgentConfigurationRecord } from './model'

export function ProjectLeaderSelect({
  agents,
  api,
  canManage,
  projectId,
  version,
  leaderId,
  onProjectChanged,
  translate,
}: {
  agents: readonly ProjectAgentConfigurationRecord[]
  api: SharedWorkspaceApi
  canManage: boolean
  projectId: string
  version: number
  leaderId?: string | null
  onProjectChanged(project: CollaborationProject): void
  translate: CollaborationTranslate
}) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const lock = useRef(false)
  const label = translate('todo.project_leader_agent', '项目负责人')
  const group = translate('todo.project_agents', '智能体')
  const empty = translate('todo.project_leader_empty', '未指定')
  const unavailable = translate('todo.unavailable_target', '处理对象不可用')
  const { options, selected } = useMemo(() => {
    const options: SearchableSelectOption[] = [
      { value: '', label: empty, testId: 'project-agent-leader-clear' },
    ]
    let selected: string | undefined
    for (const agent of agents) {
      const disabled = !agent.canUse || agent.status !== 'active'
      const name = disabled ? agent.displayName + ' · ' + unavailable : agent.displayName
      if (agent.id === leaderId) selected = name
      options.push({
        value: agent.id,
        label: name,
        group,
        disabled,
        testId: 'project-agent-leader-option-' + agent.id,
      })
    }
    if (leaderId && selected === undefined) {
      selected = unavailable
      options.push({ value: leaderId, label: unavailable, disabled: true })
    }
    return { options, selected: selected ?? empty }
  }, [agents, leaderId, empty, unavailable, group])
  const save = async (value: string) => {
    if (!canManage || lock.current || value === (leaderId ?? '')) return
    lock.current = true
    setSaving(true)
    setError('')
    try {
      const updated = await api.projects.update(projectId, {
        version,
        leaderAgentId: value || null,
      })
      onProjectChanged(updated)
    } catch (cause) {
      setError(requestFailureMessage(cause, translate('todo.save_failed', '保存失败，请重试')))
    } finally {
      lock.current = false
      setSaving(false)
    }
  }
  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-2 text-sm"
      data-testid="project-agent-leader-field"
    >
      <span className="text-text-secondary">{label}</span>
      {canManage ? (
        <SearchableSelect
          testId="project-agent-leader"
          accessibleLabel={label}
          className="w-auto max-w-full border-transparent bg-transparent"
          density="compact"
          value={leaderId ?? ''}
          options={options}
          contentClassName="w-64 max-w-[90vw]"
          disabled={saving}
          onChange={save}
          groupLimit={30}
          showAllLabel={(_, count) => translate('common.more', '更多') + ' (' + count + ')'}
          searchTestId="project-agent-leader-search"
          searchPlaceholder={translate('todo.project_find_agent', '搜索智能体')}
          emptyLabel={translate('todo.invite_no_match', '没有匹配的智能体')}
        />
      ) : (
        <span>{selected}</span>
      )}
      {saving && <span role="status">{translate('common.saving', '保存中…')}</span>}
      {error && (
        <span role="alert" className="collaboration-alert">
          {error}
        </span>
      )}
    </div>
  )
}
