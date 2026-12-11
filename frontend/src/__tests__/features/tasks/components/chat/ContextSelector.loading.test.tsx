import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import ContextSelector from '@/features/tasks/components/chat/ContextSelector'
import { knowledgeBaseApi } from '@/apis/knowledge-base'
import { taskKnowledgeBaseApi } from '@/apis/task-knowledge-base'

jest.mock('@/apis/knowledge-base', () => ({
  knowledgeBaseApi: { getNavigationSummary: jest.fn() },
}))
jest.mock('@/apis/task-knowledge-base', () => ({
  taskKnowledgeBaseApi: { getBoundKnowledgeBases: jest.fn() },
}))
jest.mock('@/hooks/useTranslation', () => {
  const t = (key: string) => key
  return { useTranslation: () => ({ t }) }
})
jest.mock('@/features/layout/hooks/useMediaQuery', () => ({ useIsMobile: () => false }))
jest.mock('@/features/knowledge/externalKnowledgeSourceRegistry', () => ({
  useExternalKnowledgeSources: () => [],
}))
jest.mock('@/features/common/UserContext', () => ({ useUser: () => ({ user: { id: 1 } }) }))
jest.mock('@/features/tasks/components/chat/KnowledgeSourcePicker', () => ({
  KnowledgeSourcePicker: ({ onOpenGroupSources }: { onOpenGroupSources: () => void }) => (
    <button onClick={onOpenGroupSources}>Groups</button>
  ),
}))

it('loads group metadata only when group sources are opened', async () => {
  jest.mocked(knowledgeBaseApi.getNavigationSummary).mockResolvedValue({
    kind: 'navigation',
    groups: [],
    organization: { namespace: null, display_name: null, kb_count: 0 },
    summary: null,
  })
  jest
    .mocked(taskKnowledgeBaseApi.getBoundKnowledgeBases)
    .mockResolvedValue({ items: [], total: 0, max_limit: 10 })
  const props = {
    onOpenChange: jest.fn(),
    selectedContexts: [],
    onSelect: jest.fn(),
    onDeselect: jest.fn(),
    onReplaceContexts: jest.fn(),
    taskId: 10,
    isGroupChat: true,
    children: <button>Knowledge</button>,
  }
  const { rerender } = render(<ContextSelector {...props} open={false} />)
  expect(knowledgeBaseApi.getNavigationSummary).not.toHaveBeenCalled()
  expect(taskKnowledgeBaseApi.getBoundKnowledgeBases).not.toHaveBeenCalled()
  rerender(<ContextSelector {...props} open />)
  expect(knowledgeBaseApi.getNavigationSummary).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Groups' }))
  await waitFor(() => expect(knowledgeBaseApi.getNavigationSummary).toHaveBeenCalledTimes(1))
  expect(taskKnowledgeBaseApi.getBoundKnowledgeBases).toHaveBeenCalledWith(10)
  rerender(<ContextSelector {...props} open={false} />)
  rerender(<ContextSelector {...props} open taskId={11} />)
  expect(knowledgeBaseApi.getNavigationSummary).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Groups' }))
  await waitFor(() => expect(knowledgeBaseApi.getNavigationSummary).toHaveBeenCalledTimes(2))
  expect(taskKnowledgeBaseApi.getBoundKnowledgeBases).toHaveBeenLastCalledWith(11)
})
