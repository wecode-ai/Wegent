import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { Attachment } from '@/types/api'
import { draftAttachmentsModel, useWorkbenchAttachments } from './useWorkbenchAttachments'

const uploaded = {
  id: -1,
  filename: 'draft.bin',
  file_size: 5,
  mime_type: 'application/octet-stream',
  status: 'ready',
  file_extension: 'bin',
  created_at: '2026-12-31T00:00:00Z',
} as Attachment

function mount(owner: object, scopeKey: string, upload: () => Promise<Attachment>) {
  return renderHook(() =>
    useWorkbenchAttachments(
      { scopeKey, uploadAttachment: upload, deleteAttachment: vi.fn() },
      draftAttachmentsModel(owner)
    )
  )
}

it('keeps an unfinished upload for its assistant only, until it is reset', async () => {
  const owner = {}
  let finish!: (value: Attachment) => void
  const upload = vi.fn(() => new Promise<Attachment>(resolve => (finish = resolve)))
  const first = mount(owner, 'stand-in:first', upload)
  let selection!: Promise<void>
  act(() => {
    selection = first.result.current.handleFileSelect(new File(['draft'], 'draft.bin'))
  })
  first.unmount()

  const second = mount(owner, 'stand-in:second', upload)
  await act(async () => {
    finish(uploaded)
    await selection
  })
  expect(second.result.current.attachments).toEqual([])
  second.unmount()
  expect(mount({}, 'stand-in:first', upload).result.current.attachments).toEqual([])

  const returned = mount(owner, 'stand-in:first', upload)
  expect(returned.result.current.attachments.map(item => item.filename)).toEqual(['draft.bin'])
  act(() => returned.result.current.resetAttachments())
  returned.unmount()
  expect(mount(owner, 'stand-in:first', upload).result.current.attachments).toEqual([])
})
