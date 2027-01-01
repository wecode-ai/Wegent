// @vitest-environment jsdom
import { act } from 'react'
import { setupTestRoot, queryByTestId } from '../test/setupTestRoot'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AttachmentImageView, type AttachmentImageServices } from './AttachmentImageView'
import { CollaborationTheme } from '../theme'

type Attachment = { id: string; filename: string }
type Image = { url: string; blob?: Blob; release: () => void }
const first = { id: 'A', filename: 'a.png' },
  second = { id: 'B', filename: 'b.png' },
  third = { id: 'C', filename: 'c.png' }
const gallery = [first, second, third]
let services: AttachmentImageServices<Attachment>
function held() {
  const { promise, resolve } = Promise.withResolvers<Image>()
  return { promise, resolve }
}
beforeEach(() => {
  services = {
    identity: attachment => attachment.id,
    load: vi.fn(),
    download: vi.fn(),
    loadImmediately: true,
  }
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const view = setupTestRoot('sync')
async function render(attachment = first) {
  await view.render(
    <CollaborationTheme mode="light">
      <AttachmentImageView
        services={services}
        attachment={attachment}
        galleryAttachments={gallery}
        buttonTestId="preview"
        imageTestId="preview-image"
        loadingTestId="loading"
        errorTestId="failed"
        imageClassName=""
        placeholderClassName=""
      />
    </CollaborationTheme>
  )
}
async function click(id: string) {
  await act(async () => queryByTestId<HTMLButtonElement>(id)!.click())
}

test('releases an image that arrives after its preview is unmounted', async () => {
  const request = held(),
    release = vi.fn()
  vi.mocked(services.load).mockReturnValue(request.promise)
  await render()
  view.renderSync(null)
  await act(async () => request.resolve({ url: 'blob:late', release }))
  expect(release).toHaveBeenCalledTimes(1)
  expect(view.container.querySelector('img')).toBeNull()
})

test('switching attachment identity isolates late results and releases both URL owners', async () => {
  const old = held(),
    current = held(),
    releaseOld = vi.fn(),
    releaseCurrent = vi.fn()
  vi.mocked(services.load).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
  await render()
  await render(second)
  await act(async () => current.resolve({ url: 'blob:B', release: releaseCurrent }))
  await act(async () => old.resolve({ url: 'blob:A', release: releaseOld }))
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:B')
  expect(releaseOld).toHaveBeenCalledTimes(1)
  view.renderSync(null)
  expect(releaseCurrent).toHaveBeenCalledTimes(1)
})

test('the lightbox borrows the preview URL and releases superseded gallery reads independently', async () => {
  const pending = held(),
    releasePreview = vi.fn(),
    releaseOld = vi.fn(),
    releaseCurrent = vi.fn()
  vi.mocked(services.load)
    .mockResolvedValueOnce({ url: 'blob:A', release: releasePreview })
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ url: 'blob:C', release: releaseCurrent })
  await render()
  await click('preview')
  expect(services.load).toHaveBeenCalledTimes(1)
  await click('attachment-image-next')
  await click('attachment-image-next')
  await act(async () => pending.resolve({ url: 'blob:B', release: releaseOld }))
  expect(queryByTestId('attachment-image-lightbox-image')?.getAttribute('src')).toBe('blob:C')
  expect(releaseOld).toHaveBeenCalledTimes(1)
  await click('attachment-image-lightbox-close')
  expect(releaseCurrent).toHaveBeenCalledTimes(1)
  expect(releasePreview).not.toHaveBeenCalled()
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:A')
  view.renderSync(null)
  expect(releasePreview).toHaveBeenCalledTimes(1)
})

test('provides the preview bytes for the selected gallery item and discards stale bytes', async () => {
  const late = held()
  const releaseLate = vi.fn()
  const firstBytes = new Blob(['preview A'])
  const thirdBytes = new Blob(['preview C'])
  const renderLightbox = vi.fn<NonNullable<typeof services.renderLightbox>>(() => null)
  services.renderLightbox = renderLightbox
  vi.mocked(services.load)
    .mockResolvedValueOnce({ url: 'blob:A', blob: firstBytes, release: vi.fn() })
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ url: 'blob:C', blob: thirdBytes, release: vi.fn() })

  await render()
  await click('preview')
  expect(renderLightbox.mock.lastCall?.[0]).toMatchObject({
    attachment: first,
    url: 'blob:A',
    blob: firstBytes,
  })
  await act(async () => renderLightbox.mock.lastCall?.[0].onNext?.())
  await act(async () => renderLightbox.mock.lastCall?.[0].onNext?.())
  await act(async () => late.resolve({ url: 'blob:B', blob: new Blob(['late B']), release: releaseLate }))
  expect(renderLightbox.mock.lastCall?.[0]).toMatchObject({
    attachment: third,
    url: 'blob:C',
    blob: thirdBytes,
  })
  expect(renderLightbox.mock.lastCall?.[0].blob).toBe(thirdBytes)
  expect(releaseLate).toHaveBeenCalledOnce()
})

test('lazy loading uses the current attachment metadata when its identity stays unchanged', async () => {
  const callbacks: IntersectionObserverCallback[] = []
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        callbacks.push(callback)
      }
      observe() {}
      disconnect() {}
    }
  )
  services.loadImmediately = false
  vi.mocked(services.load).mockResolvedValue({ url: 'blob:current', release: vi.fn() })
  await render()
  const renamed = { ...first, filename: 'renamed.png' }
  await render(renamed)
  expect(services.load).not.toHaveBeenCalled()
  await act(async () =>
    callbacks.at(-1)!(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver
    )
  )
  expect(services.load).toHaveBeenCalledExactlyOnceWith(renamed)
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:current')
})
