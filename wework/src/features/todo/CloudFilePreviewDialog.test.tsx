import '@/i18n'
import { AttachmentPreviewProvider } from '@/components/chat/AttachmentPreviewProvider'
import { AttachmentPreviewContext } from '@/components/chat/AttachmentPreviewContext'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useContext } from 'react'
import { expect, it, vi } from 'vitest'
import { CloudFilePreviewDialog } from './CloudFilePreviewDialog'

it('keeps concurrent download progress and failures with their source across image navigation', async () => {
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const file = (download: Promise<void>) => ({
    filename: 'image.png',
    contentType: 'image/png',
    loadFile: async () => new Blob([], { type: 'image/png' }),
    onDownload: vi.fn(() => download),
    onClose: vi.fn(),
  })
  const a = file(first.promise)
  const b = file(second.promise)
  const { rerender } = render(<CloudFilePreviewDialog {...a} />)
  const download = () => screen.getByTestId('cloud-file-preview-download') as HTMLButtonElement

  fireEvent.click(download())
  rerender(<CloudFilePreviewDialog {...b} />)
  fireEvent.click(download())
  rerender(<CloudFilePreviewDialog {...a} />)
  expect(download().disabled).toBe(true)
  fireEvent.click(download())
  expect(a.onDownload).toHaveBeenCalledOnce()

  await act(async () => second.reject(new Error('Download B failed')))
  expect(screen.queryByRole('alert')).toBeNull()
  await act(async () => first.resolve())
  expect(download().disabled).toBe(false)
  rerender(<CloudFilePreviewDialog {...b} />)
  expect(download().disabled).toBe(false)
  expect(screen.getByRole('alert').textContent).toBe('Download B failed')
})

it('shares the body file-preview flag counter between CloudFilePreviewDialog and AttachmentPreviewProvider', async () => {
  function OpenAttachmentTrigger() {
    const open = useContext(AttachmentPreviewContext)
    return (
      <button
        type="button"
        data-testid="open-attachment-dialog"
        onClick={() =>
          open?.({
            filename: 'note.txt',
            contentType: 'text/plain',
            loadFile: () => new Promise(() => undefined),
          })
        }
      >
        Open
      </button>
    )
  }

  const cloudProps = {
    filename: 'cloud.txt',
    contentType: 'text/plain',
    loadFile: () => new Promise<Blob>(() => undefined),
    onDownload: vi.fn(async () => undefined),
    onClose: vi.fn(),
  }

  const { rerender, unmount } = render(
    <AttachmentPreviewProvider>
      <OpenAttachmentTrigger />
      <CloudFilePreviewDialog {...cloudProps} />
    </AttachmentPreviewProvider>
  )
  try {
    expect(document.body.hasAttribute('data-wework-file-preview-open')).toBe(true)

    fireEvent.click(screen.getByTestId('open-attachment-dialog'))
    await screen.findByTestId('attachment-preview-dialog')
    expect(document.body.hasAttribute('data-wework-file-preview-open')).toBe(true)

    // Closing CloudFilePreviewDialog while AttachmentPreviewProvider is still open must retain the flag.
    rerender(
      <AttachmentPreviewProvider>
        <OpenAttachmentTrigger />
      </AttachmentPreviewProvider>
    )
    expect(screen.queryByTestId('cloud-file-preview-dialog')).toBeNull()
    expect(screen.getByTestId('attachment-preview-dialog')).toBeInTheDocument()
    expect(document.body.hasAttribute('data-wework-file-preview-open')).toBe(true)

    fireEvent.click(screen.getByTestId('attachment-preview-dialog-close'))
    expect(screen.queryByTestId('attachment-preview-dialog')).toBeNull()
    expect(document.body.hasAttribute('data-wework-file-preview-open')).toBe(false)
  } finally {
    unmount()
  }
})
