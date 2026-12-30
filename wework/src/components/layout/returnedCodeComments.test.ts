import { expect, test, vi } from 'vitest'
import { createScopedDraftStore } from '@/features/workbench/scopedDraftStore'
import type { CodeCommentContext } from '@/types/workspace-files'
import { connectCodeComments, returnCodeComments } from './returnedCodeComments'

const comment = (id: string) => ({ id }) as CodeCommentContext

test('keeps one copy of a comment returned twice before its pane mounts', () => {
  const owner = createScopedDraftStore()
  returnCodeComments(owner, 'blank', [comment('shared'), comment('first')])
  returnCodeComments(owner, 'blank', [comment('shared'), comment('queued')])
  const receive = vi.fn()

  connectCodeComments(owner, 'blank', { receive, read: () => [] })

  expect(receive).toHaveBeenCalledOnce()
  expect(receive.mock.calls[0][0].map(({ id }: CodeCommentContext) => id)).toEqual([
    'shared',
    'first',
    'queued',
  ])
})
