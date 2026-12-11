// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, renderHook, waitFor, type RenderHookOptions } from '@testing-library/react'

import { useKnowledgeSidebar } from '@/features/knowledge/document/hooks/useKnowledgeSidebar'
import { getKnowledgeBase, getKnowledgeCatalogPage, updateKnowledgeBase } from '@/apis/knowledge'
import {
  collectNavigationKnowledge,
  toKnowledgeBase,
} from '@/features/knowledge/document/navigation'
import type {
  AllGroupedKnowledgeResponse,
  KnowledgeBase,
  KnowledgeBaseWithGroupInfo,
} from '@/types/knowledge'

const mockGetAllGrouped = jest.fn()
const mockNavigation = jest.fn()
function defaultNavigation() {
  const snapshot = dataset()
  const { knowledge_bases: _, ...organization } = snapshot.organization
  return {
    kind: 'navigation',
    groups: snapshot.groups.map(({ knowledge_bases: _knowledgeBases, ...group }) => group),
    organization,
    summary: { ...snapshot.summary, shared_count: 1, has_code_knowledge_bases: false },
  }
}
function renderGroupedSidebar<Props>(
  hook: (props: Props) => ReturnType<typeof useKnowledgeSidebar>,
  options?: RenderHookOptions<Props>
) {
  const rendered = renderHook(hook, options)
  act(() => rendered.result.current.selectGroups())
  return rendered
}
function firstFixtureLibrary() {
  return toKnowledgeBase(collectNavigationKnowledge(dataset())[0])
}
let mockUser = { id: 1 }
let mockScope = 'backend:session-1'
const mockT = (key: string) => key
jest.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: mockT }) }))
jest.mock('@/apis/client', () => ({
  __esModule: true,
  default: { getCacheScope: () => mockScope },
  ApiError: class ApiError extends Error {
    status: number
    constructor(message: string, status = 500) {
      super(message)
      this.status = status
    }
  },
}))

jest.mock('@/apis/knowledge-base', () => ({
  knowledgeBaseApi: {
    getAllGrouped: (...args: unknown[]) => mockGetAllGrouped(...args),
    getNavigationSummary: (...args: unknown[]) => mockNavigation(...args),
  },
}))

jest.mock('@/apis/knowledge', () => ({
  getKnowledgeBase: jest.fn(),
  getKnowledgeCatalogPage: jest.fn(),
  updateKnowledgeBase: jest.fn(),
}))

beforeEach(() => {
  mockGetAllGrouped.mockReset().mockImplementation(async () => dataset())
  mockNavigation.mockReset().mockImplementation(async () => defaultNavigation())
  jest
    .mocked(getKnowledgeBase)
    .mockReset()
    .mockImplementation(async id => ({ ...firstFixtureLibrary(), id }))
  jest.mocked(updateKnowledgeBase).mockReset()
  jest
    .mocked(getKnowledgeCatalogPage)
    .mockReset()
    .mockImplementation(async (filters, offset) => {
      const items = collectNavigationKnowledge(dataset())
        .filter(row => filters.candidate_ids?.includes(row.id))
        .map(row => ({ ...row, namespace_level: row.namespace_level ?? ('group' as const) }))
      return {
        items,
        total: null,
        returned_count: items.length,
        limit: 50,
        offset,
        has_more: false,
        space_counts: {},
        organization_count: 0,
      }
    })
})

jest.mock('@/features/common/UserContext', () => ({
  useUser: () => ({ user: mockUser }),
}))

describe('useKnowledgeSidebar', () => {
  beforeEach(() => {
    mockUser = { id: 1 }
    mockScope = 'backend:session-1'
    localStorage.clear()
    mockGetAllGrouped.mockReset()
  })

  it('counts group knowledge bases by internal group id rather than display name', async () => {
    const response: AllGroupedKnowledgeResponse = {
      personal: { created_by_me: [], shared_with_me: [] },
      groups: [
        {
          group_name: 'engineering',
          group_display_name: 'Engineering Team',
          kb_count: 1,
          knowledge_bases: [
            {
              id: 1,
              name: 'Architecture',
              description: null,
              kb_type: 'notebook',
              namespace: 'engineering',
              document_count: 0,
              updated_at: '2026-09-22T00:00:00Z',
              created_at: '2026-09-22T00:00:00Z',
              user_id: 1,
              group_id: 'engineering',
              group_name: 'Engineering Team',
              group_type: 'group',
            },
          ],
        },
      ],
      organization: {
        namespace: 'organization',
        display_name: 'Organization',
        kb_count: 0,
        knowledge_bases: [],
      },
      summary: {
        total_count: 1,
        personal_count: 0,
        group_count: 1,
        organization_count: 0,
      },
    }
    mockGetAllGrouped.mockResolvedValue(response)

    const { result } = renderGroupedSidebar(() => useKnowledgeSidebar())

    await waitFor(() => expect(result.current.isGroupsLoading).toBe(false))

    expect(result.current.groups.find(group => group.id === 'group-engineering')?.kbCount).toBe(1)
  })
})

