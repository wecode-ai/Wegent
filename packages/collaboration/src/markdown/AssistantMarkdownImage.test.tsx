// @vitest-environment jsdom
import { act } from 'react'
import { setupTestRoot } from '../test/setupTestRoot'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantMarkdownImage } from './AssistantMarkdownImage'
import { AssistantMarkdown } from './AssistantMarkdown'
import {
  MarkdownServicesProvider,
  browserMarkdownServices,
  type MarkdownServices,
} from './MarkdownServices'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const view = setupTestRoot('sync')
async function render(src: string, services: Partial<MarkdownServices> = {}) {
  await view.renderSync(
    <MarkdownServicesProvider value={{ ...browserMarkdownServices, ...services }}>
      <AssistantMarkdownImage src={src} alt="Resource" />
    </MarkdownServicesProvider>
  )
}

describe('platform Markdown image resolution', () => {
  it('keeps inline media local and never plays agent audio automatically', async () => {
    const resolveImageUrl = vi.fn()
    await view.renderSync(
      <MarkdownServicesProvider value={{ ...browserMarkdownServices, resolveImageUrl }}>
        <AssistantMarkdown
          content={
            '![audio/wav](wegent://media/audio/wav;base64,YQ==)\n\n![test](wegent://media/image/png;base64,Yg==)\n\n![unsafe](wegent://media/image/svg+xml;base64,Yw==)'
          }
        />
      </MarkdownServicesProvider>
    )
    const audio = view.container.querySelector('audio')
    expect(audio?.getAttribute('src')).toBe('data:audio/wav;base64,YQ==')
    expect(view.container.querySelectorAll('img')).toHaveLength(1)
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(
      'data:image/png;base64,Yg=='
    )
    expect(audio?.autoplay).toBe(false)
    expect(audio?.preload).toBe('none')
    expect(resolveImageUrl).not.toHaveBeenCalled()
  })
  it.each([
    '/api/v1/loop-item-attachments/123/content',
    '/api/v1/loop-item-attachments/image-uuid/content',
    'wegent://attachments/123',
  ])('never routes an Issue source %s to legacy attachments or viewer-local files', async src => {
    const fetchAttachmentBlob = vi.fn().mockRejectedValue(new Error('wrong legacy route'))
    const readLocalFile = vi.fn().mockRejectedValue(new Error('wrong device'))
    const renderMarkdownImage = vi.fn(() => <span>Wrong local image owner</span>)
    await render(src, {
      fetchAttachmentBlob,
      readLocalFile,
      renderMarkdownImage,
    })
    expect(fetchAttachmentBlob).not.toHaveBeenCalled()
    expect(readLocalFile).not.toHaveBeenCalled()
    expect(renderMarkdownImage).not.toHaveBeenCalled()
    expect(view.queryByTestId('assistant-markdown-image-error')).not.toBeNull()
  })
  it('lets the owner resolve relative images without fetching them from the browser origin', async () => {
    const resolveImageUrl = vi.fn().mockResolvedValue('http://127.0.0.1:5000/session/image.png')
    await render('../images/test.png', { resolveImageUrl })
    expect(resolveImageUrl).toHaveBeenCalledWith('../images/test.png')
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(
      'http://127.0.0.1:5000/session/image.png'
    )
  })
  it('preserves resource owners and link navigation when a local image renderer exists', async () => {
    const renderMarkdownImage = vi.fn(() => <span>Wrong local image owner</span>)
    const resolveImageUrl = vi.fn().mockResolvedValue('https://example.test/owned.png')
    await render('/workspace/owned.png', {
      resolveImageUrl,
      renderMarkdownImage,
    })
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(
      'https://example.test/owned.png'
    )
    expect(renderMarkdownImage).not.toHaveBeenCalled()
    const readMarkdownImage = vi.fn().mockResolvedValue(new Blob(['pixels'], { type: 'image/png' }))
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = vi.fn(() => 'blob:owned-image')
        static revokeObjectURL = vi.fn()
      }
    )
    await render('/api/v1/loop-item-attachments/image-uuid/content', {
      readMarkdownImage,
      renderMarkdownImage,
    })
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:owned-image')
    expect(renderMarkdownImage).not.toHaveBeenCalled()
    await view.renderSync(
      <MarkdownServicesProvider value={{ ...browserMarkdownServices, renderMarkdownImage }}>
        <AssistantMarkdown content={'[![linked](/workspace/image.png)](https://example.test/)'} />
      </MarkdownServicesProvider>
    )
    expect(view.container.querySelector('a')?.getAttribute('href')).toBe('https://example.test/')
    expect(renderMarkdownImage).not.toHaveBeenCalled()
  })
  it('passes standard image title entities to the local renderer without replacing the alt label', async () => {
    await view.renderSync(
      <MarkdownServicesProvider
        value={{
          ...browserMarkdownServices,
          renderMarkdownImage: image => (
            <img src="https://example.test/rendered.png" alt={image.alt} title={image.title} />
          ),
        }}
      >
        <AssistantMarkdown
          content={
            '![Generated image](<file:///workspace/image.png> "A &quot;cat&quot;&#10;on a mat")'
          }
        />
      </MarkdownServicesProvider>
    )
    expect(view.container.querySelector('img')?.getAttribute('title')).toBe('A "cat"\non a mat')
    expect(view.container.querySelector('img')?.getAttribute('alt')).toBe('Generated image')
  })
  it('preserves direct desktop image URLs when no platform resolver is supplied', async () => {
    await render('https://example.test/image.png')
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(
      'https://example.test/image.png'
    )
  })
  it('shows the existing image error when the owner cannot load a resource', async () => {
    await render('missing.png', {
      resolveImageUrl: vi.fn().mockRejectedValue(new Error('Device offline')),
    })
    expect(view.queryByTestId('assistant-markdown-image-error')?.textContent).toContain('Resource')
    expect(view.container.querySelector('img')).toBeNull()
  })
  it('does not replace a newer image with a late result from the old document', async () => {
    let complete!: (url: string) => void
    const resolveImageUrl = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            complete = resolve
          })
      )
      .mockResolvedValue('http://127.0.0.1:5000/new.png')
    await render('old.png', { resolveImageUrl })
    await render('new.png', { resolveImageUrl })
    await act(() => complete('http://127.0.0.1:5000/old.png'))
    expect(view.container.querySelector('img')?.getAttribute('src')).toBe(
      'http://127.0.0.1:5000/new.png'
    )
  })
})
