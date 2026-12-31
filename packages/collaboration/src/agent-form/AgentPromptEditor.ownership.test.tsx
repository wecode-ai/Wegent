// @vitest-environment jsdom
import { act, useState } from 'react'
import { setupEditorTestRoot } from '../test/setupEditorTestRoot'
import { expect, test, vi } from 'vitest'
import { AgentPromptEditor } from './AgentPromptEditor'
import type { AgentCapabilitySkill } from './AgentCapabilitiesSelector'
import type { UnifiedAgentPluginRef } from './types'
import { createCollaborationTranslator } from '../i18n'

const translate = createCollaborationTranslator('zh-CN')
const emptyPlugins: UnifiedAgentPluginRef[] = []
const view = setupEditorTestRoot()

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
const element = (id: string) => view.container.querySelector<HTMLElement>(`[data-testid="${id}"]`)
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
  await view.render(<Harness skills={oldSkills} />)
  const editor = await type('$re')
  await vi.waitFor(() => expect(element('local-skill-option-review')).not.toBeNull())
  await view.render(<Harness skills={nextSkills} />)
  await vi.waitFor(() => expect(element('local-skill-option-respond')).not.toBeNull())
  expect(element('local-skill-option-review')).toBeNull()
  expect(element('agent-prompt')).toBe(editor)
  expect(editor.value).toBe('$re')
})

test('uses new skills when a previously closed menu is opened and keeps the prompt draft', async () => {
  const oldSkills = [{ id: 1, name: 'review' }],
    nextSkills = [{ id: 2, name: 'respond' }]
  await view.render(<Harness skills={oldSkills} />)
  const editor = element('agent-prompt')
  await view.render(<Harness skills={nextSkills} />)
  await type('$re')
  await vi.waitFor(() => expect(element('local-skill-option-respond')).not.toBeNull())
  expect(element('local-skill-option-review')).toBeNull()
  expect(element('agent-prompt')).toBe(editor)
})

test('opens the live reference picker at the prompt caret without losing the draft', async () => {
  await view.render(<Harness skills={[{ id: 1, name: 'review' }]} />)
  const editor = await type('Review')
  await act(async () => element('agent-prompt-reference')!.click())
  await vi.waitFor(() => expect(element('local-skill-option-review')).not.toBeNull())
  expect(editor.value).toBe('Review $')
  expect(document.activeElement).toBe(editor)
})
