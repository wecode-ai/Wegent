import { expect, it } from 'vitest'
import { cadDeliveryPath, createCadDeliveryObserver } from './cadDelivery'
import type { WorkbenchMessage } from '@/types/workbench'

const target = { source: 'runtime', deviceId: 'local', path: '/task' } as const
const result: WorkbenchMessage = {
  role: 'assistant',
  status: 'done',
  content: '[design](</task/My%20Plate.cad.json>)',
  id: 'turn',
  createdAt: '2026-12-22',
}

it('opens a newly delivered design once, even if the task root arrives late, never on history replay or task change', () => {
  const observe = createCadDeliveryObserver()
  expect(observe('a', result, target)).toBeUndefined()
  observe('a', { ...result, status: 'streaming' }, target)
  expect(observe('a', result, null)).toBeUndefined()
  expect(observe('a', result, target)).toBe('/task/My Plate.cad.json')
  expect(observe('a', { ...result }, target)).toBeUndefined()
  observe('a', { ...result, status: 'streaming' }, target)
  expect(observe('b', result, target)).toBeUndefined()
})

it('recognizes a fast completed reply without replaying the one visible at send time', () => {
  const observe = createCadDeliveryObserver()
  expect(observe('a', result, target, true)).toBeUndefined()
  expect(observe('a', result, target, false)).toBeUndefined()
  expect(observe('a', result, target, true)).toBeUndefined()
  expect(observe('a', { ...result, id: 'next' }, target, false)).toBe('/task/My Plate.cad.json')
})

it('never auto-reads code examples, URLs or paths outside the active workspace', () => {
  for (const content of [
    '[x](../part.cad.json)',
    '[x](/task/../part.cad.json)',
    '[x](/task-old/part.cad.json)',
    '[x](https://example.com/a.cad.json)',
    '`[x](a.cad.json)`',
    '~~~\n[x](a.cad.json)\n~~~',
  ]) {
    expect(cadDeliveryPath(content, target)).toBeUndefined()
  }
  expect(cadDeliveryPath('[x](a.cad.json)\r\nDone', target)).toBe('/task/a.cad.json')
  expect(cadDeliveryPath('[x](a.cad.json)', target)).toBe('/task/a.cad.json')
})
