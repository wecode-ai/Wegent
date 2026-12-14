import '@/i18n'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import { createCloudArchiveCache } from '@/api/hybrid/cloudArchiveCache'
import { archivedReceiptItems } from '@/features/workbench/runtimeTaskArchive'
import { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
import {
  notifyWorkbenchArchivesChanged,
  publishRuntimeArchives,
} from '@/features/workbench/workbenchCloudDataEvents'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { archivedItem, archivedItemAt } from './archivedConversations.testFixtures'
import { ArchivedConversationsSettingsPage } from './ArchivedConversationsSettingsPage'
import {
  getArchivedBulkDeleteProgress,
  resetArchivedConversationsSettingsStateForTest,
} from '@/components/settings/archivedConversationsSettingsState'

const host = vi.hoisted(() => ({
  harness: vi.fn(),
  restoreHarness: vi.fn(),
  deleteHarness: vi.fn(),
  changed: vi.fn(),
}))
vi.mock('@/lib/local-terminal', () => ({
  listArchivedLocalHarnessSessions: host.harness,
  unarchiveLocalHarnessSession: host.restoreHarness,
  deleteArchivedLocalHarnessSession: host.deleteHarness,
  notifyLocalHarnessSessionsChanged: host.changed,
}))
function source(items = [archivedItem]) {
  const list = vi.fn().mockResolvedValue({ items, projectGroups: [], total: items.length })
  const restore = vi.fn().mockResolvedValue({ accepted: true, taskId: archivedItem.taskId })
  const remove = vi.fn().mockResolvedValue({ accepted: true, taskId: archivedItem.taskId })
  const bulk = vi.fn().mockResolvedValue({ results: [] })
  const api = {
    listArchivedConversations: list,
    unarchiveConversation: restore,
    deleteArchivedConversation: remove,
    deleteArchivedConversationsBulk: bulk,
  } as unknown as NonNullable<WorkbenchServices['runtimeWorkApi']>
  return { api, list, restore, remove, bulk }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}
beforeEach(() => {
  resetArchivedConversationsSettingsStateForTest()
  host.harness.mockReset().mockResolvedValue([])
})

test('keeps runtime records visible while another archive source is loading', async () => {
  const pending = deferred<[]>()
  host.harness.mockReturnValue(pending.promise)
  const current = source()
  render(<ArchivedConversationsSettingsPage api={current.api} />)
  expect(await screen.findByText('Greet user')).toBeInTheDocument()
  expect(screen.getByTestId('archived-loading')).toBeInTheDocument()
  expect(screen.getByTestId('archived-bulk-delete-button')).toBeDisabled()
  await act(async () => pending.resolve([]))
  await waitFor(() => expect(screen.getByTestId('archived-bulk-delete-button')).toBeEnabled())
  expect(screen.queryByTestId('archived-loading')).not.toBeInTheDocument()
})

test('inserts accepted rows once during an older read without refetching either archive source', async () => {
  const current = source()
  const pending = deferred<{ items: (typeof archivedItem)[] }>()
  current.list.mockReturnValueOnce(pending.promise)
  render(<ArchivedConversationsSettingsPage api={current.api} />)
  await waitFor(() => expect(current.list).toHaveBeenCalledOnce())
  const incoming = archivedItemAt(2, { updatedAt: '2026-07-01T00:00:00Z' })
  act(() => publishRuntimeArchives(current.api, () => [incoming]))
  expect(screen.getByText(incoming.title)).toBeInTheDocument()
  await act(async () => pending.resolve({ items: [archivedItem] }))
  const newest = archivedItemAt(3, { updatedAt: '2026-08-01T00:00:00Z' })
  act(() => publishRuntimeArchives(current.api, () => [incoming, newest]))
  expect(screen.getAllByTestId(/^archived-item-/).map(row => row.textContent)).toEqual([
    expect.stringContaining(newest.title),
    expect.stringContaining(incoming.title),
    expect.stringContaining(archivedItem.title),
  ])
  expect(current.list).toHaveBeenCalledOnce()
  expect(host.harness).toHaveBeenCalledOnce()
  act(notifyWorkbenchArchivesChanged)
  await waitFor(() => expect(screen.queryByText(incoming.title)).not.toBeInTheDocument())
  expect(screen.queryByText(newest.title)).not.toBeInTheDocument()
  expect(screen.getByText(archivedItem.title)).toBeInTheDocument()
})

test('keeps cloud and local rows through a failed refresh and retries without a notification loop', async () => {
  const cache = createCloudArchiveCache(notifyWorkbenchArchivesChanged)
  const current = source()
  const local = { items: [archivedItem], total: 1, projectGroups: [] }
  const cloud = (index: number) => ({
    ...local,
    items: [archivedItemAt(index, { source: 'cloud', deviceId: 'remote' })],
  })
  const pending = Promise.withResolvers<ReturnType<typeof cloud>>()
  const load = vi
    .fn()
    .mockResolvedValueOnce(cloud(2))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(cloud(3))
  current.list.mockImplementation((_, options) => cache.read('all', local, load, options))
  render(<ArchivedConversationsSettingsPage api={current.api} />)
  await screen.findByText('Archived conversation 2')
  cache.invalidate()
  act(notifyWorkbenchArchivesChanged)
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
  expect(screen.getByText('Archived conversation 2')).toBeInTheDocument()
  await act(async () => pending.reject(new Error('Cloud unavailable')))
  const retry = await screen.findByTestId('archived-retry')
  expect(screen.getByText('Greet user')).toBeInTheDocument()
  expect(screen.getByText('Archived conversation 2')).toBeInTheDocument()
  expect(screen.getByTestId('archived-bulk-delete-button')).toBeDisabled()
  expect(load).toHaveBeenCalledTimes(2)
  const localRead = Promise.withResolvers<typeof local>()
  current.list.mockImplementationOnce(async (_, options) =>
    cache.read('all', await localRead.promise, load, options)
  )
  const previousReads = current.list.mock.calls.length
  fireEvent.click(retry)
  fireEvent.click(retry)
  expect(current.list).toHaveBeenCalledTimes(previousReads + 1)
  await act(async () => localRead.resolve(local))
  await screen.findByText('Archived conversation 3')
  expect(screen.queryByText('Archived conversation 2')).not.toBeInTheDocument()
  expect(screen.queryByTestId('archived-error')).not.toBeInTheDocument()
  expect(load).toHaveBeenCalledTimes(3)
})

test('ends pending cloud feedback if the notified archive read fails and allows retry', async () => {
  const current = source()
  current.list
    .mockResolvedValueOnce({ items: [archivedItem], cloudStatus: 'loading' })
    .mockRejectedValueOnce(new Error('Runtime unavailable'))
  render(<ArchivedConversationsSettingsPage api={current.api} />)
  await screen.findByText('Greet user')
  expect(screen.getByTestId('archived-loading')).toBeInTheDocument()
  act(notifyWorkbenchArchivesChanged)
  const retry = await screen.findByTestId('archived-retry')
  expect(screen.getByTestId('archived-error')).toHaveTextContent('Runtime unavailable')
  expect(screen.queryByTestId('archived-loading')).not.toBeInTheDocument()
  expect(screen.getByText('Greet user')).toBeInTheDocument()
  fireEvent.click(retry)
  await waitFor(() => expect(screen.getByTestId('archived-bulk-delete-button')).toBeEnabled())
  expect(screen.queryByTestId('archived-error')).not.toBeInTheDocument()
})

test('project deletion includes a worktree receipt but never a different same-name workspace', async () => {
  const other = archivedItemAt(2, {
    projectKey: '/other/weekly-mail',
    workspacePath: '/other/weekly-mail',
  })
  const address = { deviceId: archivedItem.deviceId, taskId: 'worktree-task' }
  const [incoming] = archivedReceiptItems(
    [
      {
        address,
        response: {
          accepted: true,
          taskId: address.taskId,
          workspacePath: '/worktree/branch',
          projectKey: 'project-1',
          projectName: 'Renamed',
        },
      },
    ],
    null,
    new RuntimeTaskLifecycleStore(null)
  )
  const current = source()
  current.list
    .mockResolvedValueOnce({ items: [archivedItem, other] })
    .mockResolvedValue({ items: [other] })
  current.bulk.mockResolvedValue({
    results: [archivedItem, incoming].map(item => ({ taskId: item.taskId, deleted: true })),
  })
  render(<ArchivedConversationsSettingsPage api={current.api} />)
  await screen.findByText(archivedItem.title)
  act(() => publishRuntimeArchives(current.api, () => [incoming]))
  const group = within(screen.getByText(archivedItem.title).closest('section')!)
  expect(group.queryByText(other.title)).not.toBeInTheDocument()
  expect(group.getByText(incoming.title)).toBeInTheDocument()
  fireEvent.click(group.getByTestId('archived-project-actions-weekly-mail'))
  fireEvent.click(await screen.findByTestId('archived-delete-project-weekly-mail'))
  fireEvent.click(screen.getByTestId('archived-project-delete-confirm-dialog-confirm-button'))
  await waitFor(() => expect(getArchivedBulkDeleteProgress()?.running).toBe(false))
  expect(current.bulk).toHaveBeenCalledExactlyOnceWith({
    items: [archivedItem, incoming].map(({ taskId, workspacePath }) =>
      expect.objectContaining({ taskId, workspacePath })
    ),
  })
  expect(screen.getByText(other.title)).toBeInTheDocument()
})

test('large archive updates keep rows bounded and offscreen items searchable', async () => {
  const items = Array.from({ length: 4000 }, (_, index) =>
    archivedItemAt(index, {
      projectKey: index < 2000 ? 'large' : String(index),
      projectName: index < 2000 ? 'Large' : String(index),
    })
  )
  const current = source(items)
  render(<ArchivedConversationsSettingsPage api={current.api} />)
  await screen.findByText(items[0].title)
  expect(screen.getAllByTestId(/^archived-item-/).length).toBeLessThan(50)
  const receipt = archivedItemAt(4001, { updatedAt: '2026-08-01T00:00:00Z' })
  act(() => publishRuntimeArchives(current.api, () => [receipt]))
  expect(screen.getByText(receipt.title)).toBeInTheDocument()
  expect(screen.getAllByTestId(/^archived-item-/).length).toBeLessThan(50)
  const list = screen.getByText(receipt.title).closest('section')!.parentElement!
  // Move past the large project into the region of single-task groups.
  vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -200000, 760, 430000))
  fireEvent.scroll(list.parentElement!)
  expect(screen.queryByText(receipt.title)).not.toBeInTheDocument()
  expect(screen.getAllByTestId(/^archived-group-count-/).length).toBeGreaterThan(1)
  expect(screen.getAllByTestId(/^archived-item-/).length).toBeLessThan(50)
  const last = items[items.length - 1]
  fireEvent.change(screen.getByTestId('archived-search-input'), { target: { value: last.title } })
  expect(screen.getByText(last.title)).toBeInTheDocument()
  expect(current.list).toHaveBeenCalledTimes(1)
})

