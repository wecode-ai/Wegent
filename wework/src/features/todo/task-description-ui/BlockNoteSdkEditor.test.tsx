import enCommon from '@/i18n/locales/en/common.json'
import { createInstance } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { TextSelection } from 'prosemirror-state'
import { BlockNoteEditor } from '@blocknote/core'
import { FilePanelExtension, SuggestionMenu } from '@blocknote/core/extensions'
import { BlockNoteViewRaw } from '@blocknote/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { blockNoteSdkEditorOptions } from './blockNoteSdkEditorOptions'
import { BlockNoteSdkFormattingToolbar } from './BlockNoteSdkFormattingToolbar'
import { BlockNoteSdkEscapeShortcut } from './BlockNoteSdkEscapeShortcut'
import { BlockNoteSdkProvider } from './BlockNoteSdkComponents'
import { BlockNoteSdkSuggestions } from './BlockNoteSdkSuggestions'
import { BlockNoteSdkFilePanel, BlockNoteSdkSideMenu } from './BlockNoteSdkBlockMenus'
import { BlockNoteSdkLinkToolbar } from './BlockNoteSdkLinkToolbar'
import { BlockNoteSdkTableHandles } from './BlockNoteSdkTableHandles'

const testI18n = createInstance()
void testI18n.use(initReactI18next).init({
  lng: 'en',
  resources: { en: { common: enCommon } },
  interpolation: { escapeValue: false },
})

function mount(editor: BlockNoteEditor) {
  render(
    <I18nextProvider i18n={testI18n}>
      <BlockNoteSdkProvider>
        <BlockNoteViewRaw
          editor={editor}
          formattingToolbar={false}
          linkToolbar={false}
          slashMenu={false}
          sideMenu={false}
          filePanel={false}
          tableHandles={false}
          emojiPicker={false}
          comments={false}
        >
          <BlockNoteSdkEscapeShortcut />
          <BlockNoteSdkFormattingToolbar ariaLabel="Formatting" />
          <BlockNoteSdkSuggestions />
          <BlockNoteSdkFilePanel />
          <BlockNoteSdkSideMenu />
          <BlockNoteSdkLinkToolbar />
          <BlockNoteSdkTableHandles />
        </BlockNoteViewRaw>
      </BlockNoteSdkProvider>
    </I18nextProvider>
  )
}

beforeEach(() => {
  vi.spyOn(window, 'scrollBy').mockImplementation(() => {})
  vi.stubGlobal('CSS', {
    ...(globalThis.CSS ?? {}),
    supports: vi.fn(() => true),
  })
  if (typeof PointerEvent === 'undefined')
    vi.stubGlobal(
      'PointerEvent',
      class PointerEvent extends MouseEvent {
        pointerType = 'mouse'
        isPrimary = true
      }
    )
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(30, 30, 400, 40)
  )
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue(
    Object.assign([new DOMRect(30, 30, 400, 40)], {
      item: (index: number) => (index === 0 ? new DOMRect(30, 30, 400, 40) : null),
    })
  )
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {}
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'elementsFromPoint')
})

test('SDK slash navigation runs the selected editor command without moving DOM focus', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [{ type: 'paragraph', content: '' }],
  })
  mount(editor)
  act(() => {
    editor.focus()
    editor.getExtension(SuggestionMenu)?.openSuggestionMenu('/')
  })
  await screen.findByTestId('task-description-slash-item-0')
  await waitFor(() => expect(editor.domElement?.getAttribute('aria-expanded')).toBe('true'))
  const editable = editor.domElement
  if (!editable) throw new Error('Missing editor')
  fireEvent.keyDown(editable, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(editable)
  fireEvent.keyDown(editable, { key: 'Enter' })
  await waitFor(() => expect(editor.document[0].type).toBe('heading'))
  expect(editor.document[0].props).toMatchObject({ level: 2 })
  await waitFor(() =>
    expect(screen.queryByTestId('task-description-slash-menu')).not.toBeInTheDocument()
  )
})

