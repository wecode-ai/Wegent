import { renderHook } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { createScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import type { Attachment } from '@/types/api'
import { useDesktopPaneMessageSequence } from './useDesktopPaneMessageSequence'

test('uploads files again when a sequence is retried after a failed upload', async () => {
  let nextId = 0
  const uploaded = (file: File) =>
    ({
      id: ++nextId,
      filename: file.name,
      file_size: file.size,
      mime_type: 'application/octet-stream',
      file_extension: '',
      status: 'ready',
    }) as unknown as Attachment
  const uploadAttachment = vi.fn(async (file: File) => uploaded(file))
  const { result } = renderHook(() =>
    useDesktopPaneMessageSequence({
      scope: 'blank',
      draftOwner: createScopedDraftStore(),
      normalOnly: false,
      devices: [],
      services: { attachmentApi: { uploadAttachment } } as unknown as WorkbenchServices,
      create: vi.fn(),
    })
  )
  const report = new File(['report'], 'report.xlsx')
  const old = new File(['old'], 'old.xls')
  const batch = {
    id: 'sequence',
    steps: ['one', 'two', 'three'].map(id => ({ id, content: id, mode: 'normal' as const })),
  }
  const drafts = [[report], [report], [old]].map((files, index) => ({
    ...batch.steps[index],
    files,
  }))
  const prepare = result.current!.prepare!

  uploadAttachment
    .mockImplementationOnce(async file => uploaded(file))
    .mockRejectedValueOnce(new Error('Upload failed'))
  await expect(prepare(batch, drafts)).rejects.toThrow('Upload failed')
  expect(uploadAttachment.mock.calls.map(([file]) => file.name)).toEqual(['report.xlsx', 'old.xls'])

  uploadAttachment.mockClear()
  const prepared = await prepare(batch, drafts)

  expect(uploadAttachment.mock.calls.map(([file]) => file.name)).toEqual(['report.xlsx', 'old.xls'])
  expect(prepared.steps[0].attachments?.[0].id).toBe(prepared.steps[1].attachments?.[0].id)
})
