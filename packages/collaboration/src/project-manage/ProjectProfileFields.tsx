// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useState } from 'react'
import { TextInput, TextareaInput } from '../agent-form/AgentFormInputs'
import { Button } from '../markdown/Button'
import type { ProjectManageProject } from './types'
import { Tooltip } from '../controls/Tooltip'

type Profile = Pick<ProjectManageProject, 'name' | 'description'>

export function ProjectProfileFields({
  project,
  translate: t,
  onSave,
}: {
  project: ProjectManageProject
  translate(key: string, fallback: string): string
  onSave(patch: Partial<Profile>): Promise<unknown>
}) {
  const [draft, setDraft] = useState<Partial<Profile>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const canEdit = project.access_role === 'Owner' || project.access_role === 'Maintainer'
  const name = draft.name ?? project.name
  const description = draft.description ?? project.description ?? ''
  const changedName = name.trim() !== project.name
  const changedDescription = description !== (project.description ?? '')
  const dirty = changedName || changedDescription
  async function save() {
    if (!canEdit || saving || !dirty || !name.trim()) return
    setSaving(true)
    setError('')
    try {
      await onSave({
        ...(changedName ? { name: name.trim() } : {}),
        ...(changedDescription ? { description } : {}),
      })
      setDraft({})
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t('todo.project_save_failed', '保存项目资料失败')
      )
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className="space-y-4 pb-6">
      <header className="flex items-center justify-between gap-3">
        <h2 className="text-base font-medium">{t('todo.project_information', '项目资料')}</h2>
        {canEdit && (
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-testid="cloud-project-manage-save-profile"
            disabled={!name.trim() || !dirty || saving}
            onClick={() => void save()}
          >
            {saving ? t('common.saving', '处理中…') : t('todo.project_save_changes', '保存更改')}
          </Button>
        )}
      </header>
      <div className="grid items-start gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <TextInput
          busy={saving}
          field={{
            testId: 'cloud-project-manage-name',
            label: t('todo.project_name', '项目名称'),
            value: name,
            disabled: !canEdit,
            onChange: value => setDraft({ ...draft, name: value }),
          }}
        />
        <div className="min-w-0 space-y-1.5 text-sm text-text-secondary">
          <span>{t('todo.project_identifier', '项目标识')}</span>
          <Tooltip label={project.project_key ?? ''} onlyWhenTruncated="not-full">
            <p className="truncate py-2 text-text-primary">{project.project_key}</p>
          </Tooltip>
        </div>
      </div>
      <TextareaInput
        busy={saving}
        rows={3}
        field={{
          testId: 'cloud-project-manage-description',
          label: t('todo.project_description', '项目说明'),
          value: description,
          disabled: !canEdit,
          placeholder: t('todo.project_description_empty', '暂无说明'),
          onChange: value => setDraft({ ...draft, description: value }),
        }}
      />
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </section>
  )
}
