// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createCollaborationTranslator } from '../i18n'
import type {
  SharedWorkspaceApi,
  SharedWorkspaceAutomationsApi,
  WorkspaceAutomationRun,
} from '../ports/SharedWorkspaceApi'
import type { CollaborationProject } from '../types'
import { ProjectAutomaticProcessing } from './ProjectAutomaticProcessing'

const conflict: WorkspaceAutomationRun = {
  id: 'choice',
  automationId: 'assign',
  projectId: 'local',
  issueId: 'issue-42',
  taskId: 'private-runtime-id',
  status: 'failed',
  error: 'automation_selection_required: private details',
  retryable: true,
}

function setup() {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  const listRuns = vi.fn<SharedWorkspaceAutomationsApi['listRuns']>()
  const retryRun = vi.fn<SharedWorkspaceAutomationsApi['retryRun']>()
  const api = {
    projects: {},
    agents: { list: async () => [] },
    members: { list: async () => [] },
    automations: {
      list: async (projectId: string) =>
        ['assign', 'other'].map(id => ({
          id,
          name: 'Triage',
          targetName: id,
          projectId,
          eventType: 'task.created',
        })),
      listRuns,
      retryRun,
    },
  } as unknown as SharedWorkspaceApi
  const field = (id: string) =>
    node.querySelector<HTMLButtonElement>(`[data-testid="automatic-processing-${id}"]`)
  return {
    listRuns,
    retryRun,
    field,
    click: (id: string) => act(async () => field(id)!.click()),
    render: (id: string, access_role: CollaborationProject['access_role']) => {
      const project = { id, project_store: id, access_role } as CollaborationProject
      const locale = id === 'local' ? 'zh-CN' : 'en'
      return act(async () =>
        root.render(
          <ProjectAutomaticProcessing
            api={api}
            project={project}
            agents={[]}
            members={[]}
            locale={locale}
            translate={createCollaborationTranslator(locale)}
          />
        )
      )
    },
    async dispose() {
      await act(async () => root.unmount())
      node.remove()
    },
  }
}

it('lets a manager select a single matching run on demand and refreshes its eligibility', async () => {
  const { render, field, click, listRuns, retryRun, dispose } = setup()
  const retry = Promise.withResolvers<WorkspaceAutomationRun>()
  const refresh = Promise.withResolvers<WorkspaceAutomationRun[]>()
  const queued = { ...conflict, id: 'new', status: 'queued', error: null, retryable: false }
  listRuns
    .mockResolvedValueOnce([conflict, { ...conflict, id: 'unknown', retryable: undefined }])
    .mockReturnValueOnce(refresh.promise)
  retryRun.mockReturnValueOnce(retry.promise)
  try {
    await render('local', 'Developer')
    expect(field('history-assign')).toBeNull()
    await render('local', 'Maintainer')
    expect(listRuns).not.toHaveBeenCalled()
    await click('history-assign')
    expect(listRuns).toHaveBeenCalledTimes(1)
    expect(listRuns).toHaveBeenCalledWith('local', 'assign')
    const dialog = field('history-dialog')!
    expect(dialog.textContent).toContain('issue-42')
    expect(dialog.textContent).toContain('多条规则')
    expect(dialog.textContent).not.toContain('private')
    expect(field('retry-unknown')).toBeNull()
    const choose = field('retry-choice')!
    await act(async () => {
      choose.click()
      choose.click()
    })
    expect(choose.disabled).toBe(true)
    expect(retryRun).toHaveBeenCalledTimes(1)
    expect(retryRun).toHaveBeenCalledWith('local', 'choice')
    await act(async () => retry.resolve(queued))
    expect(field('retry-choice')).toBe(choose)
    expect(choose.disabled).toBe(true)
    await click('retry-choice')
    expect(retryRun).toHaveBeenCalledTimes(1)
    await act(async () => refresh.resolve([queued, { ...conflict, retryable: false }]))
    expect(dialog.textContent).toContain('排队中')
    expect(dialog.textContent).toContain('无法再选择')
    expect(field('retry-choice')).toBeNull()
  } finally {
    await dispose()
  }
})

it('isolates late project history and never exposes server errors or retries a failed read as a write', async () => {
  const { render, field, click, listRuns, retryRun, dispose } = setup()
  const read = Promise.withResolvers<WorkspaceAutomationRun[]>()
  const cloud = {
    ...conflict,
    projectId: 'backend',
    taskTitle: 'Cloud issue',
    taskId: 'cloud-42',
    error: 'private failure',
  }
  listRuns
    .mockReturnValueOnce(read.promise)
    .mockResolvedValueOnce([cloud])
    .mockRejectedValueOnce(new Error('private history failure'))
    .mockResolvedValueOnce([{ ...cloud, taskTitle: null, retryable: false }])
  retryRun.mockRejectedValueOnce(new Error('private retry failure'))
  try {
    await render('local', 'Owner')
    await click('history-assign')
    await render('backend', 'Owner')
    expect(field('history-dialog')).toBeNull()
    await click('history-assign')
    await act(async () => read.resolve([conflict]))
    const dialog = field('history-dialog')!
    expect(dialog.textContent).toContain('Cloud issue')
    expect(dialog.textContent).not.toContain('issue-42')
    expect(dialog.textContent).not.toContain('private')
    await click('retry-choice')
    expect(dialog.textContent).not.toContain('private')
    expect(dialog.querySelector('[role="alert"]')).not.toBeNull()
    expect(field('retry-choice')).toBeNull()
    await click('history-refresh')
    expect(dialog.textContent).toContain('cloud-42')
    expect(retryRun).toHaveBeenCalledTimes(1)
    await render('backend', 'Viewer')
    expect(field('history-dialog')).toBeNull()
  } finally {
    await dispose()
  }
})

it('discards a closed rule’s late response and hides runs outside the selected scope', async () => {
  const { render, field, click, listRuns, dispose } = setup()
  const old = Promise.withResolvers<WorkspaceAutomationRun[]>()
  const other = { ...conflict, automationId: 'other', issueId: 'issue-77', id: 'valid' }
  listRuns
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce([
      other,
      conflict,
      { ...other, projectId: 'foreign', id: 'foreign', issueId: 'private issue' },
    ])
  try {
    await render('local', 'Owner')
    await click('history-assign')
    await click('history-close')
    await click('history-other')
    await act(async () => old.resolve([conflict]))
    const dialog = field('history-dialog')!
    expect(dialog.textContent).toContain('issue-77')
    expect(dialog.textContent).not.toContain('issue-42')
    expect(dialog.textContent).not.toContain('private')
    expect(field('retry-valid')).not.toBeNull()
    expect(field('retry-choice')).toBeNull()
    expect(field('retry-foreign')).toBeNull()
  } finally {
    await dispose()
  }
})
