import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { staticLabels } from '../i18n/staticLabels'
import { act, renderHook } from '@testing-library/react'
import { createInstance } from 'i18next'
import { expect, test, vi } from 'vitest'
import { useTranslation } from './useTranslation'

test('static labels follow language and resource changes without reusing dynamic values', async () => {
  const i18n = createInstance()
  await i18n.init({
    lng: 'en',
    react: { bindI18nStore: 'added removed' },
    resources: {
      en: { common: { title: 'Tasks', greeting: 'Hi {{name}}' } },
      'zh-CN': { common: { title: '任务' } },
    },
  })
  const { result, unmount } = renderHook(() => useTranslation('common', { i18n }))
  const { t } = result.current
  expect(result.current[0]).toBe(t)
  expect(t('title')).toBe('Tasks')
  expect(t('missing', 'First')).toBe('First')
  expect(t('missing', 'Second')).toBe('Second')
  expect(t('greeting', { name: 'Alex' })).toBe('Hi Alex')
  expect(t('greeting', { name: 'Sam' })).toBe('Hi Sam')
  act(() => {
    i18n.addResource('en', 'common', 'title', 'Updated')
  })
  expect(result.current.t('title')).toBe('Updated')
  await act(async () => {
    await i18n.changeLanguage('zh-CN')
  })
  expect(result.current.t('title')).toBe('任务')
  unmount()
})

test('remounted labels stay scoped to the current resources and namespace', async () => {
  const i18n = createInstance().use(staticLabels)
  await i18n.init({
    lng: 'en',
    fallbackLng: false,
    react: { bindI18nStore: 'added removed' },
    resources: {
      en: { common: { title: 'Tasks', page: { title: 'Page' } }, chat: { title: 'Chat' } },
      zh: { common: { title: '任务' } },
    },
  })
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(I18nextProvider, { i18n }, children)
  const switching = renderHook((ns: string) => useTranslation(ns).t('title'), {
    wrapper,
    initialProps: 'common',
  })
  switching.rerender('chat')
  expect(switching.result.current).toBe('Chat')
  switching.unmount()
  const first = renderHook(() => useTranslation('common'), { wrapper })
  expect(first.result.current.t('title')).toBe('Tasks')
  const translate = vi.spyOn(i18n, 't')
  for (let n = 0; n < 512; n++) first.result.current.t(`key${n}`)
  first.unmount()
  translate.mockClear()
  const next = renderHook(() => useTranslation('common'), { wrapper })
  expect(next.result.current.t('title')).toBe('Tasks')
  expect(translate).not.toHaveBeenCalled()
  expect(next.result.current.t('page.title')).toBe('Page')
  expect(next.result.current.t('page.title')).toBe('Page')
  expect(translate).toHaveBeenCalledTimes(1)
  for (let n = 0; n < 550; n++) next.result.current.t(`label${n}`, 'Default')
  translate.mockClear()
  expect(next.result.current.t('late', 'First')).toBe('First')
  expect(next.result.current.t('late', 'First')).toBe('First')
  expect(translate).toHaveBeenCalledTimes(1)
  expect(next.result.current.t('late', 'Second')).toBe('Second')
  translate.mockRestore()
  next.unmount()
  const { result, unmount } = renderHook(
    () => ({
      common: useTranslation('common').t('title'),
      chat: useTranslation('chat').t('title'),
      page: useTranslation('common', { keyPrefix: 'page' }).t('title'),
    }),
    { wrapper }
  )
  expect(result.current).toEqual({ common: 'Tasks', chat: 'Chat', page: 'Page' })
  act(() => {
    i18n.addResource('en', 'common', 'title', 'Updated')
  })
  expect(result.current.common).toBe('Updated')
  await act(async () => {
    await i18n.changeLanguage('zh')
  })
  expect(result.current.common).toBe('任务')
  unmount()
  i18n.removeResourceBundle('zh', 'common')
  const last = renderHook(() => useTranslation('common'), { wrapper })
  expect(last.result.current.t('title')).toBe('title')
  last.unmount()
})
