import { describe, expect, test, vi } from 'vitest'

const fakeEditors: Array<{
  focus: ReturnType<typeof vi.fn>
  setSelections: ReturnType<typeof vi.fn>
  getText: () => string
  getViewState: () => { selections: undefined }
  triggerAttach: () => void
}> = []

vi.mock('@pierre/diffs/edit', () => ({
  Editor: class FakeEditor {
    focus = vi.fn()
    setSelections = vi.fn()
    private onAttach?: (editor: FakeEditor, instance: unknown) => void

    constructor(
      _type: unknown,
      options: { onAttach?: (editor: FakeEditor, instance: unknown) => void }
    ) {
      this.onAttach = options.onAttach
      fakeEditors.push(this)
    }

    getText() {
      return 'line 1\nline 2\nline 3'
    }

    getViewState() {
      return { selections: undefined }
    }

    triggerAttach() {
      this.onAttach?.(this, {})
    }
  },
}))

import { createWorkspaceCodeEditorPort } from './workspaceCodeEditorPort'

describe('createWorkspaceCodeEditorPort', () => {
  test('defers editor focus while the revealing shell is inert and focuses once interactive', () => {
    fakeEditors.length = 0
    const port = createWorkspaceCodeEditorPort('/example-project/src/index.ts')
    const view = {} as never

    // Commit 1 (open=true, slideOpen=false -> interactive=false): bind + attach while shell is inert
    port.bindView(view, null, 2, 2, false)
    port.createEditor('file' as never, {}, 'key-1')
    const editor = fakeEditors[0]
    editor.triggerAttach()

    expect(editor.focus).not.toHaveBeenCalled()
    expect(editor.setSelections).toHaveBeenCalledWith([
      {
        start: { line: 1, character: 0 },
        end: { line: 1, character: 6 },
        direction: 'forward',
      },
    ])

    // Commit 2 (slideOpen=true -> interactive=true): pending focus flushes after inert clears
    port.bindView(view, null, 2, 2, true)
    expect(editor.focus).toHaveBeenCalledTimes(1)

    // Reopening to a new line while inert again: selection updates immediately, focus defers
    port.bindView(view, null, 3, 3, false)
    expect(editor.focus).toHaveBeenCalledTimes(1)
    expect(editor.setSelections).toHaveBeenLastCalledWith([
      {
        start: { line: 2, character: 0 },
        end: { line: 2, character: 6 },
        direction: 'forward',
      },
    ])

    port.bindView(view, null, 3, 3, true)
    expect(editor.focus).toHaveBeenCalledTimes(2)

    // Closing the panel (interactive: true -> false) must not steal focus
    port.bindView(view, null, 3, 3, false)
    expect(editor.focus).toHaveBeenCalledTimes(2)
  })
})
