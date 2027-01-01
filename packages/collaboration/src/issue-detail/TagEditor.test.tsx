// @vitest-environment jsdom

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act } from 'react'
import { setupTestRoot, queryByTestId } from '../test/setupTestRoot'
import { beforeEach, expect, it, vi } from 'vitest'
import { TagEditor } from './TagEditor'

const onChange = vi.fn()

beforeEach(() => {
  onChange.mockReset()
})

const view = setupTestRoot()

async function type(value: string) {
  const input = view.container.querySelector('input')!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  await act(async () => input.dispatchEvent(new Event('input', { bubbles: true })))
  return input
}

it.each(['a', '标', '😀'])('preserves 32 code points and rejects 33: %s', async character => {
  await view.render(
    <TagEditor tags={[]} onChange={onChange} testIdPrefix="tags" lengthErrorLabel="Too long" />
  )
  const tag = character.repeat(32)
  const input = await type(`${tag}${character},`)
  expect(onChange).not.toHaveBeenCalled()
  expect(input.value).toBe(tag + character)
  expect(input.getAttribute('aria-invalid')).toBe('true')
  expect(view.container.querySelector('[role="alert"]')?.textContent).toBe('Too long')
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  )
  expect(onChange).not.toHaveBeenCalled()
  await type(tag)
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  )
  expect(onChange).toHaveBeenCalledExactlyOnceWith([tag])
  expect(input.value).toBe('')
})

it('accepts the twentieth tag, keeps an overflowing draft and recovers after removal', async () => {
  const tags = Array.from({ length: 19 }, (_, index) => `tag-${index}`)
  const render = (tags: string[]) =>
    view.root.render(
      <TagEditor
        tags={tags}
        onChange={onChange}
        testIdPrefix="tags"
        lengthErrorLabel="Too long"
        tagLimit={{ max: 20, errorLabel: 'Too many tags' }}
        suggestions={['twenty-first']}
      />
    )
  await act(async () => render(tags))
  const input = await type('twentieth,')
  expect(onChange).toHaveBeenCalledExactlyOnceWith([...tags, 'twentieth'])
  await act(async () => render([...tags, 'twentieth']))
  onChange.mockClear()
  await type('twenty-first,')
  expect(onChange).not.toHaveBeenCalled()
  expect(input.value).toBe('twenty-first')
  expect(view.container.querySelector('[role="alert"]')?.textContent).toBe('Too many tags')
  expect(view.queryByTestId('tags-suggestions')).toBeNull()
  await act(async () => render(tags))
  expect(view.container.querySelector('[role="alert"]')).toBeNull()
  await act(async () =>
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  )
  expect(onChange).toHaveBeenCalledExactlyOnceWith([...tags, 'twenty-first'])
})

it('toggles multiple checkbox suggestions while keeping the menu open and supports inline creation', async () => {
  let currentTags = ['alpha']
  const render = () =>
    view.root.render(
      <TagEditor
        tags={currentTags}
        onChange={next => {
          currentTags = next
          onChange(next)
        }}
        testIdPrefix="tags"
        lengthErrorLabel="Too long"
        tagLimit={{ max: 20, errorLabel: 'Too many tags' }}
        suggestions={['alpha', 'beta']}
      />
    )
  await act(async () => render())
  const input = view.container.querySelector('input')!
  await act(async () => {
    input.focus()
  })
  const alphaOption = queryByTestId('tags-suggestion-alpha') as HTMLElement
  const betaOption = queryByTestId('tags-suggestion-beta') as HTMLElement
  expect(alphaOption).not.toBeNull()
  expect(alphaOption.getAttribute('aria-selected')).toBe('true')
  expect(betaOption.getAttribute('aria-selected')).toBe('false')

  await act(async () => {
    betaOption.click()
  })
  expect(onChange).toHaveBeenLastCalledWith(['alpha', 'beta'])
  await act(async () => render())
  expect(queryByTestId('tags-suggestions')).not.toBeNull()

  await type('gamma')
  const createButton = queryByTestId('tags-create') as HTMLElement
  expect(createButton).not.toBeNull()
  await act(async () => {
    createButton.click()
  })
  expect(onChange).toHaveBeenLastCalledWith(['alpha', 'beta', 'gamma'])
  await act(async () => render())
  onChange.mockClear()

  // Re-typing an already-selected tag (exact or case variant) and pressing Enter deduplicates instead of removing it.
  await type('alpha')
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(onChange).not.toHaveBeenCalled()
  expect(input.value).toBe('')

  await type('Alpha')
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  expect(onChange).not.toHaveBeenCalled()
  expect(input.value).toBe('')
})