test('verifies a local project deletion during a cloud outage without losing cloud rows', async () => {
  const current = source()
  const remote = archivedItemAt(2, { source: 'cloud', deviceId: 'remote', projectName: 'remote' })
  current.list.mockResolvedValueOnce({ items: [archivedItem, remote], cloudStatus: 'failed' })
  current.list.mockImplementation(async request => {
    if (request.source !== 'local') throw new Error('Cloud unavailable')
    return { items: [] }
  })
  current.bulk.mockResolvedValueOnce({ results: [{ taskId: archivedItem.taskId, deleted: true }] })
  render(<ArchivedConversationsSettingsPage api={current.api} />)
  await screen.findByTestId('archived-retry')
  expect(screen.getByTestId('archived-bulk-delete-button')).toBeDisabled()
  fireEvent.click(screen.getByTestId('archived-project-actions-weekly-mail'))
  fireEvent.click(await screen.findByTestId('archived-delete-project-weekly-mail'))
  fireEvent.click(screen.getByTestId('archived-project-delete-confirm-dialog-confirm-button'))
  await waitFor(() => expect(getArchivedBulkDeleteProgress()?.running).toBe(false))
  expect(screen.queryByTestId('archived-operation-error')).not.toBeInTheDocument()
  expect(screen.queryByText('Greet user')).not.toBeInTheDocument()
  expect(screen.getByText('Archived conversation 2')).toBeInTheDocument()
  expect(screen.getByTestId('archived-retry')).toBeInTheDocument()
})