function row(
  id: number,
  overrides: Partial<KnowledgeBaseWithGroupInfo> = {}
): KnowledgeBaseWithGroupInfo {
  return {
    id,
    name: 'Library ' + id,
    description: null,
    kb_type: 'notebook',
    namespace: 'default',
    document_count: 0,
    updated_at: '2026-11-04T00:00:00Z',
    created_at: '2026-11-04T00:00:00Z',
    user_id: 2,
    group_id: 'default',
    group_name: 'Personal',
    group_type: 'personal-shared',
    my_role: 'Reporter',
    ...overrides,
  }
}
function dataset(): AllGroupedKnowledgeResponse {
  return {
    personal: { created_by_me: [row(1, { user_id: 1 })], shared_with_me: [row(2)] },
    groups: ['alpha', 'beta', 'gamma', 'origin'].map(name => ({
      group_name: name,
      group_display_name: name === 'origin' ? 'Real origin' : 'Same display name',
      kb_count: name === 'gamma' ? 0 : 1,
      knowledge_bases:
        name === 'gamma'
          ? []
          : [
              row(3, {
                user_id: 1,
                namespace: 'origin',
                group_type: 'group',
                group_id: name,
                my_role: 'Owner',
              }),
            ],
    })),
    organization: {
      namespace: 'company',
      display_name: 'Company',
      kb_count: 1,
      knowledge_bases: [
        row(4, {
          user_id: 1,
          namespace: 'company',
          group_type: 'organization',
          my_role: 'Owner',
        }),
      ],
    },
    summary: { total_count: 4, personal_count: 2, group_count: 1, organization_count: 1 },
  }
}
function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

