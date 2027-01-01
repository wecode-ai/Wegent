// @vitest-environment jsdom
import { act } from 'react'
import { setupTestRoot } from '../../test/setupTestRoot'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { renderBlockDetail } from './ToolBlockDetails'
import type { ToolBlock } from './types'
import { ConversationTranslationProvider } from '../ConversationTranslation'
import { ToolInteractionServicesProvider } from '../ToolInteractionServices'
import { createCollaborationTranslator } from '../../i18n'

let originalCreate: PropertyDescriptor | undefined
let originalRevoke: PropertyDescriptor | undefined
const createUrl = vi.fn(),
  revokeUrl = vi.fn()
beforeEach(() => {
  originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  createUrl.mockReset().mockImplementation(() => `blob:image-${createUrl.mock.calls.length}`)
  revokeUrl.mockReset()
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrl })
})
afterEach(() => {
  for (const [name, descriptor] of [
    ['createObjectURL', originalCreate],
    ['revokeObjectURL', originalRevoke],
  ] as const) {
    if (descriptor) Object.defineProperty(URL, name, descriptor)
    else Reflect.deleteProperty(URL, name)
  }
})

const view = setupTestRoot('sync')
function held() {
  const { promise, resolve } = Promise.withResolvers<Blob>()
  return { promise, resolve }
}
async function render(path: string, read: (path: string) => Promise<Blob>) {
  const block: ToolBlock = {
    id: 'image',
    subtaskId: 1,
    type: 'tool',
    toolName: 'view_image',
    toolInput: { path },
    status: 'done',
    createdAt: 0,
  }
  await view.render(
    <ConversationTranslationProvider translate={createCollaborationTranslator('en')}>
      <ToolInteractionServicesProvider value={{ readImageFile: read }}>
        {renderBlockDetail(block)}
      </ToolInteractionServicesProvider>
    </ConversationTranslationProvider>
  )
}

test('keeps the newer tool image when a previous file read arrives late and releases both URLs', async () => {
  const old = held(),
    current = held()
  const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
  await render('/first.png', read)
  await render('/second.png', read)
  await act(async () => current.resolve(new Blob(['current'], { type: 'image/png' })))
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:image-1')
  await act(async () => old.resolve(new Blob(['old'], { type: 'image/png' })))
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:image-1')
  expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:image-2')
  view.renderSync(null)
  expect(revokeUrl).toHaveBeenCalledWith('blob:image-1')
  expect(revokeUrl).toHaveBeenCalledTimes(2)
})
