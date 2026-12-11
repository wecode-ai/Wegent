import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import PortableHistoryPage from './portable-history-page'

const cloud = vi.hoisted(() => ({
  isConnected: true,
  apiBaseUrl: 'https://cloud.example/api',
  user: { id: 1 },
}))

vi.mock('@/features/cloud-connection/useCloudConnection', () => ({
  useCloudConnection: () => cloud,
}))

afterEach(() => {
  cloud.user = { id: 1 }
  vi.unstubAllGlobals()
})

const entry = {
  transcriptId: 'original',
  currentSequence: 1,
  updatedAt: '2026-12-04T00:10:00Z',
  title: 'Release notes draft',
}

it('hides plaintext on account change and discards responses from an earlier visit to the same account', async () => {
  const { promise, resolve } = Promise.withResolvers<{
    transcriptId: string
    turnId: string
    sequence: number
    userText: string
    assistantText: string
    status: string
  }>()
  const list = vi.fn(async ({ userId }: { userId: number }) =>
    userId === 1 ? { items: [entry], nextCursor: null } : { items: [], nextCursor: null }
  )
  const read = vi.fn(() => promise)
  vi.stubGlobal('weworkElectronPortableHistory', { list, read })

  const { rerender } = render(<PortableHistoryPage />)
  expect(await screen.findByText(entry.title)).toBeVisible()
  fireEvent.click(await screen.findByTestId('portable-history-row-original'))
  expect(screen.getByTestId('portable-history-detail')).toBeVisible()
  expect(read).toHaveBeenCalledExactlyOnceWith({
    apiBaseUrl: cloud.apiBaseUrl,
    userId: 1,
    sequence: 1,
    transcriptId: 'original',
  })

  cloud.user = { id: 2 }
  rerender(<PortableHistoryPage />)
  expect(screen.queryByTestId('portable-history-detail')).not.toBeInTheDocument()
  expect(screen.queryByText(entry.title)).not.toBeInTheDocument()
  expect(await screen.findByTestId('portable-history-empty')).toBeVisible()

  cloud.user = { id: 1 }
  rerender(<PortableHistoryPage />)
  await screen.findByTestId('portable-history-row-original')
  await act(async () => {
    resolve({
      transcriptId: 'original',
      turnId: 'first',
      sequence: 1,
      userText: 'Previous visit',
      assistantText: 'Must not be shown',
      status: 'completed',
    })
  })
  expect(screen.queryByText('Must not be shown')).not.toBeInTheDocument()
  expect(list).toHaveBeenCalledTimes(3)
})

it('uses the opaque cursor to replace the current page and supports returning to the previous page', async () => {
  const list = vi.fn(async ({ before }: { before?: string }) =>
    before === 'page-2'
      ? { items: [{ ...entry, transcriptId: 'older' }], nextCursor: null }
      : { items: [entry], nextCursor: 'page-2' }
  )
  vi.stubGlobal('weworkElectronPortableHistory', { list, read: vi.fn() })
  render(<PortableHistoryPage />)

  expect(await screen.findByTestId('portable-history-row-original')).toBeVisible()
  fireEvent.click(screen.getByTestId('portable-history-next-page'))
  expect(await screen.findByTestId('portable-history-row-older')).toBeVisible()
  expect(screen.queryByTestId('portable-history-row-original')).not.toBeInTheDocument()
  expect(list).toHaveBeenLastCalledWith({
    before: 'page-2',
    apiBaseUrl: cloud.apiBaseUrl,
    userId: 1,
  })
  fireEvent.click(screen.getByTestId('portable-history-previous-page'))
  expect(await screen.findByTestId('portable-history-row-original')).toBeVisible()
  expect(screen.queryByTestId('portable-history-row-older')).not.toBeInTheDocument()
})