describe('relationship navigation and scoped requests', () => {
  beforeEach(() => {
    mockUser = { id: 1 }
    mockScope = 'backend:session-1'
    localStorage.clear()
    mockGetAllGrouped.mockReset()
  })
  it('deduplicates identity, retains every team, classifies across spaces and separates real space', async () => {
    mockGetAllGrouped.mockResolvedValue(dataset())
    const { result } = renderGroupedSidebar(() => useKnowledgeSidebar())
    await waitFor(() => expect(result.current.hasLoaded).toBe(true))
    expect(result.current.allKnowledgeBases.map(kb => kb.id)).toEqual([1, 2, 3, 4])
    expect(result.current.visibleKnowledgeBases.personalCreatedByMe.map(kb => kb.id)).toEqual([
      1, 3,
    ])
    expect(result.current.visibleKnowledgeBases.personalSharedWithMe.map(kb => kb.id)).toEqual([2])
    expect(result.current.allKnowledgeBasesWithGroupInfo.find(kb => kb.id === 3)?.team_ids).toEqual(
      ['alpha', 'beta', 'origin']
    )
    expect(result.current.getKbGroupInfo(result.current.allKnowledgeBases[2]).groupName).toBe(
      'Real origin'
    )
    act(() => result.current.setFilterGroupId('group-beta'))
    expect(result.current.summary?.total_count).toBe(4)
    act(() => result.current.selectGroup('shared'))
    expect(result.current.filterGroupId).toBeNull()
    expect(result.current.groups.find(group => group.id === 'group-gamma')?.kbCount).toBe(0)
  })
  it('clears a revoked catalog-only selection when a refresh revalidates it', async () => {
    const { ApiError } = jest.requireMock('@/apis/client')
    mockGetAllGrouped.mockResolvedValue(dataset())
    const { result } = renderHook(() => useKnowledgeSidebar())
    await waitFor(() => expect(result.current.hasLoaded).toBe(true))
    jest.mocked(getKnowledgeBase).mockResolvedValueOnce({ id: 9 } as never)
    await act(async () => result.current.selectKb({ id: 9, name: 'Catalog only' } as never))
    expect(result.current.selectedKb?.id).toBe(9)

    // A transient failure keeps the selection; a confirmed denial clears it.
    jest.mocked(getKnowledgeBase).mockRejectedValueOnce(new ApiError('offline', 500))
    await act(async () => result.current.refreshAll())
    expect(result.current.selectedKb?.id).toBe(9)
    jest.mocked(getKnowledgeBase).mockRejectedValueOnce(new ApiError('gone', 404))
    await act(async () => result.current.refreshAll())
    expect(result.current.selectedKb).toBeNull()
    expect(result.current.selectedKbId).toBeNull()
    // The workspace shows an unavailable state that Retry can redo.
    expect(result.current.detailRequest).toEqual({ kbId: 9, status: 'error' })
  })

  it('shows a visited library returned by the catalog independently of navigation', async () => {
    mockGetAllGrouped.mockResolvedValue(dataset())
    const catalogRow = {
      ...row(9),
      namespace_level: 'group' as const,
      namespace_display_name: 'Other group',
    }
    const catalog = jest.mocked(getKnowledgeCatalogPage)
    catalog.mockResolvedValueOnce({
      items: [catalogRow],
      total: null,
      returned_count: 1,
      limit: 50,
      offset: 0,
      has_more: false,
      space_counts: {},
      organization_count: 0,
    })
    const { result } = renderHook(() => useKnowledgeSidebar())
    await waitFor(() => expect(result.current.hasLoaded).toBe(true))
    await act(async () => result.current.addRecentAccess(catalogRow))
    await waitFor(() => expect(result.current.recentItems.map(kb => kb.id)).toEqual([9]))
    await act(async () => result.current.refreshAll())
    await waitFor(() => expect(result.current.recentItems).toEqual([]))
  })
  it('finishes grouped loading before a catalog-only revalidation settles', async () => {
    mockGetAllGrouped.mockResolvedValue(dataset())
    const { result } = renderHook(() => useKnowledgeSidebar())
    await waitFor(() => expect(result.current.hasLoaded).toBe(true))
    jest.mocked(getKnowledgeBase).mockResolvedValueOnce({ id: 9 } as never)
    await act(async () => result.current.selectKb({ id: 9, name: 'Catalog only' } as never))
    const detail = pending<never>()
    jest.mocked(getKnowledgeBase).mockReturnValueOnce(detail.promise)
    await act(async () => result.current.refreshAll())
    expect(result.current.isGroupsLoading).toBe(false)
    expect(result.current.selectedKb?.id).toBe(9)
    await act(async () => detail.resolve({ id: 9 } as never))
    expect(result.current.selectedKb?.id).toBe(9)
  })
  it('clears a revoked catalog-only selection while grouped navigation is pending', async () => {
    const { ApiError } = jest.requireMock('@/apis/client')
    mockGetAllGrouped.mockResolvedValue(dataset())
    const { result } = renderHook(() => useKnowledgeSidebar())
    await waitFor(() => expect(result.current.hasLoaded).toBe(true))
    jest.mocked(getKnowledgeBase).mockResolvedValueOnce({ id: 9 } as never)
    await act(async () => result.current.selectKb({ id: 9, name: 'Catalog only' } as never))
    const grouped = pending<ReturnType<typeof dataset>>()
    mockNavigation.mockImplementationOnce(async () => {
      await grouped.promise
      return defaultNavigation()
    })
    jest.mocked(getKnowledgeBase).mockRejectedValueOnce(new ApiError('denied', 403))

    await act(async () => {
      void result.current.refreshAll()
    })

    expect(result.current.isGroupsLoading).toBe(true)
    expect(result.current.selectedKb).toBeNull()
    expect(result.current.detailRequest).toEqual({ kbId: 9, status: 'error' })
    await act(async () => grouped.reject(new Error('navigation unavailable')))
    expect(result.current.selectedKbId).toBeNull()
  })
  it('ignores a delayed denial from a refresh that predates a newer selection', async () => {
    const { ApiError } = jest.requireMock('@/apis/client')
    mockGetAllGrouped.mockResolvedValue(dataset())
    const { result } = renderHook(() => useKnowledgeSidebar())
    await waitFor(() => expect(result.current.hasLoaded).toBe(true))
    jest.mocked(getKnowledgeBase).mockResolvedValue({ id: 9 } as never)
    await act(async () => result.current.selectKb({ id: 9, name: 'Catalog only' } as never))
    const stale = pending<never>()
    jest.mocked(getKnowledgeBase).mockReturnValueOnce(stale.promise)
    await act(async () => result.current.refreshAll())
    // Select another library and then the first one again before the old
    // refresh answers.
    jest.mocked(getKnowledgeBase).mockResolvedValue({ id: 8 } as never)
    await act(async () => result.current.selectKb({ id: 8, name: 'Other' } as never))
    jest.mocked(getKnowledgeBase).mockResolvedValue({ id: 9 } as never)
    await act(async () => result.current.selectKb({ id: 9, name: 'Catalog only' } as never))
    await act(async () => stale.reject(Object.assign(new ApiError('gone', 404))))
    expect(result.current.selectedKb?.id).toBe(9)
  })
  it('names the space of a library shared from a group the user has not joined', async () => {
    const data = dataset()
    data.personal.shared_with_me.push(
      row(5, { namespace: 'unjoined', group_id: 'unjoined', group_name: 'Unjoined' })
    )
    mockGetAllGrouped.mockResolvedValue(data)
    const { result } = renderGroupedSidebar(() => useKnowledgeSidebar())
    await waitFor(() => expect(result.current.hasLoaded).toBe(true))
    const grouped = result.current.allKnowledgeBasesWithGroupInfo.find(kb => kb.id === 5)
    expect(grouped).toBeDefined()
    expect(grouped?.namespace_level ?? null).toBeNull()
    const supplied = {
      ...grouped!,
      namespace_level: 'group' as const,
      namespace_display_name: 'Unjoined Space',
    }
    expect(result.current.getKbGroupInfo(supplied).groupName).toBe('Unjoined Space')
    expect(result.current.getKbGroupInfo(supplied).groupType).toBe('group')
  })
  it('applies the advanced switch consistently to identity and relationship counts', async () => {
    const data = dataset()
    data.personal.created_by_me[0].kb_type = 'code_wiki'
    mockGetAllGrouped.mockResolvedValue(data)
    const { result, rerender } = renderGroupedSidebar(
      ({ advanced }) => useKnowledgeSidebar({ showAdvancedKnowledge: advanced }),
      { initialProps: { advanced: false } }
    )
    await waitFor(() => expect(result.current.hasLoaded).toBe(true))
    expect(result.current.summary?.total_count).toBe(3)
    expect(result.current.visibleKnowledgeBases.personalCreatedByMe).toHaveLength(1)
    rerender({ advanced: true })
    expect(result.current.summary?.total_count).toBe(4)
    expect(result.current.visibleKnowledgeBases.personalCreatedByMe).toHaveLength(2)
  })
  it.each(['user', 'backend', 'session'])(
    'isolates %s changes and rejects late list and detail responses',
    async kind => {
      mockGetAllGrouped.mockResolvedValueOnce(dataset())
      const detail = pending<never>()
      jest.mocked(getKnowledgeBase).mockReturnValueOnce(detail.promise)
      const { result, rerender } = renderHook(() => useKnowledgeSidebar())
      await waitFor(() => expect(result.current.hasLoaded).toBe(true))
      act(() => result.current.selectKb(firstFixtureLibrary()))
      const old = pending<ReturnType<typeof defaultNavigation>>()
      mockNavigation.mockReturnValueOnce(old.promise)
      let refresh!: Promise<void>
      act(() => {
        refresh = result.current.refreshAll()
      })
      const fresh = pending<ReturnType<typeof defaultNavigation>>()
      mockNavigation.mockReturnValueOnce(fresh.promise)
      if (kind === 'user') mockUser = { id: 9 }
      else mockScope = kind + ':new'
      rerender()
      expect(result.current.allKnowledgeBases).toEqual([])
      expect(result.current.selectedKb).toBeNull()
      expect(result.current.recentItems).toEqual([])
      await act(async () => {
        old.resolve(defaultNavigation())
        await refresh
        detail.resolve({ id: 1 } as never)
      })
      expect(result.current.allKnowledgeBases).toEqual([])
      expect(result.current.selectedKb).toBeNull()
      const next = defaultNavigation()
      next.summary.total_count = 0
      await act(async () => fresh.resolve(next))
      expect(result.current.hasLoaded).toBe(true)
      expect(result.current.summary?.total_count).toBe(0)
    }
  )
  it('keeps valid same-scope data on refresh failure, exposes retry and clears revoked selection after success', async () => {
    mockGetAllGrouped.mockResolvedValueOnce(dataset())
    jest.mocked(getKnowledgeBase).mockResolvedValueOnce({ id: 1 } as never)
    const { result } = renderHook(() => useKnowledgeSidebar())
    await waitFor(() => expect(result.current.hasLoaded).toBe(true))
    await act(async () => result.current.selectKb(firstFixtureLibrary()))
    mockNavigation.mockRejectedValueOnce(new Error('offline'))
    await act(async () => result.current.refreshAll())
    expect(result.current.loadError).toBe('offline')
    expect(result.current.summary?.total_count).toBe(4)
    expect(result.current.selectedKb?.id).toBe(1)
    const { ApiError } = jest.requireMock('@/apis/client')
    jest.mocked(getKnowledgeBase).mockRejectedValueOnce(new ApiError('revoked', 403))
    await act(async () => result.current.refreshAll())
    expect(result.current.loadError).toBeNull()
    expect(result.current.selectedKb).toBeNull()
  })
  it('distinguishes initial failure from a successful empty collection', async () => {
    mockNavigation.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useKnowledgeSidebar())
    await waitFor(() => expect(result.current.loadError).toBe('offline'))
    expect(result.current.hasLoaded).toBe(false)
    const empty = defaultNavigation()
    empty.summary.total_count = 0
    mockNavigation.mockResolvedValueOnce(empty)
    await act(async () => result.current.refreshAll())
    expect(result.current.hasLoaded).toBe(true)
    expect(result.current.loadError).toBeNull()
    expect(result.current.summary?.total_count).toBe(0)
  })
})

