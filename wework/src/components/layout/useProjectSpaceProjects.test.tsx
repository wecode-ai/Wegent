import { act, renderHook, waitFor } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import type { CloudProject } from '@/api/deliveries'
import type { ProjectSpaceApi } from '@/features/todo/projectSpaceSelection'
import { useProjectSpaceProjects } from './useProjectSpaceProjects'

const project = (id: string, project_store: 'local' | 'backend' = 'local') =>
  ({ id, project_store }) as CloudProject
function source(list: () => Promise<{ items: CloudProject[] }>) {
  return { listCloudProjects: vi.fn(list) } as unknown as ProjectSpaceApi
}

test('merges arriving sources and deduplicates by project and storage identity', async () => {
  let resolve!: (value: { items: CloudProject[] }) => void
  const local = source(async () => ({ items: [project('A')] }))
  const cloud = source(
    () =>
      new Promise(done => {
        resolve = done
      })
  )
  const { result } = renderHook(() => useProjectSpaceProjects(true, [local, cloud]))
  await waitFor(() => expect(result.current.projects).toEqual([project('A')]))
  await act(async () => resolve({ items: [project('A'), project('A', 'backend')] }))
  expect(result.current.projects).toEqual([project('A'), project('A', 'backend')])
  expect(local.listCloudProjects).toHaveBeenCalledTimes(1)
  expect(cloud.listCloudProjects).toHaveBeenCalledTimes(1)
})

test('retains unchanged sources while removing a replaced source and ignoring its late response', async () => {
  let finish!: (value: { items: CloudProject[] }) => void
  const stable = source(async () => ({ items: [project('stable')] }))
  const old = source(
    () =>
      new Promise(done => {
        finish = done
      })
  )
  const fresh = source(async () => ({ items: [project('fresh')] }))
  const { result, rerender } = renderHook(({ apis }) => useProjectSpaceProjects(true, apis), {
    initialProps: { apis: [stable, old] },
  })
  await waitFor(() => expect(result.current.projects).toEqual([project('stable')]))
  rerender({ apis: [stable, fresh] })
  expect(result.current.projects).toEqual([project('stable')])
  await act(async () => finish({ items: [project('old')] }))
  await waitFor(() =>
    expect(result.current.projects).toEqual([project('stable'), project('fresh')])
  )
})

test('inactive lists do no IO and reactivation refreshes the current sources', async () => {
  const refreshed = Promise.withResolvers<{ items: CloudProject[] }>()
  const list = vi
    .fn()
    .mockResolvedValueOnce({ items: [project('first')] })
    .mockReturnValueOnce(refreshed.promise)
  const api = source(list)
  const { result, rerender } = renderHook(({ active }) => useProjectSpaceProjects(active, [api]), {
    initialProps: { active: false },
  })
  expect(list).not.toHaveBeenCalled()
  rerender({ active: true })
  await waitFor(() => expect(result.current.projects).toEqual([project('first')]))
  rerender({ active: false })
  expect(result.current.projects).toEqual([project('first')])
  rerender({ active: true })
  expect(result.current.projects).toEqual([project('first')])
  expect(result.current.byKey.has('local:first')).toBe(false)
  await act(async () => refreshed.resolve({ items: [project('second')] }))
  expect(result.current.byKey.get('local:second')).toEqual(project('second'))
})

test('keeps the previous listing visible when refreshing fails without treating it as current', async () => {
  const refresh = Promise.withResolvers<{ items: CloudProject[] }>()
  const item = project('visible')
  const api = source(
    vi
      .fn()
      .mockResolvedValueOnce({ items: [item] })
      .mockReturnValueOnce(refresh.promise)
  )
  const { result, rerender } = renderHook(({ active }) => useProjectSpaceProjects(active, [api]), {
    initialProps: { active: true },
  })
  await waitFor(() => expect(result.current.byKey.get('local:visible')).toEqual(item))
  rerender({ active: false })
  rerender({ active: true })
  await act(async () => refresh.reject(new Error('Refresh failed')))
  expect(result.current.failed.has(api)).toBe(true)
  expect(result.current.projects).toEqual([item])
  expect(result.current.byKey.has('local:visible')).toBe(false)
})
