// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createCollaborationTranslator } from '../i18n'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationProject } from '../types'
import { EMPTY_DRAFT } from './automaticProcessing'
import { AutomaticProcessingTriggerFields } from './AutomaticProcessingTriggerFields'
import { ProjectAutomaticProcessing } from './ProjectAutomaticProcessing'

it('opens the advanced cron editor and focuses its input when validation changes', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  const scroll = vi.fn()
  const previous = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = scroll
  function Harness({ error }: { error?: string }) {
    return (
      <AutomaticProcessingTriggerFields
        draft={{ ...EMPTY_DRAFT, trigger: 'schedule' }}
        cronError={error}
        updateDraft={vi.fn()}
        selectTrigger={vi.fn()}
        locale="en"
        translate={(_key, fallback) => fallback ?? _key}
        hooks={[]}
        selectHook={vi.fn()}
        hooksLoading={false}
        hooksError=""
        hasIncomingHooks={false}
        refreshHooks={vi.fn()}
        statuses={[]}
      />
    )
  }
  try {
    await act(async () => root.render(<Harness />))
    const disclosure = node.querySelector('[data-testid="automatic-processing-cron-advanced"]')!
    const trigger = disclosure.querySelector('button')!
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await act(async () => root.render(<Harness error="Invalid cron" />))
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(disclosure.contains(document.activeElement)).toBe(true)
    expect(document.activeElement?.tagName).toBe('INPUT')
    expect(scroll).toHaveBeenCalledWith({ block: 'center', inline: 'nearest' })
    await act(async () => root.render(<Harness />))
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
  } finally {
    await act(async () => root.unmount())
    node.remove()
    HTMLElement.prototype.scrollIntoView = previous
  }
})

it('preserves schedule scope and issue filters when switching local rule triggers', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const node = document.createElement('div')
  document.body.append(node)
  const root = createRoot(node)
  const project = {
    id: 'local',
    project_store: 'local',
    access_role: 'Owner',
  } as CollaborationProject
  const rule = {
    ...EMPTY_DRAFT,
    version: 1,
    targetKind: 'human',
    targetId: '7',
    eventConfig: { executionTarget: 'existing_issue' },
  }
  const create = vi.fn()
  const update = vi.fn()
  const filters = { tags: ['review', 'proof'], priorities: ['high'], sources: ['wework'] }
  const api = {
    projects: {},
    agents: { list: async () => [] },
    members: { list: async () => [{ user_id: 7, user_name: 'Sam' }] },
    automations: {
      create,
      update,
      list: async () => [
        { ...rule, id: 'legacy', triggerType: 'schedule', eventType: null },
        {
          ...rule,
          id: 'scheduled-draft',
          triggerType: 'schedule',
          eventType: null,
          eventConfig: { executionTarget: 'create_issue' },
          enabled: false,
        },
        {
          ...rule,
          id: 'event',
          triggerType: 'event',
          eventType: 'task.created',
          cronExpression: null,
        },
        {
          ...rule,
          id: 'draft',
          triggerType: 'event',
          eventType: 'task.tag_added',
          eventConfig: filters,
          enabled: false,
        },
      ],
    },
  } as unknown as SharedWorkspaceApi
  const field = (id: string) =>
    node.querySelector<HTMLElement>(`[data-testid="automatic-processing-${id}"]`)!
  const click = (id: string) => act(async () => field(id).click())
  const show = (current: CollaborationProject) =>
    act(async () =>
      root.render(
        <ProjectAutomaticProcessing
          api={api}
          project={current}
          agents={[]}
          members={[]}
          locale="en"
          translate={createCollaborationTranslator('en')}
        />
      )
    )
  try {
    await show(project)
    const schedule = {
      triggerType: 'schedule',
      eventType: null,
      eventConfig: { execution_target: 'create_issue' },
    }
    await click('create')
    await click('trigger-schedule')
    expect(field('preview').textContent).toContain('one new issue')
    await click('save')
    expect(create.mock.calls[0][1]).toMatchObject(schedule)
    await click('edit-event')
    await click('trigger-schedule')
    await click('save')
    expect(update.mock.calls[0][2]).toMatchObject(schedule)
    await click('edit-legacy')
    expect(field('preview').textContent).toContain('every issue')
    expect(field('prompt')).toBeNull()
    await click('save')
    expect(update.mock.calls[1][2]).not.toHaveProperty('eventConfig')

    await show({ ...project, task_provider: 'github' })
    await click('enabled-draft')
    expect(update).toHaveBeenCalledTimes(2)
    await click('edit-draft')
    await click('trigger-created')
    expect(field('preview').textContent).toContain('disabled drafts')
    await click('enabled')
    await click('save')
    expect(update).toHaveBeenCalledTimes(2)
    await click('enabled')
    await click('save')
    expect(update.mock.calls[2][2]).toMatchObject({
      enabled: false,
      eventType: 'task.created',
      eventConfig: { ...filters, executionTarget: 'existing_issue' },
    })
    await click('enabled-scheduled-draft')
    expect(update).toHaveBeenCalledTimes(3)
    await click('create')
    await click('trigger-schedule')
    expect(field('preview').textContent).toContain('disabled drafts')
    expect(field('preview').textContent).not.toContain('one new issue')
    await click('save')
    expect(create).toHaveBeenCalledTimes(1)
    await click('enabled')
    await click('save')
    expect(create.mock.calls[1][1]).toMatchObject({ ...schedule, enabled: false })
    await click('edit-legacy')
    expect(field('preview').textContent).toContain('every issue')
    await click('save')
    expect(update.mock.calls[3][2]).not.toHaveProperty('eventConfig')
    await show({ ...project, project_store: 'backend', task_provider: 'github' })
    await click('enabled-draft')
    expect(update).toHaveBeenLastCalledWith(project.id, 'draft', { enabled: true, version: 1 })
    await show({ ...project, project_store: 'backend', task_provider: 'local' })
    await click('create')
    await click('trigger-created')
    const tag = field('tag')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        tag,
        ' review '
      )
      tag.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(field('preview').textContent).toContain('review')
    await click('save')
    expect(create.mock.calls.at(-1)![1]).toMatchObject({
      eventType: 'task.created',
      eventConfig: { executionTarget: 'existing_issue', tags: ['review'] },
    })
  } finally {
    await act(async () => root.unmount())
    node.remove()
  }
})
