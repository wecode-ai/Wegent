import { expect, it } from 'vitest'
import { cadDeliveryPath, createCadDeliveryObserver } from './cadDelivery'
import { withCadContext } from './cadRequest'
import type { WorkbenchMessage } from '@/types/workbench'

const target = { source: 'runtime', deviceId: 'local', path: '/task' } as const
const result: WorkbenchMessage = {
  role: 'assistant',
  status: 'done',
  content: '[design](</task/My%20Plate.cad.json>)',
  id: 'turn',
  createdAt: '2026-12-22',
}

const request: WorkbenchMessage = {
  ...result,
  role: 'user',
  id: 'plate',
  content: '设计一个双孔安装板，长 72mm、宽 24mm、厚 4mm，孔距 46mm，孔径 5mm，所有尺寸可调整。',
}

it('routes a dimensioned part request before the assistant returns a file, preserving other context', () => {
  const context = { project: { kind: 'untrusted' as const, value: 'existing' } }
  const sent = withCadContext(request.content, context)
  expect(sent?.project).toBe(context.project)
  expect(sent?.weworkCad.value).toContain('.cad.json')
  expect(sent?.weworkCad.value).toContain('"features"')
  expect(sent?.weworkCad.value).not.toContain(request.content)
  const observe = createCadDeliveryObserver()
  expect(observe('a', request, target)).toBeUndefined()
  expect(observe('a', request, undefined, true)).toEqual({ request: 'generating' })
  expect(observe('a', { ...result, status: 'streaming' }, target, true, request)).toBeUndefined()
  expect(observe('a', result, target)).toBe('/task/My Plate.cad.json')
})

it('handles a first streaming snapshot, missing deliveries and cancellation without playing back history', () => {
  const observe = createCadDeliveryObserver()
  const stream = { ...result, status: 'streaming' as const }
  expect(observe('a', result, target, false, request)).toBeUndefined()
  expect(observe('a', stream, target, true, request)).toEqual({ request: 'generating' })
  expect(observe('a', { ...result, content: '[STL](plate.stl)' }, target)).toEqual({
    request: 'missing',
  })
  expect(observe('b', request, target, true)).toEqual({ request: 'generating' })
  expect(observe('b', request, target, false)).toEqual({ request: 'missing' })
  expect(observe('b', request, target, false)).toBeUndefined()
})

it('distinguishes design requests from questions and software work', () => {
  const context = {}
  for (const text of [
    '设计一个双孔板，孔距 40 毫米',
    'Create a 60 mm mounting plate',
    '请用 3D 建模工具创建可编辑的 .cad.json 模型',
    '帮我建模一个手机支架',
  ]) {
    expect(withCadContext(text)?.weworkCad.kind).toBe('application')
  }
  for (const text of [
    '我让它建模，会自动打开 3D 面板吗？',
    '设计一个 3D 建模工具',
    '如何设计一个双孔板，孔径 5mm？',
    'Explain how to design a 3D model',
    '修复上传 .cad.json 后的崩溃',
    '设计网页布局',
    '为用户行为建模',
    '请帮我建模预测销售额',
  ]) {
    expect(withCadContext(text, context)).toBe(context)
  }
})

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
