// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ComposerAttachmentBadges } from './ComposerAttachmentBadges'
import type { AttachmentImageServices } from './AttachmentImageView'
import type { ComposerAttachment } from './ComposerAttachmentBadges'

it('releases an owned pending image URL when replaced by a caller-owned preview', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const create = vi.fn(() => 'blob:owned')
  const revoke = vi.fn()
  const NativeURL = URL
  vi.stubGlobal(
    'URL',
    class extends NativeURL {
      static createObjectURL = create
      static revokeObjectURL = revoke
    }
  )
  const node = document.createElement('div')
  const root = createRoot(node)
  const file = new File(['image'], 'photo.png', { type: 'image/png' })
  function Harness({ previewUrl }: { previewUrl?: string }) {
    return (
      <ComposerAttachmentBadges
        attachments={[]}
        errors={new Map()}
        uploadingFiles={new Map([['photo.png', { file, previewUrl }]])}
        onRemoveAttachment={vi.fn()}
        imageServices={{} as AttachmentImageServices<ComposerAttachment>}
        labels={{
          removeAttachment: 'Remove',
          showText: 'Text',
          appshot: 'Shot',
          pastedText: 'Pasted',
          addingText: 'Adding',
        }}
      />
    )
  }
  try {
    await act(async () => root.render(<Harness />))
    expect(node.querySelector('img')?.getAttribute('src')).toBe('blob:owned')
    expect(create).toHaveBeenCalledExactlyOnceWith(file)
    await act(async () => root.render(<Harness previewUrl="blob:borrowed" />))
    expect(node.querySelector('img')?.getAttribute('src')).toBe('blob:borrowed')
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:owned')
    await act(async () => root.unmount())
    expect(revoke).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('keeps image tiles compact across upload states while preserving document tiles and order', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const onRemoveAttachment = vi.fn()
  const imageServices: AttachmentImageServices<ComposerAttachment> = {
    identity: attachment => String(attachment.id),
    load: vi.fn(async attachment => ({
      url: `blob:${attachment.id}`,
      release: null,
    })),
    download: vi.fn(),
    loadImmediately: true,
  }
  const labels = {
    removeAttachment: 'Remove',
    showText: 'Text',
    appshot: 'Shot',
    pastedText: 'Pasted',
    addingText: 'Adding',
  }
  const firstImage: ComposerAttachment = {
    id: 'image-a',
    filename: 'first.png',
    mime_type: 'image/png',
    file_extension: '.png',
  }
  const documentAttachment: ComposerAttachment = {
    id: 'document-a',
    filename: 'brief.pdf',
    mime_type: 'application/pdf',
    file_extension: '.pdf',
  }
  const secondImage: ComposerAttachment = {
    id: 'image-b',
    filename: 'second.png',
    mime_type: 'image/png',
    file_extension: '.png',
  }
  const pendingImage = new File(['pending-image'], 'third.png', { type: 'image/png' })
  const pendingDocument = new File(['pending-document'], 'notes.pdf', { type: 'application/pdf' })
  const uploadedImage: ComposerAttachment = {
    id: 'image-c',
    filename: 'third.png',
    mime_type: 'image/png',
    file_extension: '.png',
  }
  const uploadedDocument: ComposerAttachment = {
    id: 'document-b',
    filename: 'notes.pdf',
    mime_type: 'application/pdf',
    file_extension: '.pdf',
  }
  const node = document.createElement('div')
  const root = createRoot(node)

  function Harness({
    attachments,
    uploadingFiles,
  }: {
    attachments: ComposerAttachment[]
    uploadingFiles: ReadonlyMap<string, { file: File; previewUrl?: string }>
  }) {
    return (
      <ComposerAttachmentBadges
        attachments={attachments}
        errors={new Map()}
        uploadingFiles={uploadingFiles}
        onRemoveAttachment={onRemoveAttachment}
        imageServices={imageServices}
        labels={labels}
      />
    )
  }

  const expectImageTile = (element: Element | null) => {
    expect(element).not.toBeNull()
    expect(element!.classList.contains('w-28')).toBe(true)
    expect(element!.classList.contains('h-[84px]')).toBe(true)
  }
  const expectDocumentTile = (element: Element | null) => {
    expect(element).not.toBeNull()
    expect(element!.classList.contains('w-40')).toBe(true)
    expect(element!.classList.contains('h-[122px]')).toBe(true)
  }

  try {
    await act(async () =>
      root.render(
        <Harness
          attachments={[firstImage, documentAttachment, secondImage]}
          uploadingFiles={
            new Map([
              ['third.png', { file: pendingImage, previewUrl: 'blob:pending-image' }],
              ['notes.pdf', { file: pendingDocument }],
            ])
          }
        />
      )
    )

    const list = node.querySelector<HTMLElement>('[data-testid="attachment-badge-list"]')!
    expect(list.classList.contains('flex')).toBe(true)
    expect(list.classList.contains('overflow-x-auto')).toBe(true)
    expect(list.classList.contains('flex-col')).toBe(false)

    const tiles = Array.from(list.children)
    expect(tiles).toHaveLength(5)
    expect(tiles[0].querySelector('[data-testid="attachment-image-preview-button"]')?.getAttribute('aria-label')).toBe(
      'first.png'
    )
    expect(tiles[1].textContent).toContain('brief.pdf')
    expect(tiles[2].querySelector('[data-testid="attachment-image-preview-button"]')?.getAttribute('aria-label')).toBe(
      'second.png'
    )
    expect(tiles[3].getAttribute('data-testid')).toBe('pending-image-attachment')
    expect(tiles[3].querySelector('img')?.getAttribute('alt')).toBe('third.png')
    expect(tiles[4].getAttribute('data-testid')).toBe('uploading-attachment-badge')
    expect(tiles[4].textContent).toContain('notes.pdf')

    expectImageTile(tiles[0])
    expectDocumentTile(tiles[1])
    expectImageTile(tiles[2])
    expectImageTile(tiles[3])
    expectDocumentTile(tiles[4])
    expect(tiles[3].querySelector('img')?.classList.contains('object-cover')).toBe(true)
    expect(tiles[0].querySelector('[data-testid="attachment-image-preview"]')?.classList.contains('object-cover')).toBe(
      true
    )

    const removeFirstImage = tiles[0].querySelector<HTMLButtonElement>(
      '[data-testid="remove-attachment-button"]'
    )!
    await act(async () => removeFirstImage.click())
    expect(onRemoveAttachment).toHaveBeenCalledExactlyOnceWith('image-a')

    await act(async () =>
      root.render(
        <Harness
          attachments={[
            firstImage,
            documentAttachment,
            secondImage,
            uploadedImage,
            uploadedDocument,
          ]}
          uploadingFiles={new Map()}
        />
      )
    )
    const uploadedTiles = Array.from(list.children)
    expect(uploadedTiles).toHaveLength(5)
    expect(uploadedTiles[3].querySelector('[aria-label="third.png"]')).not.toBeNull()
    expect(uploadedTiles[4].textContent).toContain('notes.pdf')
    expectImageTile(uploadedTiles[3])
    expectDocumentTile(uploadedTiles[4])
  } finally {
    act(() => root.unmount())
    node.remove()
  }
})