test('closes an old delete confirmation and hides old records when the API owner changes', async () => {
  const old = source(),
    current = source([archivedItemAt(2)])
  const { rerender } = render(<ArchivedConversationsSettingsPage api={old.api} />)
  await screen.findByText('Greet user')
  fireEvent.click(screen.getByTestId('archived-delete-button-device-1-codex-1'))
  expect(screen.getByTestId('archived-delete-confirm-dialog')).toBeInTheDocument()
  rerender(<ArchivedConversationsSettingsPage api={current.api} />)
  expect(screen.queryByTestId('archived-delete-confirm-dialog')).not.toBeInTheDocument()
  expect(screen.queryByText('Greet user')).not.toBeInTheDocument()
  await screen.findByText('Archived conversation 2')
  expect(old.remove).not.toHaveBeenCalled()
  expect(current.remove).not.toHaveBeenCalled()
})

test('keeps a refused single deletion visible and permits an explicit confirmation retry', async () => {
  const current = source()
  current.remove.mockResolvedValueOnce({ accepted: false, error: 'Deletion refused' })
  render(<ArchivedConversationsSettingsPage api={current.api} />)
  await screen.findByText('Greet user')
  fireEvent.click(screen.getByTestId('archived-delete-button-device-1-codex-1'))
  fireEvent.click(screen.getByTestId('archived-delete-confirm-dialog-confirm-button'))
  const dialog = screen.getByTestId('archived-delete-confirm-dialog')
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('Deletion refused')
  expect(screen.getByText('Greet user')).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('archived-delete-confirm-dialog-confirm-button'))
  await waitFor(() =>
    expect(screen.queryByTestId('archived-delete-confirm-dialog')).not.toBeInTheDocument()
  )
  expect(screen.queryByText('Greet user')).not.toBeInTheDocument()
  expect(current.remove).toHaveBeenCalledTimes(2)
})

