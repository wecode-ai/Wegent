// @vitest-environment jsdom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProjectCreationAction } from './ProjectCreationAction'

const messages = {
  addProject: '新建项目',
}

describe('ProjectCreationAction', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  async function renderAction(testId: string) {
    const onSelect = vi.fn()
    await act(async () => {
      root.render(
        <ProjectCreationAction
          className="collaboration-primary-button"
          messages={messages}
          testId={testId}
          onSelect={onSelect}
        />
      )
    })
    return { trigger: container.querySelector<HTMLButtonElement>('button')!, onSelect }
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
