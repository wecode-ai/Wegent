import type { ReactNode } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { useBrowserPageTools } from './BrowserPageTools'

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

vi.mock('./browserProfile', () => {
  const display = { fullUrl: true, bookmarks: 'never' }
  return {
    browserDisplay: { subscribe: () => () => undefined, getSnapshot: () => display },
    DEFAULT_BROWSER_DISPLAY: display,
    siteOrigin: (url: string) => new URL(url).origin,
  }
})

vi.mock('./BrowserDialog', () => ({
  BrowserDialog: ({ id, children }: { id: string; children: ReactNode }) => (
    <div data-testid={id}>{children}</div>
  ),
}))

vi.mock('./BrowserSiteRules', () => ({ BrowserSiteRules: () => <div /> }))
vi.mock('./BrowserBookmarkEditor', () => ({
  BookmarkBar: () => null,
  BookmarkPage: () => <div data-testid="browser-bookmark-page" />,
}))

function ToolsHarness({
  url,
  documentId,
  bookmarkRequest = null,
}: {
  url: string
  documentId?: string
  bookmarkRequest?: { id: number; url: string; documentId?: string } | null
}) {
  const tools = useBrowserPageTools({
    active: true,
    documentId,
    url,
    label: 'browser-tab',
    title: 'Test page',
    bookmarkRequest,
    open: () => undefined,
  })
  const open = (testId: string) => () =>
    tools.items.find(item => item.testId === testId)?.onSelect()
  return (
    <div>
      <button data-testid="open-site" onClick={open('workspace-browser-site-item')} />
      <button data-testid="open-bookmark" onClick={open('workspace-browser-bookmark-item')} />
      {tools.content}
    </div>
  )
}

test('clears page dialogs when the browser document or URL changes', () => {
  const firstUrl = 'https://a.example.test/page'
  const secondUrl = 'https://b.example.test/page'
  const { rerender } = render(<ToolsHarness url={firstUrl} documentId="tab@1" />)

  fireEvent.click(screen.getByTestId('open-site'))
  expect(screen.getByTestId('browser-permissions-dialog')).toBeInTheDocument()
  rerender(<ToolsHarness url={secondUrl} documentId="tab@2" />)
  expect(screen.queryByTestId('browser-permissions-dialog')).not.toBeInTheDocument()
  rerender(<ToolsHarness url={firstUrl} documentId="tab@1" />)
  expect(screen.queryByTestId('browser-permissions-dialog')).not.toBeInTheDocument()

  fireEvent.click(screen.getByTestId('open-bookmark'))
  expect(screen.getByTestId('browser-bookmark-page')).toBeInTheDocument()
  rerender(<ToolsHarness url={secondUrl} documentId="tab@2" />)
  expect(screen.queryByTestId('browser-bookmark-page')).not.toBeInTheDocument()
  rerender(<ToolsHarness url={firstUrl} documentId="tab@1" />)
  expect(screen.queryByTestId('browser-bookmark-page')).not.toBeInTheDocument()

  // Same-URL reload and an A -> B -> A pushState before one React commit both change
  // the navigation document identity while leaving the visible URL unchanged.
  fireEvent.click(screen.getByTestId('open-site'))
  expect(screen.getByTestId('browser-permissions-dialog')).toBeInTheDocument()
  rerender(<ToolsHarness url={firstUrl} documentId="tab@3" />)
  expect(screen.queryByTestId('browser-permissions-dialog')).not.toBeInTheDocument()
  rerender(<ToolsHarness url={firstUrl} documentId="tab@1" />)
  expect(screen.queryByTestId('browser-permissions-dialog')).not.toBeInTheDocument()

  fireEvent.click(screen.getByTestId('open-bookmark'))
  expect(screen.getByTestId('browser-bookmark-page')).toBeInTheDocument()
  rerender(<ToolsHarness url={firstUrl} documentId="tab@5" />)
  expect(screen.queryByTestId('browser-bookmark-page')).not.toBeInTheDocument()

  const request = { id: 1, url: firstUrl, documentId: 'tab@6' }
  rerender(<ToolsHarness url={firstUrl} documentId="tab@6" bookmarkRequest={request} />)
  expect(screen.getByTestId('browser-bookmark-page')).toBeInTheDocument()
  rerender(<ToolsHarness url={firstUrl} documentId="tab@7" bookmarkRequest={request} />)
  expect(screen.queryByTestId('browser-bookmark-page')).not.toBeInTheDocument()
})
