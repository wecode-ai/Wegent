import { renderHook, waitFor } from '@testing-library/react'
import { getKnowledgeCatalogPage, type KnowledgeCatalogRow } from '@/apis/knowledge'
import { useKnowledgeUrlSync } from '@/features/knowledge/document/hooks/useKnowledgeUrlSync'

jest.mock('@/apis/knowledge', () => ({ getKnowledgeCatalogPage: jest.fn() }))
let mockPathname = '/knowledge/public/工程与算法'
const mockSearchParams = new URLSearchParams()
const mockRouter = { push: jest.fn(), replace: jest.fn() }
jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
  useSearchParams: () => mockSearchParams,
  useRouter: () => mockRouter,
}))

const company: KnowledgeCatalogRow = {
  id: 202,
  name: '工程与算法',
  namespace: 'acme-org',
  namespace_level: 'organization',
  namespace_display_name: 'Acme',
  user_id: 1,
  description: null,
  document_count: 0,
  created_at: '',
  updated_at: '',
  kb_type: 'notebook',
}
const team: KnowledgeCatalogRow = {
  ...company,
  id: 101,
  namespace: 'team',
  namespace_level: 'group',
}
const personal: KnowledgeCatalogRow = {
  ...company,
  id: 303,
  namespace: 'default',
  namespace_level: 'personal',
}
const callbacks = {
  selectKb: jest.fn(),
  selectGroup: jest.fn(),
  selectGroups: jest.fn(),
  selectSourceView: jest.fn(),
  clearSelection: jest.fn(),
}
let rows: KnowledgeCatalogRow[]
const api = jest.mocked(getKnowledgeCatalogPage)
const useUrl = (catalogRevision = 0, catalogAccountId: number | undefined = 7) =>
  useKnowledgeUrlSync({ ...callbacks, catalogAccountId, catalogRevision })

beforeEach(() => {
  jest.clearAllMocks()
  mockPathname = '/knowledge/public/工程与算法'
  for (const key of [...mockSearchParams.keys()]) mockSearchParams.delete(key)
  rows = [team, personal, company]
  api.mockReset().mockImplementation(async (filters, offset) => {
    const items = rows.filter(
      row =>
        (!filters.space_level || row.namespace_level === filters.space_level) &&
        (!filters.space_namespace || row.namespace === filters.space_namespace) &&
        (!filters.exact_name || row.name === filters.exact_name) &&
        (!filters.candidate_ids || filters.candidate_ids.includes(row.id))
    )
    return {
      items,
      total: null,
      returned_count: items.length,
      limit: 2,
      offset,
      has_more: false,
      space_counts: {},
      organization_count: 0,
    }
  })
})

afterEach(() => jest.restoreAllMocks())

it('waits for the account and selects the organization library among same-name results', async () => {
  const { result, rerender } = renderHook(
    ({ hydrated }) =>
      useKnowledgeUrlSync({ ...callbacks, catalogAccountId: hydrated ? 7 : undefined }),
    { initialProps: { hydrated: false } }
  )
  expect(result.current.kbResolution?.status).toBe('loading')
  expect(api).not.toHaveBeenCalled()
  rerender({ hydrated: true })
  await waitFor(() =>
    expect(callbacks.selectKb).toHaveBeenCalledWith(expect.objectContaining({ id: 202 }))
  )
  expect(api).toHaveBeenCalledWith(
    expect.objectContaining({
      exact_name: company.name,
      space_level: 'organization',
      limit: 2,
    }),
    0,
    expect.any(AbortSignal)
  )
})

it('does not select a different scope when the organization library is missing', async () => {
  rows = [team, personal]
  const { result } = renderHook(() => useUrl())
  await waitFor(() => expect(result.current.kbResolution?.status).toBe('not-found'))
  expect(callbacks.selectKb).not.toHaveBeenCalled()
  expect(callbacks.clearSelection).toHaveBeenCalled()
})

it('rejects different IDs and deduplicates the same ID before resolving a name', async () => {
  rows = [company, { ...company, id: 404 }]
  const { result, rerender } = renderHook(({ revision }) => useUrl(revision), {
    initialProps: { revision: 0 },
  })
  await waitFor(() => expect(result.current.kbResolution?.status).toBe('ambiguous'))
  expect(callbacks.selectKb).not.toHaveBeenCalled()
  rows = [company, company]
  rerender({ revision: 1 })
  await waitFor(() =>
    expect(callbacks.selectKb).toHaveBeenCalledWith(expect.objectContaining({ id: 202 }))
  )
})

it('retains the resolved detail across refresh failure and resets retention when the URL changes', async () => {
  mockSearchParams.set('kb', '202')
  const { result, rerender } = renderHook(({ revision }) => useUrl(revision), {
    initialProps: { revision: 0 },
  })
  await waitFor(() => expect(result.current.retainedKbId).toBe(202))
  api.mockRejectedValueOnce(new Error('offline'))
  rerender({ revision: 1 })
  await waitFor(() => expect(result.current.kbResolution?.status).toBe('error'))
  expect(result.current.retainedKbId).toBe(202)
  expect(callbacks.clearSelection).not.toHaveBeenCalled()
  mockSearchParams.set('kb', '404')
  rerender({ revision: 2 })
  expect(result.current.retainedKbId).toBeUndefined()
})

it('carries the clicked ID in its URL and resolves it after refresh', async () => {
  const selected = { ...company, id: 404 }
  rows = [company, selected]
  const push = jest.spyOn(window.history, 'pushState')
  const { result, unmount } = renderHook(() => useUrl())
  result.current.navigateToKbViaHistory(selected, [])
  const url = new URL(String(push.mock.calls[0][2]), 'https://example.com')
  expect(url.searchParams.get('kb')).toBe('404')
  unmount()
  mockSearchParams.set('kb', '404')
  renderHook(() => useUrl())
  await waitFor(() =>
    expect(callbacks.selectKb).toHaveBeenLastCalledWith(expect.objectContaining({ id: 404 }))
  )
})

it('canonicalizes a stale name without losing document or task parameters', async () => {
  const replace = jest.spyOn(window.history, 'replaceState')
  mockPathname = '/knowledge/public/旧名称/folder/doc.md'
  mockSearchParams.set('kb', '202')
  mockSearchParams.set('taskId', '123')
  mockSearchParams.set('documentId', '7')
  renderHook(() => useUrl())
  await waitFor(() => expect(replace).toHaveBeenCalled())
  const url = new URL(String(replace.mock.calls[0][2]), 'https://example.com')
  expect(decodeURIComponent(url.pathname)).toBe('/knowledge/public/工程与算法/folder/doc.md')
  expect(Object.fromEntries(url.searchParams)).toEqual({
    kb: '202',
    taskId: '123',
    documentId: '7',
  })
})

it('clears an unavailable legacy ID selection on the index route', async () => {
  mockPathname = '/knowledge'
  mockSearchParams.set('kb', '999')
  renderHook(() => useUrl())
  await waitFor(() => expect(callbacks.clearSelection).toHaveBeenCalled())
  expect(callbacks.selectKb).not.toHaveBeenCalled()
})