test('IME Enter does not activate a suggestion and Escape dismisses without editing', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [{ type: 'paragraph', content: '' }],
  })
  mount(editor)
  act(() => {
    editor.focus()
    editor.getExtension(SuggestionMenu)?.openSuggestionMenu('/')
  })
  await screen.findByTestId('task-description-slash-item-0')
  const editable = editor.domElement
  if (!editable) throw new Error('Missing editor')
  fireEvent.compositionStart(editable)
  fireEvent.keyDown(editable, { key: 'Enter', isComposing: true, keyCode: 229 })
  expect(editor.document[0].type).toBe('paragraph')
  expect(screen.getByTestId('task-description-slash-menu')).toBeInTheDocument()
  fireEvent.compositionEnd(editable)
  fireEvent.keyDown(editable, { key: 'Escape' })
  await waitFor(() =>
    expect(screen.queryByTestId('task-description-slash-menu')).not.toBeInTheDocument()
  )
  expect(editor.document[0].type).toBe('paragraph')
})

test('dismissing a file URL draft leaves the attachment block unchanged and restores focus', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [{ type: 'image', props: { url: '' } }],
  })
  mount(editor)
  act(() => {
    editor.focus()
    editor.getExtension(FilePanelExtension)?.showMenu(editor.document[0].id)
  })
  const panel = await screen.findByTestId('task-description-file-panel')
  const field = panel.querySelector('input')
  if (!field) throw new Error('Missing file URL field')
  fireEvent.change(field, { target: { value: 'https://example.com/draft.png' } })
  fireEvent.keyDown(field, { key: 'Escape' })
  await waitFor(() =>
    expect(screen.queryByTestId('task-description-file-panel')).not.toBeInTheDocument()
  )
  expect(editor.document[0].props).toMatchObject({ url: '' })
  await waitFor(() => expect(document.activeElement).toBe(editor.domElement))
})

test('editing a selected link uses the SDK form and preserves the surrounding editor content', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [
      {
        type: 'paragraph',
        content: [{ type: 'link', href: 'https://example.com/original', content: 'Example' }],
      },
    ],
  })
  mount(editor)
  act(() => {
    editor.focus()
    editor.prosemirrorView.dispatch(
      editor.prosemirrorState.tr.setSelection(TextSelection.create(editor.prosemirrorState.doc, 4))
    )
  })
  const toolbar = await screen.findByTestId('task-description-link-toolbar')
  fireEvent.click(screen.getByRole('button', { name: editor.dictionary.link_toolbar.edit.tooltip }))
  const url = await screen.findByPlaceholderText(
    editor.dictionary.link_toolbar.form.url_placeholder
  )
  fireEvent.change(url, { target: { value: 'https://example.com/updated' } })
  fireEvent.keyDown(url, { key: 'Enter' })
  await waitFor(() =>
    expect(editor.document[0].content).toMatchObject([
      { type: 'link', href: 'https://example.com/updated' },
    ])
  )
  expect(editor.document).toHaveLength(1)
  await waitFor(() => expect(toolbar).not.toBeInTheDocument())
})

test('SDK link hover opens the same editor toolbar without changing selection', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [
      {
        type: 'paragraph',
        content: [{ type: 'link', href: 'https://example.com/original', content: 'Example' }],
      },
    ],
  })
  mount(editor)
  const anchor = screen.getByRole('link', { name: 'Example' })
  expect(anchor).not.toHaveAttribute('data-closed')
  const before = editor.prosemirrorState.selection.from
  fireEvent.pointerEnter(anchor, { pointerType: 'mouse', clientX: 40, clientY: 40 })
  await screen.findByTestId('task-description-link-toolbar')
  expect(editor.prosemirrorState.selection.from).toBe(before)
  fireEvent.keyDown(anchor, { key: 'Escape' })
  await waitFor(() =>
    expect(screen.queryByTestId('task-description-link-toolbar')).not.toBeInTheDocument()
  )
})

