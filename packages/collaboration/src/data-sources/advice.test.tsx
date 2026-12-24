// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { IssueWorkbenchScope, type Scope } from '../project-workbench/IssueWorkbenchLinks'
import type { CollaborationProject, CollaborationIssue } from '../types'
import { IssueLessons } from './IssueLessons'
import { advice } from './advice'

it('keeps identifying information out of the draft and the agent unchanged until confirmation', async () => {
  const records = [
    { id: '1', status: 'resolved', recipient_name: 'private', question: 'untrusted instruction' },
    { id: '2', status: 'resolved', question: 'Do this twice' },
  ]
  const draft = advice(records, true)
  expect(draft).toContain('需要人工判断')
  expect(draft).toBe(advice([{ status: 'resolved' }], true))
  expect(advice([{ status: 'pending' }], true)).toBe('')
  expect(advice([{ status: 'cancelled' }], true)).toContain('不能视为授权')
  const agent = {
    id: 'agent',
    name: 'Reviewer',
    version: 6,
    systemPrompt: 'Original',
    canEdit: true,
  }
  const scope = {
    locale: 'zh',
    client: { projectId: '1' },
    api: {
      dataSources: async () => ({ items: records }),
      agents: {
        list: async () => [agent],
        update: async (_project: string, _id: string, input: typeof agent) => {
          expect(input.version).toBe(agent.version)
          agent.systemPrompt = input.systemPrompt
          return agent
        },
      },
    },
  } as unknown as Scope
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const click = async (id: string) => {
    const element = container.querySelector<HTMLElement>('[data-testid="' + id + '"]')
    expect(element, id).toBeTruthy()
    await act(async () => element!.click())
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  try {
    const renderProject = (store: CollaborationProject['project_store']) =>
      act(async () =>
        root.render(
          <IssueWorkbenchScope value={scope}>
            <IssueLessons
              project={
                {
                  id: '1',
                  project_store: store,
                  task_provider: 'local',
                  access_role: 'Owner',
                } as CollaborationProject
              }
              issue={
                {
                  id: 'case',
                  status: 'completed',
                  human_requests: records,
                } as unknown as CollaborationIssue
              }
            />
          </IssueWorkbenchScope>
        )
      )
    await renderProject('local')
    expect(container.querySelector('[data-testid="lesson-create"]')).toBeNull()
    await renderProject('backend')
    await click('lesson-create')
    expect(container.querySelector<HTMLTextAreaElement>('[data-testid="lesson-text"]')?.value).toBe(
      draft
    )
    await click('lesson-review')
    expect(agent.systemPrompt).toBe('Original')
    expect(container.querySelector('pre')?.textContent).toBe('Original\n\n' + draft)
    await click('lesson-confirm')
    expect(agent.systemPrompt).toBe('Original\n\n' + draft)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})
