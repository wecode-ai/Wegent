// @vitest-environment node

import { describe, expect, test } from 'vitest'
import { parseDesktopControlKey } from './desktop-control-keyboard'

describe('parseDesktopControlKey', () => {
  test.each([
    ['Meta+Plus', { key: '+', metaKey: true }],
    ['Meta+Minus', { key: '-', metaKey: true }],
    ['Meta+0', { key: '0', metaKey: true }],
    ['Meta', { key: 'Meta', metaKey: true }],
    ['Control', { key: 'Control', ctrlKey: true }],
    ['Control+Shift+M', { key: 'M', ctrlKey: true, shiftKey: true }],
    ['Space', { key: ' ', code: 'Space' }],
    ['Escape', { key: 'Escape', code: 'Escape' }],
  ])('parses %s', (value, expected) => {
    expect(parseDesktopControlKey(value)).toMatchObject(expected)
  })
})