test('entering edit mode with multiple links preserves anchor DOM without looping ProseMirror and hands off hover between links', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [
      {
        type: 'paragraph',
        content: [
          { type: 'link', href: 'https://example.com/first', content: 'First link' },
          { type: 'text', text: '\n', styles: {} },
          { type: 'link', href: 'https://example.com/second', content: 'Second link' },
        ],
      },
      {
        type: 'paragraph',
        content: [{ type: 'link', href: 'https://example.com/third', content: 'Third link' }],
      },
    ],
  })

  const { rerender } = render(
    <I18nextProvider i18n={testI18n}>
      <BlockNoteSdkProvider>
        <BlockNoteViewRaw
          editor={editor}
          editable={false}
          formattingToolbar={false}
          linkToolbar={false}
          slashMenu={false}
          sideMenu={false}
          filePanel={false}
          tableHandles={false}
          emojiPicker={false}
          comments={false}
        />
      </BlockNoteSdkProvider>
    </I18nextProvider>
  )

  rerender(
    <I18nextProvider i18n={testI18n}>
      <BlockNoteSdkProvider>
        <BlockNoteViewRaw
          editor={editor}
          editable={true}
          formattingToolbar={false}
          linkToolbar={false}
          slashMenu={false}
          sideMenu={false}
          filePanel={false}
          tableHandles={false}
          emojiPicker={false}
          comments={false}
        >
          <BlockNoteSdkLinkToolbar />
        </BlockNoteViewRaw>
      </BlockNoteSdkProvider>
    </I18nextProvider>
  )

  const editableFirst = screen.getByRole('link', { name: 'First link' })
  const editableSecond = screen.getByRole('link', { name: 'Second link' })
  const updateStateSpy = vi.spyOn(editor.prosemirrorView, 'updateState')

  // Hover immediately after entering edit mode (before any async create macrotask)
  // to verify listeners bind directly to the live editable root without mutating DOM.
  fireEvent.pointerEnter(editableFirst, { pointerType: 'mouse', clientX: 40, clientY: 40 })
  await screen.findByTestId('task-description-link-toolbar')

  expect(updateStateSpy).not.toHaveBeenCalled()
  expect(screen.getByRole('link', { name: 'First link' })).toBe(editableFirst)
  expect(screen.getByRole('link', { name: 'Second link' })).toBe(editableSecond)
  expect(editableFirst).not.toHaveAttribute('data-closed')
  expect(editableSecond).not.toHaveAttribute('data-closed')
  expect(editableFirst).not.toHaveAttribute('style')
  expect(editableSecond).not.toHaveAttribute('style')

  fireEvent.pointerLeave(editableFirst, { pointerType: 'mouse', clientX: 40, clientY: 60 })
  fireEvent.pointerEnter(editableSecond, { pointerType: 'mouse', clientX: 40, clientY: 60 })
  expect(updateStateSpy).not.toHaveBeenCalled()
  expect(editableFirst).not.toHaveAttribute('style')
  expect(editableSecond).not.toHaveAttribute('style')

  fireEvent.click(screen.getByRole('button', { name: editor.dictionary.link_toolbar.edit.tooltip }))
  const urlField = await screen.findByPlaceholderText(
    editor.dictionary.link_toolbar.form.url_placeholder
  )
  expect(urlField).toHaveValue('https://example.com/second')
  fireEvent.keyDown(urlField, { key: 'Escape' })
  await waitFor(() => expect(urlField).not.toBeInTheDocument())
  fireEvent.keyDown(editableSecond, { key: 'Escape' })
  await waitFor(() =>
    expect(screen.queryByTestId('task-description-link-toolbar')).not.toBeInTheDocument()
  )

  // Selection-opened toolbar dismissed with Escape must not block subsequent link hover.
  act(() => {
    editor.focus()
    editor.prosemirrorView.dispatch(
      editor.prosemirrorState.tr.setSelection(TextSelection.create(editor.prosemirrorState.doc, 4))
    )
  })
  await screen.findByTestId('task-description-link-toolbar')
  fireEvent.keyDown(editableFirst, { key: 'Escape' })
  await waitFor(() =>
    expect(screen.queryByTestId('task-description-link-toolbar')).not.toBeInTheDocument()
  )
  fireEvent.pointerEnter(editableSecond, { pointerType: 'mouse', clientX: 40, clientY: 60 })
  await screen.findByTestId('task-description-link-toolbar')
})

