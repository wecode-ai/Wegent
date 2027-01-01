import type { LegendListRef } from '@legendapp/list/react-native'
import { act, type ReactTestRenderer } from 'react-test-renderer'
import { Image } from 'react-native'
import { expect, it, vi } from 'vitest'
import { chatReducer } from '@/domain/chatReducer'
import { composerAttachment } from '@/domain/composerAttachment'
import { submittedAttachment } from '@/domain/mobileUploadPreview'
import { attachmentFallbackMessage } from '@/domain/runtimeUserMessage'
import type { HistoryFixture } from './messageListHistoryCases'
import type { MobileFilePreviewActions } from './files/FilePreviewContext'

export function attachmentViewport(fixture: HistoryFixture) {
  const layout = {
    scroll: 0,
    scrollLength: 240,
    positionByKey: () => 20,
    listen: () => () => {},
    listenToPosition: () => () => {},
  }
  fixture.listRef.current = { getState: () => layout } as unknown as LegendListRef
  return {
    place(id: string, y: number) {
      const strip = fixture.renderer.root.findByProps({ testID: 'message-attachments-' + id })
      return act(() => strip.props.onLayout({ nativeEvent: { layout: { y } } }))
    },
    scroll(offset: number) {
      layout.scroll = offset
      return act(() => fixture.boundary.list.mock.lastCall![0].onScroll({}))
    },
  }
}

export async function swipeStack(renderer: ReactTestRenderer, dx: number, cancel = false) {
  const pan = renderer.root.findByProps({ testID: 'message-image-stack-user' }).props
  const event = (pageX: number) => ({ nativeEvent: { pageX, touches: [{}] } })
  pan.onStartShouldSetPanResponderCapture(event(200))
  const gesture = { dx, dy: 1, numberActiveTouches: 1, moveX: 200 + dx, vx: 0 }
  expect(pan.onMoveShouldSetPanResponderCapture(event(200 + dx), gesture)).toBe(true)
  await act(() => pan.onPanResponderGrant(event(200 + dx / 2)))
  await act(() => pan.onPanResponderMove(event(200 + dx), gesture))
  await act(() =>
    cancel ? pan.onPanResponderTerminate() : pan.onPanResponderRelease(event(200 + dx), gesture)
  )
}