it.each([
  'clearSelection',
  'selectGroups',
  'selectSourceView',
  'selectAll',
  'selectGroup',
] as const)('ignores a delayed detail after %s', async action => {
  mockUser = { id: 1 }
  mockScope = 'backend:session-1'
  mockGetAllGrouped.mockResolvedValue(dataset())
  const detail = pending<never>()
  jest.mocked(getKnowledgeBase).mockReturnValueOnce(detail.promise)
  const { result } = renderHook(() => useKnowledgeSidebar())
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  act(() => result.current.selectKb(firstFixtureLibrary()))
  act(() => {
    if (action === 'selectGroup') result.current.selectGroup('shared')
    else if (action === 'selectSourceView') result.current.selectSourceView('external')
    else result.current[action]()
  })
  await act(async () => detail.resolve({ id: 1 } as never))
  expect(result.current.selectedKb).toBeNull()
  expect(result.current.selectedKbId).toBeNull()
})

it('rejects old mutation and refresh callbacks after scope changes, including reused library ids', async () => {
  mockUser = { id: 1 }
  mockScope = 'backend:session-1'
  mockGetAllGrouped.mockResolvedValue(dataset())
  const { result, rerender } = renderHook(() => useKnowledgeSidebar())
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  const first = firstFixtureLibrary()
  const mutation = pending<KnowledgeBase>()
  jest.mocked(updateKnowledgeBase).mockReturnValueOnce(mutation.promise)
  const oldSave = result.current.saveKnowledgeBaseSettings(first.id, { kb_type: 'classic' })
  const oldRefresh = result.current.refreshAll
  mockUser = { id: 2 }
  rerender()
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  await act(async () => {
    mutation.resolve({ ...first, kb_type: 'classic' })
    await oldSave
    await oldRefresh()
  })
  await act(async () => result.current.selectKb(first))
  expect(result.current.selectedKb).toMatchObject({ id: first.id, kb_type: 'notebook' })
  expect(result.current.isGroupsLoading).toBe(false)
})

