import '@/i18n'
import { act, fireEvent, render, screen } from '@testing-library/react'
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
