import { useState } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createComposerCatalogStore } from '@wegent/collaboration/composer/createComposerCatalogStore'
import type { RuntimeComposerCommand } from '@wegent/chat-core/runtime-composer-snapshot'
import { createScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import type { UnifiedModel } from '@/types/api'
import { ChatInput, type ProjectChatControls } from './ChatInput'
import type { ComposerMessageSequenceTarget } from './composer/useComposerMessageSequence'
import { ComposerCatalogContext } from './composer/ComposerCatalogContext'

const antigravityModel: UnifiedModel = {
  name: 'acp:["antigravity","gemini-4-neon-high"]',
  displayName: 'Gemini 4 Neon',
  type: 'runtime',
  provider: 'antigravity',
  runtime: { family: 'acp', provider: 'antigravity' },
  config: {
    providerInstanceId: 'antigravity',
    nativeModelId: 'gemini-4-neon-high',
    harnessProviderLabel: 'Antigravity',
  },
}

const antigravityAppModel: UnifiedModel = {
  name: 'acp:["antigravity_app","gemini-4-neon-high"]',
  displayName: 'Gemini 4 Neon',
  type: 'runtime',
  provider: 'antigravity',
  runtime: { family: 'acp', provider: 'antigravity' },
  config: {
    providerInstanceId: 'antigravity_app',
    nativeModelId: 'gemini-4-neon-high',
    harnessProviderLabel: 'Antigravity · App Key',
  },
}

const codexModel: UnifiedModel = {
  name: 'gpt-5.4',
  displayName: 'GPT-5.4',
  type: 'runtime',
  provider: 'codex',
  runtime: { family: 'codex', provider: 'codex' },
}

const openCodeModel: UnifiedModel = {
  name: 'acp:["opencode","claude-sonnet-4"]',
  displayName: 'Claude Sonnet 4',
  type: 'runtime',
  provider: 'opencode',
  runtime: { family: 'acp', provider: 'opencode' },
  config: {
    providerInstanceId: 'opencode',
    nativeModelId: 'claude-sonnet-4',
    harnessProviderLabel: 'OpenCode',
  },
}

function createControls(model: UnifiedModel): ProjectChatControls {
  return {
    scopeKey: 'blank:swarm-test',
    models: [antigravityModel, antigravityAppModel, codexModel, openCodeModel],
    skills: [],
    selectedModel: model,
    selectedModelOptions: {},
    isModelSelectionReady: true,
    selectedSkills: [],
    attachments: [],
    uploadingFiles: new Map(),
    errors: new Map(),
    isOptionsLocked: false,
    setSelectedModel: vi.fn(),
    setSelectedModelOption: vi.fn(),
    toggleSkill: vi.fn(),
    handleFileSelect: vi.fn().mockResolvedValue(undefined),
    removeAttachment: vi.fn().mockResolvedValue(undefined),
    listLocalSkills: vi.fn().mockResolvedValue([]),
    listLocalApps: vi.fn().mockResolvedValue([]),
  }
}

function Harness({
  model,
  onSubmit,
  nativeCommands = [],
  onSetGoal,
  messageSequenceTarget,
  variant = 'desktop',
  initialValue = '',
  queuePaused = false,
  queuedMessages = [],
  onResumeQueueWithInput,
}: {
  model: UnifiedModel
  onSubmit: (value?: string) => boolean | void | Promise<boolean | void>
  nativeCommands?: RuntimeComposerCommand[]
  onSetGoal?: () => void
  messageSequenceTarget?: ComposerMessageSequenceTarget
  variant?: 'desktop' | 'compact'
  initialValue?: string
  queuePaused?: boolean
  queuedMessages?: Array<{
    id: string
    content: string
    status: 'queued' | 'sending' | 'failed'
    createdAt: number
  }>
  onResumeQueueWithInput?: (valueOverride?: string) => boolean | void | Promise<boolean | void>
}) {
  const [value, setValue] = useState(initialValue)
  const [catalog] = useState(() => {
    const nativeCommandsStore = createComposerCatalogStore<RuntimeComposerCommand>()
    nativeCommandsStore.replace(nativeCommands)
    return {
      appsStore: createComposerCatalogStore(),
      nativeCommandsStore,
    }
  })

  return (
    <ComposerCatalogContext.Provider value={catalog}>
      <ChatInput
        variant={variant}
        value={value}
        onChange={setValue}
        onSubmit={onSubmit}
        onSetGoal={onSetGoal}
        messageSequenceTarget={messageSequenceTarget}
        queuePaused={queuePaused}
        queuedMessages={queuedMessages}
        onResumeQueueWithInput={onResumeQueueWithInput}
        disabled={false}
        projectChat={createControls(model)}
      />
    </ComposerCatalogContext.Provider>
  )
}

function setEditorText(text: string) {
  const editor = screen.getByTestId('chat-message-input')
  fireEvent.focus(editor)
  editor.textContent = text
  const textNode = editor.firstChild
  const selection = window.getSelection()
  if (selection && textNode) {
    const range = document.createRange()
    range.setStart(textNode, text.length)
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
  }
  fireEvent.input(editor)
}

describe('ChatInput Swarm mode', () => {
  it('shows Swarm mode only for Antigravity, activates pill, prefixes /swarm on submit, and resets after send', async () => {
    const onSubmit = vi.fn(() => true)
    const onSetGoal = vi.fn()
    const { rerender } = render(
      <Harness
        model={antigravityModel}
        onSubmit={onSubmit}
        onSetGoal={onSetGoal}
        nativeCommands={[
          { name: 'swarm', description: 'Native swarm' },
          { name: 'goal', description: 'Native goal' },
          { name: 'plan', description: 'Native plan' },
          { name: 'compact', description: 'Native compact' },
        ]}
      />
    )

    await act(async () => {
      setEditorText('/')
    })

    expect(screen.getByTestId('slash-command-option-swarm')).toBeTruthy()
    expect(screen.getByTestId('slash-command-option-goal')).toBeTruthy()
    expect(screen.getByTestId('slash-command-option-plan')).toBeTruthy()
    expect(screen.getByTestId('slash-command-option-runtime-command-compact')).toBeTruthy()
    expect(screen.queryByTestId('slash-command-option-runtime-command-swarm')).toBeNull()
    expect(screen.queryByTestId('slash-command-option-runtime-command-goal')).toBeNull()
    expect(screen.queryByTestId('slash-command-option-runtime-command-plan')).toBeNull()

    await act(async () => {
      setEditorText('/swarm')
    })

    expect(screen.getByTestId('slash-command-option-swarm')).toBeTruthy()
    expect(screen.queryByTestId('slash-command-option-runtime-command-swarm')).toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByTestId('slash-command-option-swarm'))
    })

    expect(screen.getByTestId('swarm-mode-pill')).toBeTruthy()

    await act(async () => {
      setEditorText('并行审查前后端接口')
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId('send-message-button'))
    })

    expect(onSubmit).toHaveBeenCalledWith('/swarm 并行审查前后端接口')
    expect(screen.queryByTestId('swarm-mode-pill')).toBeNull()

    // Non-Antigravity tools hide Swarm mode in the slash menu.
    rerender(<Harness model={codexModel} onSubmit={onSubmit} />)
    await act(async () => {
      setEditorText('/swarm')
    })
    expect(screen.queryByTestId('slash-command-option-swarm')).toBeNull()

    rerender(<Harness model={openCodeModel} onSubmit={onSubmit} />)
    await act(async () => {
      setEditorText('/swarm')
    })
    expect(screen.queryByTestId('slash-command-option-swarm')).toBeNull()
  })

  it('supports Antigravity App Key, avoids double-prefixing /swarm, and deactivates when switching tools or cancelling', async () => {
    const onSubmit = vi.fn(() => true)
    const { rerender } = render(<Harness model={antigravityAppModel} onSubmit={onSubmit} />)

    await act(async () => {
      setEditorText('/蜂群')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('slash-command-option-swarm'))
    })
    expect(screen.getByTestId('swarm-mode-pill')).toBeTruthy()

    // Switching away from Antigravity hides the active pill and submits without /swarm prefix.
    rerender(<Harness model={codexModel} onSubmit={onSubmit} />)
    expect(screen.queryByTestId('swarm-mode-pill')).toBeNull()

    await act(async () => {
      setEditorText('普通任务')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-message-button'))
    })
    expect(onSubmit).toHaveBeenLastCalledWith('普通任务')

    // Re-enabling under Antigravity with an explicit /swarm prefix does not double-prefix.
    rerender(<Harness model={antigravityAppModel} onSubmit={onSubmit} />)
    await act(async () => {
      setEditorText('/swarm')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('slash-command-option-swarm'))
    })
    await act(async () => {
      setEditorText('/swarm 已有前缀')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-message-button'))
    })
    expect(onSubmit).toHaveBeenLastCalledWith('/swarm 已有前缀')

    // Cancelling via the pill close button exits Swarm mode.
    await act(async () => {
      setEditorText('/swarm')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('slash-command-option-swarm'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('cancel-swarm-mode-button'))
    })
    expect(screen.queryByTestId('swarm-mode-pill')).toBeNull()
  })

  it('restores Swarm pill on rejected submit and clears Swarm mode when opening a message sequence', async () => {
    const onSubmit = vi.fn(() => Promise.resolve(false))
    const draftOwner = createScopedDraftStore()
    const messageSequenceTarget: ComposerMessageSequenceTarget = {
      scope: 'blank:swarm-test',
      draftOwner,
      normalOnly: true,
      submit: vi.fn(),
    }

    render(
      <Harness
        model={antigravityModel}
        onSubmit={onSubmit}
        messageSequenceTarget={messageSequenceTarget}
      />
    )

    await act(async () => {
      setEditorText('/swarm')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('slash-command-option-swarm'))
    })
    expect(screen.getByTestId('swarm-mode-pill')).toBeTruthy()

    await act(async () => {
      setEditorText('失败后恢复蜂群态')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-message-button'))
    })
    expect(onSubmit).toHaveBeenCalledWith('/swarm 失败后恢复蜂群态')
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('swarm-mode-pill')).toBeTruthy()

    // Opening the normal-only message sequence editor exits Swarm mode cleanly.
    await act(async () => {
      fireEvent.click(screen.getByTestId('quick-phrase-button'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('composer-message-sequence'))
    })
    expect(screen.queryByTestId('swarm-mode-pill')).toBeNull()

    await act(async () => {
      fireEvent.click(screen.getByTestId('sequence-return'))
    })
    expect(screen.queryByTestId('swarm-mode-pill')).toBeNull()
  })

  it('does not re-activate Swarm when a stale submit rejects after a newer draft edit, restores on rejected queue resume, and renders Swarm pill in compact fullscreen', async () => {
    let rejectFirstSubmit!: (accepted: boolean) => void
    const onSubmit = vi.fn(
      () =>
        new Promise<boolean>(resolve => {
          rejectFirstSubmit = resolve
        })
    )
    const onResumeQueueWithInput = vi.fn(() => Promise.resolve(false))

    const { unmount } = render(
      <Harness
        model={antigravityModel}
        onSubmit={onSubmit}
        queuePaused
        queuedMessages={[{ id: 'q1', content: 'queued', status: 'queued', createdAt: 1 }]}
        onResumeQueueWithInput={onResumeQueueWithInput}
      />
    )

    // Paused queue resume rejection restores Swarm pill.
    await act(async () => {
      setEditorText('/swarm')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('slash-command-option-swarm'))
    })
    expect(screen.getByTestId('swarm-mode-pill')).toBeTruthy()
    await act(async () => {
      setEditorText('恢复队列任务')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-message-button'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('paused-queue-send-preserve-button'))
    })
    expect(onResumeQueueWithInput).toHaveBeenCalledWith('/swarm 恢复队列任务', undefined)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('swarm-mode-pill')).toBeTruthy()
    unmount()

    // Stale rejection after user edits a new draft in the same scope must not restore Swarm.
    const { unmount: unmountStale } = render(
      <Harness model={antigravityModel} onSubmit={onSubmit} />
    )
    await act(async () => {
      setEditorText('/swarm')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('slash-command-option-swarm'))
    })
    await act(async () => {
      setEditorText('旧蜂群任务')
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-message-button'))
    })
    expect(screen.queryByTestId('swarm-mode-pill')).toBeNull()

    await act(async () => {
      setEditorText('用户新草稿')
    })
    await act(async () => {
      rejectFirstSubmit(false)
      await Promise.resolve()
    })
    expect(screen.queryByTestId('swarm-mode-pill')).toBeNull()
    unmountStale()

    // Compact fullscreen sheet renders Swarm pill and lets the user cancel it directly.
    render(
      <Harness
        variant="compact"
        model={antigravityModel}
        initialValue={'line1\nline2\nline3\nline4\nline5'}
        onSubmit={vi.fn(() => true)}
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByTestId('add-context-button'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('mobile-set-swarm-mode-button'))
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('expand-input-button'))
    })
    const sheet = screen.getByTestId('fullscreen-input-sheet')
    expect(sheet.querySelector('[data-testid="swarm-mode-pill"]')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByTestId('cancel-swarm-mode-button'))
    })
    expect(screen.queryByTestId('swarm-mode-pill')).toBeNull()
  })
})