export function messageImageStackCases(fixture: HistoryFixture) {
  const { preview, user, render, button } = fixture
  it.each(['user', 'assistant'] as const)(
    'reuses %s attachment groups after recycling and reclassifies replacement arrays',
    async role => {
      let offscreenReads = 0
      const attachments = Array.from({ length: 128 }, (_, id) => ({
        id,
        get filename() {
          if (id >= 3) offscreenReads++
          return id + '.png'
        },
        get mime_type() {
          if (id >= 3) offscreenReads++
          return 'image/png'
        },
        file_size: 5,
        file_extension: '.png',
        status: 'ready' as const,
        created_at: '',
      }))
      const content = role === 'user' ? attachmentFallbackMessage(attachments) : 'Reply'
      const message = { ...fixture[role], content, attachments }
      await render([message])
      const initialReads = offscreenReads
      for (const text of [content, 'Updated', content]) {
        await render([])
        await render([{ ...message, content: text }])
        expect(offscreenReads).toBe(initialReads)
        expect(button(`message-attachment-${message.id}-0`)).toBeDefined()
        if (role === 'user') expect(Boolean(button('message-user'))).toBe(text !== content)
      }
      const document = {
        ...attachments.at(-1)!,
        filename: 'notes.txt',
        file_extension: '.txt',
        mime_type: 'text/plain',
      }
      await render([{ ...message, attachments: [...attachments.slice(0, -1), document] }])
      expect(
        button(`message-attachment-${message.id}-${document.id}`).props.accessibilityLabel
      ).toBe('notes.txt')
      if (role === 'user') expect(button('message-user')).toBeDefined()
    }
  )

  it('keeps files out of image navigation, text below the deck and the last viewed image on top', async () => {
    const openAttachment = vi.fn()
    preview.current = { target: null, openAttachment } as unknown as MobileFilePreviewActions
    const image = {
      id: 1,
      filename: 'a.png',
      file_size: 5,
      mime_type: 'image/png',
      file_extension: '.png',
      status: 'ready' as const,
      created_at: '',
    }
    const other = { ...image, id: 2, filename: 'b.png' }
    const file = {
      ...image,
      id: 3,
      filename: 'data.txt',
      mime_type: 'text/plain',
      file_extension: '.txt',
    }
    await render([{ ...user, attachments: [image, file, other, { ...file, id: 4 }] }])
    const root = fixture.renderer.root
    const strip = root.findByProps({ testID: 'message-files-user' })
    expect(strip.props.horizontal).toBe(true)
    expect(strip.props.keyboardShouldPersistTaps).toBe('handled')
    const ids = root
      .findAll(node => typeof node.type === 'string' && !!node.props.testID)
      .map(node => node.props.testID)
    expect(ids.indexOf('message-attachments-user')).toBeLessThan(ids.indexOf('message-user'))
    const pan = root.findByProps({ testID: 'message-image-stack-user' }).props
    pan.onStartShouldSetPanResponderCapture({ nativeEvent: { pageX: 200, touches: [{}] } })
    expect(
      pan.onMoveShouldSetPanResponderCapture({}, { dx: 20, dy: 40, numberActiveTouches: 1 })
    ).toBe(false)
    await swipeStack(fixture.renderer, -12)
    await swipeStack(fixture.renderer, -70, true)
    await act(() => button('message-attachment-user-1').props.onPress())
    const gallery = openAttachment.mock.lastCall![1]
    expect(gallery.images).toEqual([image, other])
    // Simulate LegendList recycling the row while the modal stays open.
    await render([])
    await render([{ ...user, attachments: [image, file, other] }])
    await act(() => gallery.onSelect(1))
    await act(() => button('message-attachment-user-2').props.onPress())
    expect(openAttachment.mock.lastCall![1].index).toBe(1)
    await act(() => button('message-attachment-user-3').props.onPress())
    expect(openAttachment).toHaveBeenLastCalledWith(file)
    await render([{ ...user, attachments: [image, other] }], { dataKey: 'different-conversation' })
    expect(button('message-attachment-user-1')).toBeDefined()
  })

  it('stacks ten images in send order and opens each original even if a picker thumbnail expires', async () => {
    const openAttachment = vi.fn()
    const acquireImage = vi.fn()
    preview.current = {
      target: null,
      openAttachment,
      acquireImage,
      acquireAttachmentImage: acquireImage,
    } as unknown as MobileFilePreviewActions
    const attachments = Array.from({ length: 10 }, (_, id) => {
      const name = 'photo-' + id + '.png'
      const mimeType = 'image/png'
      return submittedAttachment(
        composerAttachment(
          { id, filename: name, fileSize: 100, mimeType },
          { name, mimeType, uri: `file:///picker/${name}` }
        )
      )
    })
    const messages = chatReducer([], {
      type: 'optimistic-user',
      id: user.id,
      content: '看',
      createdAt: 1,
      attachments,
    })
    const viewport = attachmentViewport(fixture)
    await render(messages)
    const strip = fixture.renderer.root.findByProps({ testID: 'message-attachments-user' })
    const swipe = (dx: number) => swipeStack(fixture.renderer, dx)
    expect(strip.findAllByType('Text' as never)).toHaveLength(0)
    const tile = () => strip.findByProps({ accessibilityRole: 'button' })
    await viewport.place(user.id, 0)
    for (const index of [9, 0, 9, 0]) {
      await swipe(index ? 75 : -75)
      expect(tile().findByType(Image).props.source.uri).toBe(attachments[index].local_preview_url)
      expect(strip.findAllByType(Image)).toHaveLength(3)
      await viewport.scroll(500)
      expect(strip.findAllByType(Image)).toHaveLength(0)
      await viewport.scroll(0)
    }
    await act(() => tile().findByType(Image).props.onError())
    expect(tile().findByType('Icon' as never).props.name).toBe('image-outline')
    expect(acquireImage).not.toHaveBeenCalled()
    for (const [index, file] of attachments.entries()) {
      expect(tile().props.accessibilityLabel).toBe(`预览 ${file.filename}`)
      if (index) expect(tile().findByType(Image).props.source.uri).toBe(file.local_preview_url)
      await act(() => tile().props.onPress())
      expect(openAttachment.mock.lastCall?.[1].index).toBe(index)
      await swipe(-75)
    }
    expect(openAttachment.mock.calls.map(([file]) => file)).toEqual(attachments)
  })
}
