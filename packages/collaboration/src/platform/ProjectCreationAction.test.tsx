// @vitest-environment jsdom

import { act } from 'react'
import { setupTestRoot } from '../test/setupTestRoot'
import { describe, expect, it, vi } from 'vitest'
import { ProjectCreationAction } from './ProjectCreationAction'

const messages = {
  addProject: '新建项目',
}

describe('ProjectCreationAction', () => {

  const view = setupTestRoot()

  async function renderAction(testId: string) {
    const onSelect = vi.fn()
    await act(async () => {
      view.root.render(
        <ProjectCreationAction
          className="collaboration-primary-button"
          messages={messages}
          testId={testId}
          onSelect={onSelect}
        />
      )
    })
    return { trigger: view.container.querySelector<HTMLButtonElement>('button')!, onSelect }
  }

  it.each([
    'collaboration-workspace-project-create',
    'collaboration-workspace-starter-create-project',
    'collaboration-first-project-create',
  ])('directly selects the only available action at %s', async testId => {
    const { trigger, onSelect } = await renderAction(testId)
    expect(trigger.getAttribute('aria-haspopup')).toBeNull()
    expect(trigger.querySelector('.lucide-chevron-down')).toBeNull()
    await act(async () => trigger.click())
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(trigger)
    expect(document.body.querySelector('[role="menu"]')).toBeNull()
  })
})
