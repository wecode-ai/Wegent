import { act, renderHook } from '@testing-library/react'
import { createInstance } from 'i18next'
import { expect, test } from 'vitest'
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