test('does not report a refused restore as successful or refresh the sidebar', async () => {
  const current = source(),
    refresh = vi.fn()
  current.restore.mockResolvedValueOnce({ accepted: false, error: 'Restore refused' })
  render(<ArchivedConversationsSettingsPage api={current.api} onRefreshWorkLists={refresh} />)
  await screen.findByText('Greet user')
  fireEvent.click(screen.getByTestId('archived-unarchive-button-device-1-codex-1'))
  expect(await screen.findByTestId('archived-error')).toHaveTextContent('Restore refused')
  expect(screen.getByText('Greet user')).toBeInTheDocument()
  expect(screen.queryByTestId('archived-view-now-button')).not.toBeInTheDocument()
  expect(refresh).not.toHaveBeenCalled()
})

test('does not publish an old restore completion or refresh another API owner', async () => {
  const old = source(),
    current = source([archivedItemAt(2)]),
    refresh = vi.fn()
  const pending = deferred<{ accepted: boolean; taskId: string }>()
  old.restore.mockReturnValue(pending.promise)
  const { rerender } = render(
    <ArchivedConversationsSettingsPage api={old.api} onRefreshWorkLists={refresh} />
  )
  await screen.findByText('Greet user')
  fireEvent.click(screen.getByTestId('archived-unarchive-button-device-1-codex-1'))
  rerender(<ArchivedConversationsSettingsPage api={current.api} onRefreshWorkLists={refresh} />)
  await screen.findByText('Archived conversation 2')
  await act(async () => pending.resolve({ accepted: true, taskId: archivedItem.taskId }))
  expect(screen.queryByTestId('archived-view-now-button')).not.toBeInTheDocument()
  expect(refresh).not.toHaveBeenCalled()
})

test('releases foreground operation ownership after a failed view action', async () => {
  const current = source([archivedItem, archivedItemAt(2)])
  const open = vi.fn().mockRejectedValueOnce(new Error('Open failed'))
  const refresh = vi.fn().mockResolvedValue(undefined)
  render(
    <ArchivedConversationsSettingsPage
      api={current.api}
      onRefreshWorkLists={refresh}
      onOpenRuntimeTask={open}
    />
  )
  await screen.findByText('Greet user')
  current.list.mockResolvedValueOnce({ items: [archivedItemAt(2)], projectGroups: [], total: 1 })
  fireEvent.click(screen.getByTestId('archived-unarchive-button-device-1-codex-1'))
  await screen.findByTestId('archived-view-now-button')
  fireEvent.click(screen.getByTestId('archived-view-now-button'))
  await waitFor(() => expect(screen.getByTestId('archived-error')).toHaveTextContent('Open failed'))
  current.list.mockResolvedValueOnce({ items: [], projectGroups: [], total: 0 })
  fireEvent.click(screen.getByTestId('archived-unarchive-button-device-1-codex-2'))
  await waitFor(() => expect(current.restore).toHaveBeenCalledTimes(2))
})

test('finishes a confirmed bulk deletion after the page closes', async () => {
  const current = source([archivedItem, archivedItemAt(2)])
  const pending = deferred<{ results: Array<{ taskId: string; deleted: boolean }> }>()
  current.bulk.mockReturnValueOnce(pending.promise)
  const { unmount } = render(<ArchivedConversationsSettingsPage api={current.api} />)
  await screen.findByText('Greet user')
  fireEvent.click(screen.getByTestId('archived-bulk-delete-button'))
  fireEvent.click(screen.getByTestId('archived-bulk-delete-confirm-dialog-confirm-button'))
  expect(current.bulk).toHaveBeenCalledTimes(1)
  current.list.mockResolvedValue({ items: [], projectGroups: [], total: 0 })
  unmount()
  await act(async () =>
    pending.resolve({
      results: [
        { taskId: archivedItem.taskId, deleted: true },
        { taskId: 'codex-2', deleted: true },
      ],
    })
  )
  await waitFor(() => expect(getArchivedBulkDeleteProgress()?.running).toBe(false))
  expect(getArchivedBulkDeleteProgress()?.completed).toBe(2)
})