it('updates only the converted library view when another library is selected', async () => {
  mockUser = { id: 1 }
  mockScope = 'backend:session-1'
  mockGetAllGrouped.mockResolvedValueOnce(dataset())
  const { result } = renderGroupedSidebar(() => useKnowledgeSidebar())
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  const [first, second] = result.current.allKnowledgeBases
  jest.mocked(getKnowledgeBase).mockResolvedValueOnce(second)
  await act(async () => result.current.selectKb(second))

  jest
    .mocked(updateKnowledgeBase)
    .mockResolvedValueOnce({ ...first, name: 'Older snapshot', kb_type: 'classic' })
  await act(async () => {
    await result.current.saveKnowledgeBaseSettings(first.id, { kb_type: 'classic' })
  })

  expect(result.current.allKnowledgeBases.find(kb => kb.id === first.id)).toMatchObject({
    name: first.name,
    kb_type: 'classic',
  })
  expect(result.current.selectedKb).toMatchObject({ id: second.id, kb_type: second.kb_type })
})

it('reconciles overlapping saves from the server after the older response arrives last', async () => {
  mockUser = { id: 1 }
  mockScope = 'backend:session-1'
  mockGetAllGrouped.mockResolvedValueOnce(dataset())
  jest.mocked(getKnowledgeBase).mockClear()
  const { result } = renderGroupedSidebar(() => useKnowledgeSidebar())
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  const [first, second] = result.current.allKnowledgeBases
  const older = pending<KnowledgeBase>()
  const newer = pending<KnowledgeBase>()
  jest
    .mocked(updateKnowledgeBase)
    .mockReturnValueOnce(older.promise)
    .mockReturnValueOnce(newer.promise)
  const olderSave = result.current.saveKnowledgeBaseSettings(first.id, { kb_type: 'classic' })
  const newerSave = result.current.saveKnowledgeBaseSettings(first.id, { kb_type: 'notebook' })

  await act(async () => {
    newer.resolve({ ...first, kb_type: 'notebook' })
    await newerSave
  })
  expect(getKnowledgeBase).not.toHaveBeenCalled()
  jest.mocked(getKnowledgeBase).mockResolvedValueOnce({ ...first, kb_type: 'notebook' })
  await act(async () => {
    older.resolve({ ...first, kb_type: 'classic' })
    await olderSave
  })

  expect(getKnowledgeBase).toHaveBeenCalledTimes(1)
  expect(getKnowledgeBase).toHaveBeenCalledWith(first.id, { cache: 'no-store' })
  expect(result.current.allKnowledgeBases.find(kb => kb.id === first.id)?.kb_type).toBe('notebook')
  expect(result.current.allKnowledgeBases.find(kb => kb.id === second.id)?.kb_type).toBe(
    second.kb_type
  )
})