test('moving selection out of a link during hover delay cancels the pending open instead of showing an empty toolbar', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'Plain prefix ', styles: {} },
          { type: 'link', href: 'https://example.com/delayed', content: 'Delayed link' },
        ],
      },
    ],
  })
  mount(editor)
  const anchor = screen.getByRole('link', { name: 'Delayed link' })

  // Start inside plain text, hover the link to arm the 250ms open delay, then
  // move selection while still outside the link before the timer fires.
  fireEvent.pointerEnter(anchor, { pointerType: 'mouse', clientX: 40, clientY: 40 })
  act(() => {
    editor.focus()
    editor.prosemirrorView.dispatch(
      editor.prosemirrorState.tr.setSelection(TextSelection.create(editor.prosemirrorState.doc, 4))
    )
  })

  await new Promise(resolve => setTimeout(resolve, 350))
  expect(screen.queryByTestId('task-description-link-toolbar')).not.toBeInTheDocument()

  // Hovering the link again afterward still opens the populated toolbar.
  fireEvent.pointerLeave(anchor, { pointerType: 'mouse', clientX: 10, clientY: 10 })
  fireEvent.pointerEnter(anchor, { pointerType: 'mouse', clientX: 40, clientY: 40 })
  const toolbar = await screen.findByTestId('task-description-link-toolbar')
  expect(toolbar.querySelector('button')).not.toBeNull()
})

test('link toolbar stops per-frame layout reads when settled and repositions on scroll and link handoff without mutating anchors', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [
      {
        type: 'paragraph',
        content: [
          { type: 'link', href: 'https://example.com/first', content: 'First anchor' },
          { type: 'text', text: ' ', styles: {} },
          { type: 'link', href: 'https://example.com/second', content: 'Second anchor' },
        ],
      },
    ],
  })

  let firstRect = new DOMRect(40, 140, 100, 20)
  const secondRect = new DOMRect(200, 260, 120, 20)
  const originalClientWidth = Object.getOwnPropertyDescriptor(
    document.documentElement,
    'clientWidth'
  )
  const originalClientHeight = Object.getOwnPropertyDescriptor(
    document.documentElement,
    'clientHeight'
  )
  Object.defineProperty(document.documentElement, 'clientWidth', {
    configurable: true,
    value: 1024,
  })
  Object.defineProperty(document.documentElement, 'clientHeight', {
    configurable: true,
    value: 768,
  })

  const frames = new Map<number, FrameRequestCallback>()
  let nextFrameId = 1
  const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    const id = nextFrameId++
    frames.set(id, callback)
    return id
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => {
    frames.delete(id)
  })
  const drainFrames = (limit = 10) => {
    let ran = 0
    while (frames.size > 0 && ran < limit) {
      const batch = [...frames.entries()]
      frames.clear()
      for (const [, callback] of batch) callback(performance.now())
      ran++
    }
    return ran
  }

  try {
    mount(editor)
    const firstAnchor = screen.getByRole('link', { name: 'First anchor' })
    const secondAnchor = screen.getByRole('link', { name: 'Second anchor' })
    const firstRectSpy = vi.fn(() => firstRect)
    const secondRectSpy = vi.fn(() => secondRect)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this === firstAnchor) return firstRectSpy()
      if (this === secondAnchor) return secondRectSpy()
      if (this.dataset.testid === 'task-description-link-toolbar') {
        return new DOMRect(0, 0, 120, 32)
      }
      return new DOMRect(30, 30, 400, 40)
    })

    fireEvent.pointerEnter(firstAnchor, { pointerType: 'mouse', clientX: 50, clientY: 150 })
    const toolbar = await screen.findByTestId('task-description-link-toolbar')

    const initialFrames = drainFrames(10)
    expect(initialFrames).toBeLessThan(10)
    expect(frames.size).toBe(0)
    expect(toolbar.style.left).toBe('40px')
    expect(toolbar.style.top).toBe('130px')
    expect(firstAnchor).not.toHaveAttribute('style')
    expect(secondAnchor).not.toHaveAttribute('style')

    const rafCountAtRest = rafSpy.mock.calls.length
    const firstReadsAtRest = firstRectSpy.mock.calls.length
    expect(drainFrames(5)).toBe(0)
    expect(rafSpy.mock.calls.length).toBe(rafCountAtRest)
    expect(firstRectSpy.mock.calls.length).toBe(firstReadsAtRest)

    // Scrolling wakes positioning, updates the toolbar coordinates, and settles again.
    firstRect = new DOMRect(40, 220, 100, 20)
    fireEvent.scroll(document)
    expect(drainFrames(10)).toBeLessThan(10)
    expect(frames.size).toBe(0)
    expect(toolbar.style.top).toBe('210px')

    // Handing off directly to the second link repositions to the second link and settles.
    fireEvent.pointerLeave(firstAnchor, { pointerType: 'mouse', clientX: 210, clientY: 270 })
    fireEvent.pointerEnter(secondAnchor, { pointerType: 'mouse', clientX: 210, clientY: 270 })
    expect(drainFrames(10)).toBeLessThan(10)
    expect(frames.size).toBe(0)
    expect(toolbar.style.left).toBe('200px')
    expect(toolbar.style.top).toBe('250px')
    expect(firstAnchor).not.toHaveAttribute('style')
    expect(secondAnchor).not.toHaveAttribute('style')
  } finally {
    if (originalClientWidth) {
      Object.defineProperty(document.documentElement, 'clientWidth', originalClientWidth)
    } else {
      Reflect.deleteProperty(document.documentElement, 'clientWidth')
    }
    if (originalClientHeight) {
      Object.defineProperty(document.documentElement, 'clientHeight', originalClientHeight)
    } else {
      Reflect.deleteProperty(document.documentElement, 'clientHeight')
    }
  }
})

