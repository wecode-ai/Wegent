import { ApiError } from '@/api/http'
import i18n from '@/i18n'
import { describe, expect, test } from 'vitest'
import { getSmartAppErrorMessage } from './smart-app-error-message'

const translate = (key: string, fallback: string) => i18n.t(key, { defaultValue: fallback })

describe('getSmartAppErrorMessage', () => {
  test('localizes an in-progress version conflict', () => {
    const error = new ApiError('Smart app version is uploading', 409)
    expect(
      getSmartAppErrorMessage(error, i18n.t('workbench.smart_apps_publish_failed'), translate)
    ).toBe(i18n.t('workbench.smart_apps_error_version_uploading'))
  })
})