it('keeps the saved view while ignoring a grouped read superseded by detail navigation', async () => {
  mockUser = { id: 1 }
  mockScope = 'backend:session-1'
  mockGetAllGrouped.mockResolvedValueOnce(dataset())
  const { result } = renderGroupedSidebar(() => useKnowledgeSidebar())
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  const [kb] = result.current.allKnowledgeBases
  const detail = pending<KnowledgeBase>()
  const grouped = pending<AllGroupedKnowledgeResponse>()
  jest.mocked(getKnowledgeBase).mockReturnValueOnce(detail.promise)
  mockGetAllGrouped.mockReturnValueOnce(grouped.promise)
  jest.mocked(updateKnowledgeBase).mockResolvedValueOnce({ ...kb, kb_type: 'classic' })
  let refresh!: Promise<void>
  act(() => {
    result.current.selectKb(kb)
    refresh = result.current.refreshAll()
  })
  await act(async () => {
    await result.current.saveKnowledgeBaseSettings(kb.id, { kb_type: 'classic' })
  })

  const response = dataset()
  response.personal.created_by_me[0].name = 'Updated by grouped read'
  await act(async () => {
    detail.resolve({ ...kb, description: 'From detail' })
    grouped.resolve(response)
    await refresh
  })
  expect(result.current.selectedKb).toMatchObject({
    kb_type: 'classic',
    description: 'From detail',
  })
  expect(result.current.allKnowledgeBases[0]).toMatchObject({
    kb_type: 'classic',
    name: kb.name,
  })
  expect(result.current.detailRequest?.status).toBe('ready')
  expect(result.current.isGroupsLoading).toBe(false)
})

