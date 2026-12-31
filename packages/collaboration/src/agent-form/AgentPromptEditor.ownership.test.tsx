// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AgentResourceCreator } from './AgentResourceCreator'
import { AgentStudioContext } from './AgentManagementPage'
import { AgentPromptEditor } from './AgentPromptEditor'
import type { AgentCapabilitySkill } from './AgentCapabilitiesSelector'
import type { UnifiedAgentPluginRef } from './types'
import { createCollaborationTranslator } from '../i18n'

const translate = createCollaborationTranslator('zh-CN')
const emptyPlugins: UnifiedAgentPluginRef[] = []
let root: Root
let container: HTMLDivElement
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => [],
  })
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => new DOMRect(),
  })
  vi.stubGlobal('requestAnimationFrame', () => 0)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})
function Harness({
  skills,
  plugins = emptyPlugins,
}: {
  skills: AgentCapabilitySkill[]
  plugins?: UnifiedAgentPluginRef[]
}) {
  const [value, onChange] = useState('')
  return (
    <AgentPromptEditor
      busy={false}
      field={{ value, onChange, label: 'Prompt', testId: 'agent-prompt' }}
      reference={{ label: 'Reference', hint: 'Type $' }}
      skills={skills}
      plugins={plugins}
      translate={translate}
    />
  )
}
const element = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)
async function type(value: string) {
  const editor = element('agent-prompt') as HTMLElement & { value: string }
  await act(async () => {
    editor.focus()
    editor.value = value
    editor.dispatchEvent(new KeyboardEvent('keyup', { key: value.at(-1), bubbles: true }))
  })
  return editor
}

test('updates an open skill catalog without broadcasting events or remounting the prompt', async () => {
  const oldSkills = [{ id: 1, name: 'review' }],
    nextSkills = [{ id: 2, name: 'respond' }]
  await act(async () => root.render(<Harness skills={oldSkills} />))
  const editor = await type('$re')
  await vi.waitFor(() => expect(element('local-skill-option-review')).not.toBeNull())
  await act(async () => root.render(<Harness skills={nextSkills} />))
  await vi.waitFor(() => expect(element('local-skill-option-respond')).not.toBeNull())
  expect(element('local-skill-option-review')).toBeNull()
  expect(element('agent-prompt')).toBe(editor)
  expect(editor.value).toBe('$re')
})

test('uses new skills when a previously closed menu is opened and keeps the prompt draft', async () => {
  const oldSkills = [{ id: 1, name: 'review' }],
    nextSkills = [{ id: 2, name: 'respond' }]
  await act(async () => root.render(<Harness skills={oldSkills} />))
  const editor = element('agent-prompt')
  await act(async () => root.render(<Harness skills={nextSkills} />))
  await type('$re')
  await vi.waitFor(() => expect(element('local-skill-option-respond')).not.toBeNull())
  expect(element('local-skill-option-review')).toBeNull()
  expect(element('agent-prompt')).toBe(editor)
})

test('opens the live reference picker at the prompt caret without losing the draft', async () => {
  await act(async () => root.render(<Harness skills={[{ id: 1, name: 'review' }]} />))
  const editor = await type('Review')
  await act(async () => element('agent-prompt-reference')!.click())
  await vi.waitFor(() => expect(element('local-skill-option-review')).not.toBeNull())
  expect(editor.value).toBe('Review $')
  expect(document.activeElement).toBe(editor)
})

test('protects the imported draft when another assistant is selected and replacement is cancelled', async () => {
  const created: string[] = []
  let available = true
  const load = vi.fn(async () =>
    ['First', 'Second'].map(name => ({
      name,
      id: name,
      read: async () => {
        if (!available) throw Error('Access revoked')
        return { name, prompt: name + ' instructions' }
      },
    }))
  )
  const listSkills = vi.fn(async () => [])
  const click = async (id: string) => {
    const button = document.querySelector<HTMLElement>('[data-testid="' + id + '"]')
    expect(button, id).toBeTruthy()
    await act(async () => button!.click())
  }
  await act(async () =>
    root.render(
      <AgentStudioContext.Provider
        value={{
          locale: 'zh-CN',
          tab: 'basics',
          select: vi.fn(),
          creating: true,
          maintainer: 'User',
          dirtyAccess: false,
          savingAccess: false,
        }}
      >
        <AgentResourceCreator
          api={{
            listSkills,
            createAgent: async spec => {
              created.push(spec.systemPrompt)
              return { id: 1, name: spec.name }
            },
          }}
          loadAssistants={load}
          language="zh-CN"
          translate={translate}
          prefix="test"
          formatError={String}
          namespace="default"
          workspaceName="User"
          onClose={vi.fn()}
          onCreated={vi.fn()}
        />
      </AgentStudioContext.Provider>
    )
  )
  expect(load).not.toHaveBeenCalled()
  await click('agent-template-open')
  await click('agent-template-select-option-First')
  expect((element('test-display-name') as HTMLInputElement).value).toBe('First')
  await click('agent-template-open')
  await click('agent-template-select-option-Second')
  await click('agent-template-cancel')
  available = false
  await click('test-resource-create')
  expect(created).toEqual([])
  expect((element('test-display-name') as HTMLInputElement).value).toBe('First')
  available = true
  await click('test-resource-create')
  expect(created).toEqual(['First instructions'])
  expect(listSkills).not.toHaveBeenCalled()
})