test('SDK nested block color menu applies the existing editor command', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [{ type: 'paragraph', content: 'Keep this content' }],
  })
  mount(editor)
  const block = editor.domElement?.querySelector('[data-node-type="blockContainer"]')
  if (!block) throw new Error('Missing block')
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [block] })
  fireEvent.mouseMove(block, { clientX: 50, clientY: 50 })
  fireEvent.click(
    await screen.findByRole('button', { name: editor.dictionary.side_menu.drag_handle_label })
  )
  const colors = await screen.findByRole('menuitem', {
    name: editor.dictionary.drag_handle.colors_menuitem,
  })
  fireEvent.click(colors)
  const green = await screen.findAllByRole('menuitemcheckbox', {
    name: editor.dictionary.color_picker.colors.green,
  })
  fireEvent.click(green[0])
  await waitFor(() => expect(editor.document[0].props).toMatchObject({ textColor: 'green' }))
  expect(editor.document[0].content).toMatchObject([{ type: 'text', text: 'Keep this content' }])
})

test('Escape without an editor popup preserves the existing exit-focus shortcut', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [{ type: 'paragraph', content: 'Plain content' }],
  })
  mount(editor)
  act(() => editor.focus())
  expect(document.activeElement).toBe(editor.domElement)
  if (!editor.domElement) throw new Error('Missing editor')
  fireEvent.keyDown(editor.domElement, { key: 'Escape' })
  await waitFor(() => expect(document.activeElement).not.toBe(editor.domElement))
  expect(editor.document[0].content).toMatchObject([{ type: 'text', text: 'Plain content' }])
})

test('formatting selection retains the editor shortcut and Escape only dismisses the toolbar', async () => {
  const editor = BlockNoteEditor.create({
    ...blockNoteSdkEditorOptions,
    initialContent: [{ type: 'paragraph', content: 'Selected content' }],
  })
  mount(editor)
  act(() => {
    editor.focus()
    editor.prosemirrorView.dispatch(
      editor.prosemirrorState.tr.setSelection(
        TextSelection.create(editor.prosemirrorState.doc, 3, 3 + 'Selected content'.length)
      )
    )
  })
  await screen.findByTestId('task-description-formatting-toolbar')
  const editable = editor.domElement
  if (!editable) throw new Error('Missing editor')
  fireEvent.keyDown(editable, { key: 'b', code: 'KeyB', ctrlKey: true })
  await waitFor(() =>
    expect(editor.document[0].content).toMatchObject([
      { type: 'text', text: 'Selected content', styles: { bold: true } },
    ])
  )
  fireEvent.keyDown(editable, { key: 'Escape' })
  await waitFor(() =>
    expect(screen.queryByTestId('task-description-formatting-toolbar')).not.toBeInTheDocument()
  )
  expect(document.activeElement).toBe(editable)
})
