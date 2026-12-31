// @vitest-environment jsdom
import { createComposerCloudMentionSource } from './composerMentionCandidates'
import { act, createRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ComposerAutocompleteInput } from './ComposerAutocompleteInput'
import { createComposerExecutionMentionCatalog } from './composerExecutionMentions'
import { parseComposerReferences } from './composerReference'
import type { ComposerAutocompleteInputProps } from './composerAutocompleteInputTypes'
import type { ComposerInputHandle } from './composerInputTypes'
import { createCollaborationTranslator } from '../i18n'
import { ConversationTranslationProvider } from '../conversation/ConversationTranslation'
import { Package } from 'lucide-react'
import { ComposerPredictionContext, ComposerPredictionPendingContext } from './ComposerPredictionContext'

const translate = createCollaborationTranslator('zh-CN')
const gmail = {
  name: 'gmail',
  path: '/skills/gmail/SKILL.md',
  source: 'codex',
  description: 'Email',
}
const listSkills = async () => [gmail]

describe('shared autocomplete controller in a browser host', () => {
  let root: Root
  let container: HTMLDivElement
  const input = createRef<ComposerInputHandle>()
  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    // jsdom has no text-range geometry; ProseMirror reads it when restoring selection.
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
  const element = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!
  function Harness(props: Partial<ComposerAutocompleteInputProps>) {
    const [value, onChange] = useState('')
    return (
      <ConversationTranslationProvider translate={translate}>
        <ComposerAutocompleteInput
          ref={input}
          value={value}
          onChange={onChange}
          onSubmit={vi.fn()}
          canSend={false}
          placeholder="Reply"
          testId="editor"
          rows={2}
          textareaRef={createRef()}
          className=""
          translate={translate}
          {...props}
        />
      </ConversationTranslationProvider>
    )
  }
  async function mount(props: Partial<ComposerAutocompleteInputProps> = {}) {
    await act(async () => root.render(<Harness {...props} />))
  }

  it.each([false, true])(
    'routes native Escape only when the composer has not handled it (handled=%s)',
    async handled => {
      const onKeyDown = vi.fn(() => handled)
      await mount({ onKeyDown })
      const listener = vi.fn()
      document.addEventListener('keydown', listener)
      try {
        const event = new KeyboardEvent('keydown', {
          key: 'Escape',
          keyCode: 27,
          bubbles: true,
          cancelable: true,
        })
        act(() => element('editor').dispatchEvent(event))
        expect(onKeyDown).toHaveBeenCalledOnce()
        expect(event.defaultPrevented).toBe(handled)
        expect(listener).toHaveBeenCalledTimes(handled ? 0 : 1)
      } finally {
        document.removeEventListener('keydown', listener)
      }
    }
  )

  it.each([
    ['$gmail', 'local-skill-autocomplete'],
    ['/gmail', 'slash-command-menu'],
  ])('keeps %s closed after native Escape without dismissing the host', async (draft, menu) => {
    await mount({ onListLocalSkills: listSkills })
    await type(draft)
    expect(element(menu)).not.toBeNull()
    const listener = vi.fn()
    document.addEventListener('keydown', listener)
    try {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        keyCode: 27,
        bubbles: true,
        cancelable: true,
      })
      await act(async () => {
        element('editor').dispatchEvent(event)
      })
      expect(element(menu)).toBeNull()
      expect(event.defaultPrevented).toBe(true)
      expect(listener).not.toHaveBeenCalled()
      await act(async () => {
        element('editor').dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }))
      })
      expect(element(menu)).toBeNull()
      expect(input.current!.getValue()).toBe(draft)
    } finally {
      document.removeEventListener('keydown', listener)
    }
  })

  it('accepts a suggestion into the draft by clicking its visible keyboard hint', async () => {
    const accepted = vi.fn()
    const submitted = vi.fn()
    await act(async () => root.render(
      <ComposerPredictionContext.Provider value={{ text: '请继续', acceptLabel: '接受建议', onAccept: accepted }}>
        <Harness onSubmit={submitted} />
      </ComposerPredictionContext.Provider>
    ))
    expect(element('editor-prediction-accept').textContent).toContain('Tab')
    act(() => element('editor-prediction-accept').click())
    expect(accepted).toHaveBeenCalledTimes(1)
    expect(submitted).not.toHaveBeenCalled()
    expect(element('editor').textContent).toContain('请继续')
    expect(container.querySelector('[data-testid="editor-prediction-accept"]')).toBeNull()
  })

  it('hides the pending status immediately while the parent draft is still debounced', async () => {
    await act(async () => root.render(
      <ComposerPredictionPendingContext.Provider value="正在生成建议…">
        <Harness value="" onChange={vi.fn()} />
      </ComposerPredictionPendingContext.Provider>
    ))
    expect(element('editor-prediction-pending')).not.toBeNull()
    act(() => input.current?.setValue('自己的草稿'))
    expect(container.querySelector('[data-testid="editor-prediction-pending"]')).toBeNull()
  })

  it('places prediction status in the toolbar without adding an editor row', async () => {
    const toolbar = document.createElement('div')
    document.body.append(toolbar)
    try {
      await act(async () => root.render(
        <ComposerPredictionPendingContext.Provider value="正在生成建议…">
          <Harness predictionStatusTarget={toolbar} />
        </ComposerPredictionPendingContext.Provider>
      ))
      expect(container.querySelector('[data-testid="editor-prediction-pending"]')).toBeNull()
      expect(toolbar.querySelector('[data-testid="editor-prediction-pending"]')).not.toBeNull()
      act(() => input.current?.setValue('自己的草稿'))
      expect(toolbar.childElementCount).toBe(0)
    } finally {
      toolbar.remove()
    }
  })
  async function type(value: string) {
    await act(async () => {
      input.current!.setValue(value)
      input.current!.focus()
      element('editor').dispatchEvent(
        new KeyboardEvent('keyup', { key: value.at(-1), bubbles: true })
      )
    })
  }
  async function click(id: string) {
    expect(element(id)).not.toBeNull()
    await act(async () => element(id).click())
  }
  const cloudCandidate = (id: string) => ({
    kind: 'cloud' as const,
    key: id,
    title: 'Release',
    reference: `[$Release](cloud://projects/${id}/files/release)`,
    testId: id,
    enabled: true,
    metaLabel: '云空间',
    searchAliases: [],
  })
  it('keeps conversation results available while a project search fails and recovers', async () => {
    const reference = '[$Release notes](wework-conversation://release-notes)'
    const getConversationMentionCandidates = vi.fn(() => [
      {
        kind: 'conversation' as const,
        key: 'release-notes',
        title: 'Release notes',
        reference,
        testId: 'release-notes',
        enabled: true,
        searchAliases: [],
        conversation: {},
      },
    ])
    let fail!: (error: Error) => void
    const pending = new Promise<never[]>((_, reject) => {
      fail = reject
    })
    const load = vi.fn(async () => [cloudCandidate('issue')]).mockReturnValueOnce(pending)
    const plan = cloudCandidate('plan')
    const listFiles = vi.fn(async () => [plan])
    const cloudMentionSource = createComposerCloudMentionSource('project', () => ({
      lists: [load, listFiles],
    }))
    await mount({ getConversationMentionCandidates, cloudMentionSource })
    await type('Draft')
    expect(getConversationMentionCandidates).not.toHaveBeenCalled()

    await type('@')
    expect(getConversationMentionCandidates).toHaveBeenCalledOnce()
    await type('@release')
    expect(getConversationMentionCandidates).toHaveBeenCalledOnce()
    const result = 'conversation-reference-option-release-notes'
    expect(element(result)).not.toBeNull()
    expect(element('cloud-reference-option-plan')).not.toBeNull()
    expect(element('local-skill-autocomplete').textContent).toContain('正在搜索')
    await act(async () => fail(new Error('offline')))
    expect(element(result)).not.toBeNull()
    expect(element('local-skill-load-error')?.textContent).toContain('部分搜索结果未能加载')
    expect(element('local-skill-load-error')?.textContent).toContain('重试')
    await act(async () => {
      element('editor').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })
      )
    })
    expect(element('cloud-reference-option-plan').getAttribute('aria-selected')).toBe('true')
    await click('local-skill-load-error')
    expect(cloudMentionSource.getSnapshot()).toMatchObject({ loading: false, failed: false })
    expect(listFiles).toHaveBeenCalledOnce()
    expect(element('cloud-reference-option-issue')).not.toBeNull()
    expect(element('local-skill-load-error')).toBeNull()
    expect(input.current?.getValue()).toBe('@release')
    await act(async () => {
      element('editor').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    expect(input.current?.getValue()).toContain(plan.reference)
    await type('@release')
    await click(result)
    expect(input.current?.getValue()).toContain(reference)
  })
  it('loads project references on demand and ignores late results after switching projects', async () => {
    const current = cloudCandidate('current')
    let finish!: (items: (typeof current)[]) => void
    const pending = new Promise<(typeof current)[]>(resolve => {
      finish = resolve
    })
    const load = vi.fn(() => pending)
    const previous = createComposerCloudMentionSource('previous', () => ({ lists: [load] }))
    const onSubmit = vi.fn()
    await mount({ cloudMentionSource: previous, canSend: true, onSubmit })
    await type('Draft')
    await type('@')
    expect(load).not.toHaveBeenCalled()
    await type('@release')
    expect(load).toHaveBeenCalledOnce()
    expect(previous.getSnapshot().loading).toBe(true)
    await act(async () => {
      element('editor').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onSubmit).toHaveBeenCalledOnce()
    expect(onSubmit.mock.calls[0][0]).toBe('@release')

    await mount({
      cloudMentionSource: createComposerCloudMentionSource('current', () => ({
        lists: [async () => [current]],
      })),
    })
    await act(async () => finish([cloudCandidate('previous')]))
    expect(element('cloud-reference-option-previous')).toBeNull()
    await click('cloud-reference-option-current')
    expect(input.current?.getValue()).toContain(current.reference)
  })
  it('restores the parent query after browsing a device without changing the draft', async () => {
    const local = {
      id: 'mac',
      name: 'MacBook',
      status: 'online',
      type: 'app',
    } as const
    const remote = {
      id: 'cloud',
      name: 'Cloud Dev',
      status: 'online',
      type: 'cloud',
    } as const
    const loadProjects = vi.fn(() => [
      {
        id: 'mac-wegent',
        projectKey: 'mac/workspaces/wegent',
        name: 'Wegent',
        device: local,
      },
      {
        id: 'cloud-wegent',
        projectKey: 'cloud/workspaces/wegent',
        name: 'Wegent',
        device: remote,
      },
    ])
    const getExecutionMentionCatalog = vi.fn(() =>
      createComposerExecutionMentionCatalog([local, remote], loadProjects)
    )
    await mount({ getExecutionMentionCatalog })
    await type('先检查')
    expect(getExecutionMentionCatalog).not.toHaveBeenCalled()
    await type('@')
    const executionOptions = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>('[data-testid^="mention-execution-"]'),
        option => option.dataset.testid
      )
    expect(executionOptions()).toEqual(['mention-execution-projects', 'mention-execution-devices'])
    await type('先检查 @Cloud')
    expect(executionOptions()).toEqual(['mention-execution-projects', 'mention-execution-devices'])
    expect(getExecutionMentionCatalog).not.toHaveBeenCalled()
    await click('mention-execution-devices')
    expect(getExecutionMentionCatalog).toHaveBeenCalledOnce()
    expect(loadProjects).not.toHaveBeenCalled()
    await click('mention-execution-cloud')
    expect(loadProjects).toHaveBeenCalledOnce()
    expect(input.current?.getValue()).toBe('先检查 @')
    expect(element('mention-execution-cloud-wegent')).not.toBeNull()
    expect(element('mention-execution-mac-wegent')).toBeNull()
    await act(async () =>
      element('editor').dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        })
      )
    )
    expect(input.current?.getValue()).toBe('先检查 @')
    await click('mention-execution-back')
    expect(input.current?.getValue()).toBe('先检查 @Cloud')
    await click('mention-execution-devices')
    await click('mention-execution-cloud')
    await click('mention-execution-use-device')
    const deviceChip = container.querySelector('[data-composer-reference-kind="device"]')
    expect(deviceChip?.textContent).toBe('Cloud Dev')
    expect(deviceChip?.getAttribute('contenteditable')).toBe('false')
    expect(input.current?.getValue()).toBe(
      `先检查 [$Cloud Dev](wework-device://${encodeURIComponent('{"deviceId":"cloud"}')}) `
    )
    expect(getExecutionMentionCatalog).toHaveBeenCalledOnce()

    await type('@')
    expect(getExecutionMentionCatalog).toHaveBeenCalledOnce()
    await click('mention-execution-projects')
    expect(getExecutionMentionCatalog).toHaveBeenCalledTimes(2)
    await click('mention-execution-cloud-wegent')
    const draft = input.current!.getValue()
    const projectReference = parseComposerReferences(draft)[0]
    expect(projectReference?.label).toBe('$Wegent · Cloud Dev')
    expect(
      JSON.parse(decodeURIComponent(projectReference.href.slice('wework-project://'.length)))
    ).toEqual({ deviceId: 'cloud', projectKey: 'cloud/workspaces/wegent' })
    expect(container.querySelector('[data-composer-reference-kind="project"]')?.textContent).toBe(
      'Wegent · Cloud Dev'
    )

    await act(async () => input.current!.setValue(draft.trimEnd()))
    expect(container.querySelector('[data-composer-reference-kind="project"]')).not.toBeNull()
    await act(async () =>
      element('editor').dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Backspace',
          bubbles: true,
          cancelable: true,
        })
      )
    )
    expect(input.current!.getValue()).toBe('')
  })
  it('keeps restored plain-text mentions closed until the user edits the draft', async () => {
    const draft = '在指定的钉钉群里，有人 @我时根据已知信息简短回复。'
    await mount({ value: draft, onListLocalSkills: listSkills })
    act(() => input.current!.focus())
    expect(container.querySelector('[data-testid="local-skill-autocomplete"]')).toBeNull()
    act(() => {
      input.current!.setValue('请处理有人 @我时需要回复的问题。')
      input.current!.focus()
    })
    expect(container.querySelector('[data-testid="local-skill-autocomplete"]')).toBeNull()
    await type('@')
    expect(container.querySelector('[data-testid="local-skill-autocomplete"]')).not.toBeNull()
  })
  it('restricts Issue autocomplete to members and Issues and treats slash as plain text', async () => {
    const plan = vi.fn()
    await mount({
      mentionScope: 'external',
      onListLocalSkills: listSkills,
      onSetPlanMode: plan,
      externalMentionCandidates: [
        {
          id: 'u1',
          type: 'user',
          title: 'Alice',
          metaLabel: 'Member',
          reference: '[$@Alice](wework-member://p/1)',
          testId: 'member-alice',
        },
        {
          id: 'a1',
          type: 'agent',
          title: 'Engineer',
          metaLabel: 'Agent',
          reference: '[$@Engineer](wework-agent://p/a1)',
          testId: 'agent-engineer',
        },
        {
          id: 'g1',
          type: 'group',
          title: 'Delivery',
          metaLabel: 'Team',
          reference: '[$@Delivery](wework-group://p/g1)',
          testId: 'group-delivery',
        },
        {
          id: 'i1',
          type: 'issue',
          title: '#1 Fix login',
          metaLabel: 'Issue',
          reference: '[$#1 Fix login](wework-issue://p/i1)',
          testId: 'issue-login',
        },
      ],
    })
    await type('@')
    expect(element('member-alice')).not.toBeNull()
    expect(element('agent-engineer')).not.toBeNull()
    expect(element('group-delivery')).not.toBeNull()
    expect(element('issue-login')).toBeNull()
    expect(container.textContent).not.toContain('文件和文件夹')
    expect(container.textContent).not.toContain('计划模式')
    expect(container.textContent).not.toContain('Gmail')
    await type('#login')
    expect(element('agent-engineer')).toBeNull()
    expect(element('group-delivery')).toBeNull()
    expect(element('member-alice')).toBeNull()
    await click('issue-login')
    expect(input.current!.getValue()).toContain('wework-issue://p/i1')
    await type('/plan')
    expect(container.querySelector('[data-testid^="slash-command-option-"]')).toBeNull()
    expect(input.current!.getValue()).toBe('/plan')
    expect(plan).not.toHaveBeenCalled()
  })
  it('keeps a newer Issue picker open when the member selection frame runs late', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    await mount({
      mentionScope: 'external',
      externalMentionCandidates: [
        {
          id: 'u1',
          type: 'user',
          title: 'Alice',
          reference: '[$@Alice](wework-member://p/1)',
          testId: 'member-alice',
        },
        {
          id: 'i1',
          type: 'issue',
          title: '#1 Fix login',
          reference: '[$#1 Fix login](wework-issue://p/i1)',
          testId: 'issue-login',
        },
      ],
    })
    await act(async () => input.current!.insertReference('@'))
    await click('member-alice')
    await act(async () => input.current!.insertReference('#'))
    expect(element('issue-login')).not.toBeNull()

    await act(async () => {
      for (const frame of frames.splice(0)) frame(0)
    })

    expect(element('issue-login')).not.toBeNull()
    expect(element('member-alice')).toBeNull()
    await click('issue-login')
    expect(input.current!.getValue()).toContain('wework-issue://p/i1')
  })
  it('inserts a picker reference at the live caret without overwriting following text', async () => {
    await mount()
    await act(async () => {
      input.current!.setValue('Review tomorrow', 6)
      input.current!.insertReference('[$PDF](plugin://pdf@tools)')
      input.current!.focus()
    })
    expect(input.current!.getValue()).toBe('Review [$PDF](plugin://pdf@tools)  tomorrow')
    expect(document.activeElement).toBe(element('editor'))
  })
  it('closes an existing autocomplete menu after picker insertion', async () => {
    await mount({ onListLocalSkills: listSkills })
    await type('$gmail')
    expect(element('local-skill-option-gmail')).not.toBeNull()
    await act(async () => input.current!.insertReference('[$PDF](plugin://pdf@tools)'))
    expect(element('local-skill-option-gmail')).toBeNull()
    expect(input.current!.getValue()).toContain('[$PDF](plugin://pdf@tools)')
  })
  it('selects a real skill with its original reference and localized scope', async () => {
    await mount({ onListLocalSkills: listSkills })
    await type('$gmail')
    expect(element('local-skill-option-gmail').textContent).toContain('个人')
    await act(async () =>
      element('editor').dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Tab',
          bubbles: true,
          cancelable: true,
        })
      )
    )
    expect(input.current!.getValue()).toBe('[$gmail](/skills/gmail/SKILL.md) ')
    expect(element('local-skill-autocomplete')).toBeNull()
  })
  it.each([
    ['claude', 'codex'],
    ['claude', 'codex-plugin'],
    ['openai', 'claude'],
    ['openai', 'claude-plugin'],
  ])('selects %s model skills from %s through both menus', async (provider, source) => {
    await mount({
      selectedModel: {
        name: 'test-model',
        type: 'public',
        config: { env: { model: provider } },
      },
      onListLocalSkills: async () => [{ ...gmail, source }],
    })
    for (const [trigger, option] of [
      ['/gmail', 'slash-command-option-skill-gmail'],
      ['$gmail', 'local-skill-option-gmail'],
    ]) {
      await type(trigger)
      expect(element(option)).not.toBeNull()
      expect((element(option) as HTMLButtonElement).disabled).toBe(false)
      await click(option)
      expect(input.current!.getValue()).toBe('[$gmail](/skills/gmail/SKILL.md) ')
    }
  })
  it('opens the native slash model menu and selects the original model', async () => {
    const model = {
      name: 'model-a',
      displayName: 'Model A',
      type: 'user' as const,
    }
    const onSelectModel = vi.fn()
    await mount({ models: [model], onSelectModel })
    await type('/model')
    await click('slash-command-option-model')
    const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(item =>
      item.textContent?.includes('Model A')
    )!
    expect(button).toBeDefined()
    await act(async () => button.click())
    expect(onSelectModel).toHaveBeenCalledWith(model)
    expect(input.current!.getValue()).toBe('')
  })
  it('hides suggestions and does not accept them while the slash model menu is open', async () => {
    const accepted = vi.fn()
    await act(async () => root.render(
      <ComposerPredictionContext.Provider value={{ text: '请继续', acceptLabel: '接受建议', onAccept: accepted }}>
        <Harness models={[{ name: 'model-a', displayName: 'Model A', type: 'user' }]} onSelectModel={vi.fn()} />
      </ComposerPredictionContext.Provider>
    ))
    await type('/model')
    await click('slash-command-option-model')
    expect(container.querySelector('[data-testid="editor-prediction-accept"]')).toBeNull()
    await act(async () => {
      element('editor').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    expect(accepted).not.toHaveBeenCalled()
    expect(input.current!.getValue()).toBe('')
  })
  it('lets /goal pick a compatible persistent model without silently switching providers', async () => {
    const selectedModel = { name: 'regular', type: 'user' as const }
    const supported = {
      name: 'astra',
      type: 'runtime' as const,
      config: { ui: { supportsPersistentMode: true, reasoningEfforts: ['low', 'high'] } },
    }
    const blocked = { ...supported, name: 'blocked', compatibilityDisabled: true }
    const onSelectPersistentModel = vi.fn()
    const onSetGoal = vi.fn()
    await mount({
      models: [selectedModel, supported, blocked],
      selectedModel,
      onSetGoal,
      onSelectPersistentModel,
    })
    await type('/goal')
    await click('slash-command-option-goal')
    expect(onSetGoal).not.toHaveBeenCalled()
    expect(onSelectPersistentModel).not.toHaveBeenCalled()
    expect(element('slash-model-option-regular')).toBeNull()
    expect(element('slash-model-option-blocked')).toBeNull()
    await click('slash-model-option-astra')
    expect(onSelectPersistentModel).toHaveBeenCalledWith(supported)
    expect(element('slash-model-menu')).toBeNull()
    expect(input.current!.getValue()).toBe('')
  })

  it('opens the host model selector without rendering a second model menu', async () => {
    const onOpenModelSelector = vi.fn()
    await mount({ onOpenModelSelector })
    await type('/model')
    await click('slash-command-option-model')
    expect(onOpenModelSelector).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="slash-model-menu"]')).toBeNull()
    expect(input.current!.getValue()).toBe('')
  })
  it('does not delete the trigger when keyboard selection reaches an unavailable file picker', async () => {
    await mount()
    await type('@')
    const files = [...container.querySelectorAll<HTMLButtonElement>('button')].find(item =>
      item.textContent?.includes('文件和文件夹')
    )!
    expect(files.disabled).toBe(true)
    await act(async () =>
      element('editor').dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          bubbles: true,
          cancelable: true,
        })
      )
    )
    expect(input.current!.getValue()).toBe('@')
  })
  it('sends selected files to attachments without replacing text typed while the picker is open', async () => {
    const file = new File(['# test'], 'test.md', { type: 'text/markdown' })
    const image = new File(['test image'], 'test.png', { type: 'image/png' })
    let finish!: (result: { attachmentFiles: File[]; referenceEntries: [] }) => void
    const onPickWorkspacePaths = vi.fn(
      () =>
        new Promise<{
          attachmentFiles: File[]
          referenceEntries: []
        }>(resolve => {
          finish = resolve
        })
    )
    const onPasteFiles = vi.fn()
    await mount({ onPickWorkspacePaths, onPasteFiles })
    await type('test @')
    await click('mention-files-action')
    await type('test continued')
    await act(async () => finish({ attachmentFiles: [file, image], referenceEntries: [] }))
    expect(onPasteFiles).toHaveBeenCalledExactlyOnceWith([file, image])
    expect(input.current!.getValue()).toBe('test continued')
    expect(document.activeElement).toBe(element('editor'))
  })
  it('keeps directory selections as references while attaching selected files', async () => {
    const file = new File(['test'], 'test.md')
    const onPasteFiles = vi.fn()
    await mount({
      onPasteFiles,
      onPickWorkspacePaths: async () => ({
        attachmentFiles: [file],
        referenceEntries: [{ path: '/test/folder', isDirectory: true }],
      }),
    })
    await type('@')
    await click('mention-files-action')
    expect(onPasteFiles).toHaveBeenCalledExactlyOnceWith([file])
    expect(input.current!.getValue()).toContain('folder')
    expect(input.current!.getValue()).not.toContain('test.md')
  })
  it('leaves the draft unchanged and adds no attachment when the picker is cancelled', async () => {
    const onPasteFiles = vi.fn()
    await mount({
      onPasteFiles,
      onPickWorkspacePaths: async () => ({
        attachmentFiles: [],
        referenceEntries: [],
      }),
    })
    await type('test @')
    await click('mention-files-action')
    expect(input.current!.getValue()).toBe('test ')
    expect(onPasteFiles).not.toHaveBeenCalled()
  })
  it('reports a file read failure and permits retry through the same picker', async () => {
    const file = new File(['test'], 'test.md')
    const onPasteFiles = vi.fn()
    const onPickWorkspacePaths = vi
      .fn()
      .mockRejectedValueOnce(new Error('Test file could not be read'))
      .mockResolvedValue({ attachmentFiles: [file], referenceEntries: [] })
    await mount({ onPasteFiles, onPickWorkspacePaths })
    await type('@')
    await click('mention-files-action')
    expect(container.textContent).toContain('Test file could not be read')
    expect(onPasteFiles).not.toHaveBeenCalled()
    await type('@')
    await click('mention-files-action')
    expect(onPasteFiles).toHaveBeenCalledExactlyOnceWith([file])
    expect(container.textContent).not.toContain('Test file could not be read')
  })
  it('shows an extension failure and clears it when the command succeeds on retry', async () => {
    const execute = vi
      .fn()
      .mockRejectedValueOnce(new Error('Extension offline'))
      .mockResolvedValue(undefined)
    await mount({
      contributedSlashCommands: [
        {
          id: 'review',
          title: 'Review',
          testId: 'review',
          Icon: Package,
          extensionCommand: { command: 'review', menuId: 'review' },
        },
      ],
      onExecuteCommand: execute,
    })
    await type('/review')
    await click('slash-command-option-review')
    expect(container.textContent).toContain('Extension offline')
    await type('/review')
    await click('slash-command-option-review')
    expect(execute).toHaveBeenCalledTimes(2)
    expect(container.textContent).not.toContain('Extension offline')
  })
  it('inserts a provider command as editable text without executing it', async () => {
    const execute = vi.fn()
    await mount({
      contributedSlashCommands: [
        {
          id: 'native-review',
          title: '/review',
          testId: 'native-review',
          Icon: Package,
          insertText: '/review ',
        },
      ],
      onExecuteCommand: execute,
    })
    await type('/rev')
    await click('slash-command-option-native-review')
    expect(input.current!.getValue()).toBe('/review ')
    expect(execute).not.toHaveBeenCalled()
  })
  it('inserts a path returned by the addressed workspace search', async () => {
    const onPasteFiles = vi.fn()
    const searchWorkspaceEntries = vi.fn().mockResolvedValue({
      files: [
        {
          root: '/repo',
          path: 'README.md',
          fileName: 'README.md',
          matchType: 'file',
          score: 1,
        },
      ],
    })
    await mount({
      onPasteFiles,
      workspaceTarget: { deviceId: 'device-b', path: '/repo' },
      workspaceFileApi: { searchWorkspaceEntries },
    })
    await type('@README')
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 100))
    })
    expect(searchWorkspaceEntries).toHaveBeenCalledWith(
      'device-b',
      '/repo',
      'README',
      expect.any(String)
    )
    const path = [...container.querySelectorAll<HTMLButtonElement>('button')].find(item =>
      item.textContent?.includes('README.md')
    )!
    expect(path).toBeDefined()
    await act(async () => path.click())
    expect(input.current!.getValue()).toBe('[$README.md](file://%2Frepo%2FREADME.md) ')
    expect(onPasteFiles).not.toHaveBeenCalled()
  })

  it('removes a table-cell link chip containing pipes without leaving trailing syntax', async () => {
    const url = 'https://github.com/wecode-ai/Wegent/pull/5305'
    await mount()
    await act(async () => {
      input.current!.setValue(`| PR | Note |\n| --- | --- |\n| [a \\| b](${url}) | ok |`)
    })

    const chip = container.querySelector<HTMLElement>('[data-testid="composer-link-chip"]')!
    expect(chip).not.toBeNull()
    await act(async () => chip.click())

    const removeButton = document.querySelector<HTMLElement>('[data-testid="link-edit-remove"]')!
    expect(removeButton).not.toBeNull()
    await act(async () => removeButton.click())

    expect(container.querySelector('[data-testid="composer-link-chip"]')).toBeNull()
    const cells = Array.from(container.querySelectorAll('td'), cell => cell.textContent)
    expect(cells).toEqual(['', 'ok'])
    expect(input.current!.getValue()).toBe('| PR | Note |\n| --- | --- |\n|  | ok |')
  })

  it('keeps table cell structure when editing label and URL of a pipe-labeled link chip', async () => {
    const initialUrl = 'https://github.com/wecode-ai/Wegent/pull/5305'
    const updatedUrl = 'https://github.com/wecode-ai/Wegent/pull/5306'
    const setInputValue = (field: HTMLInputElement, nextValue: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(field, nextValue)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }

    await mount()
    await act(async () => {
      input.current!.setValue(`| PR | Note |\n| --- | --- |\n| [a \\| b](${initialUrl}) | ok |`)
    })

    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="composer-link-chip"]')!.click()
    })
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="link-edit-edit-text"]')!.click()
    })
    await act(async () => {
      const textInput = document.querySelector<HTMLInputElement>(
        '[data-testid="link-edit-text-input"]'
      )!
      setInputValue(textInput, 'c | d')
    })
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="link-edit-confirm-text"]')!.click()
    })

    expect(input.current!.getValue()).toBe(
      `| PR | Note |\n| --- | --- |\n| [c \\| d](${initialUrl}) | ok |`
    )
    expect(Array.from(container.querySelectorAll('td'), cell => cell.textContent)).toEqual([
      'c | d',
      'ok',
    ])

    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="composer-link-chip"]')!.click()
    })
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="link-edit-edit-url"]')!.click()
    })
    await act(async () => {
      const urlInput = document.querySelector<HTMLInputElement>(
        '[data-testid="link-edit-url-input"]'
      )!
      setInputValue(urlInput, updatedUrl)
    })
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="link-edit-confirm-url"]')!.click()
    })

    expect(input.current!.getValue()).toBe(
      `| PR | Note |\n| --- | --- |\n| [c \\| d](${updatedUrl}) | ok |`
    )
    expect(
      container
        .querySelector<HTMLElement>('[data-testid="composer-link-chip"]')
        ?.getAttribute('data-composer-link-url')
    ).toBe(updatedUrl)
    expect(Array.from(container.querySelectorAll('td'), cell => cell.textContent)).toEqual([
      'c | d',
      'ok',
    ])
  })

  it('escapes pipes when editing a plain text link inside a table cell', async () => {
    const url = 'https://example.com/1'
    const setInputValue = (field: HTMLInputElement, nextValue: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(field, nextValue)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }

    await mount()
    await act(async () => {
      input.current!.setValue(`| Link | Note |\n| --- | --- |\n| [a \\| b](${url}) | ok |`)
    })

    await act(async () => {
      container.querySelector<HTMLElement>('[data-testid="composer-text-link"]')!.click()
    })
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="link-edit-edit-text"]')!.click()
    })
    await act(async () => {
      const textInput = document.querySelector<HTMLInputElement>(
        '[data-testid="link-edit-text-input"]'
      )!
      setInputValue(textInput, 'x | y')
    })
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="link-edit-confirm-text"]')!.click()
    })

    expect(input.current!.getValue()).toBe(
      `| Link | Note |\n| --- | --- |\n| [x \\| y](${url}) | ok |`
    )
    expect(Array.from(container.querySelectorAll('td'), cell => cell.textContent)).toEqual([
      'x | y',
      'ok',
    ])
  })

  it('shows Swarm mode in the slash menu only when enabled and matches English and Chinese aliases', async () => {
    const onSetSwarmMode = vi.fn()
    await mount({ onSetSwarmMode })

    await type('/swarm')
    expect(element('slash-command-option-swarm')).not.toBeNull()
    expect(element('slash-command-option-swarm').textContent).toContain('蜂群模式')

    await type('/蜂群')
    expect(element('slash-command-option-swarm')).not.toBeNull()

    await click('slash-command-option-swarm')
    expect(onSetSwarmMode).toHaveBeenCalledTimes(1)
    expect(input.current!.getValue()).toBe('')

    await mount({ onSetSwarmMode, swarmModeActive: true })
    await type('/swarm')
    expect(container.querySelector('[data-testid="slash-command-option-swarm"]')).toBeNull()

    await mount({})
    await type('/swarm')
    expect(container.querySelector('[data-testid="slash-command-option-swarm"]')).toBeNull()
  })
})