it('retries a failed view reconciliation without marking navigation as failed', async () => {
  mockUser = { id: 1 }
  mockScope = 'backend:session-1'
  mockGetAllGrouped.mockResolvedValueOnce(dataset())
  const { result } = renderGroupedSidebar(() => useKnowledgeSidebar())
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  const [kb] = result.current.allKnowledgeBases
  const first = pending<KnowledgeBase>()
  jest
    .mocked(updateKnowledgeBase)
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ ...kb, kb_type: 'classic' })
  jest.mocked(getKnowledgeBase).mockRejectedValueOnce(new Error('offline'))
  const firstSave = result.current.saveKnowledgeBaseSettings(kb.id, { kb_type: 'notebook' })
  await act(async () => {
    await result.current.saveKnowledgeBaseSettings(kb.id, { kb_type: 'classic' })
  })
  await act(async () => {
    first.resolve({ ...kb, kb_type: 'notebook' })
    await firstSave
  })
  expect(result.current.viewRefreshErrors).toEqual([kb.id])
  expect(result.current.loadError).toBeNull()

  jest.mocked(getKnowledgeBase).mockResolvedValueOnce({ ...kb, kb_type: 'classic' })
  await act(async () => result.current.retryViewRefresh(kb.id))
  expect(getKnowledgeBase).toHaveBeenLastCalledWith(kb.id, { cache: 'no-store' })
  expect(result.current.allKnowledgeBases[0].kb_type).toBe('classic')
  expect(result.current.viewRefreshErrors).toEqual([])
})

it('does not resurrect a revoked library from a delayed detail response', async () => {
  mockUser = { id: 1 }
  mockScope = 'backend:session-1'
  mockGetAllGrouped.mockResolvedValueOnce(dataset())
  const detail = pending<never>()
  jest.mocked(getKnowledgeBase).mockReturnValueOnce(detail.promise)
  const { result } = renderHook(() => useKnowledgeSidebar())
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  act(() => result.current.selectKb(firstFixtureLibrary()))
  const { ApiError } = jest.requireMock('@/apis/client')
  jest.mocked(getKnowledgeBase).mockRejectedValueOnce(new ApiError('revoked', 403))
  await act(async () => result.current.refreshAll())
  await act(async () => detail.resolve({ id: 1 } as never))
  expect(result.current.selectedKb).toBeNull()
})

it('keeps an undisclosed namespace unknown instead of inventing a team directory entry', async () => {
  mockUser = { id: 1 }
  mockScope = 'backend:session-1'
  const data = dataset()
  data.groups = []
  data.personal.shared_with_me = [
    row(5, {
      namespace: 'former-team',
    }),
  ]
  mockGetAllGrouped.mockResolvedValue(data)
  const { result } = renderGroupedSidebar(() => useKnowledgeSidebar())
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  expect(result.current.groups.find(group => group.id === 'group-former-team')).toBeUndefined()
  const kb = result.current.visibleKnowledgeBases.personalSharedWithMe.find(item => item.id === 5)
  expect(kb).toMatchObject({
    namespace: 'former-team',
    namespace_level: null,
    namespace_display_name: null,
  })
})

it('removes a confirmed inaccessible library from selection, rows, counts, and recent entries', async () => {
  mockUser = { id: 1 }
  mockScope = 'backend:session-1'
  mockGetAllGrouped.mockResolvedValue(dataset())
  jest.mocked(getKnowledgeBase).mockResolvedValueOnce({ id: 1 } as never)
  const { result } = renderGroupedSidebar(() => useKnowledgeSidebar())
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  await act(async () => result.current.selectKb(firstFixtureLibrary()))
  await waitFor(() => expect(result.current.recentItems.map(kb => kb.id)).toContain(1))
  act(() => result.current.removeInaccessibleKnowledgeBase(1))
  expect(result.current.selectedKb).toBeNull()
  expect(result.current.allKnowledgeBases.map(kb => kb.id)).not.toContain(1)
  expect(result.current.recentItems.map(kb => kb.id)).not.toContain(1)
})

it('cannot restore revoked rows from a refresh issued before the access check', async () => {
  mockUser = { id: 1 }
  mockScope = 'backend:session-1'
  mockGetAllGrouped.mockResolvedValueOnce(dataset())
  const { result } = renderGroupedSidebar(() => useKnowledgeSidebar())
  await waitFor(() => expect(result.current.hasLoaded).toBe(true))
  const old = pending<AllGroupedKnowledgeResponse>()
  mockGetAllGrouped.mockReturnValueOnce(old.promise)
  let request!: Promise<void>
  act(() => {
    request = result.current.refreshAll()
  })
  act(() => result.current.removeInaccessibleKnowledgeBase(1))
  await act(async () => {
    old.resolve(dataset())
    await request
  })
  expect(result.current.allKnowledgeBases.map(kb => kb.id)).not.toContain(1)
  expect(result.current.isGroupsLoading).toBe(false)
})
