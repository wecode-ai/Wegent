import i18n from '@/i18n'
import { describe, expect, test } from 'vitest'
import { getStandInErrorMessage } from './stand-in-error-message'

describe('getStandInErrorMessage', () => {
  test('maps paused primary bad_request errors to primary_stand_in_paused copy', () => {
    const error = Object.assign(new Error('The primary stand-in is paused'), {
      code: 'bad_request',
    })

    expect(getStandInErrorMessage(error)).toBe(
      i18n.t('common:standIn.errors.primary_stand_in_paused')
    )
  })

  test('keeps generic bad_request copy for other invalid request errors', () => {
    const error = Object.assign(new Error('projectId is required'), {
      code: 'bad_request',
    })

    expect(getStandInErrorMessage(error)).toBe(i18n.t('common:standIn.errors.bad_request'))
  })
})
