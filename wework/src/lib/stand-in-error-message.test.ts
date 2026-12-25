import i18n from '@/i18n'
import { describe, expect, test } from 'vitest'
import { getStandInErrorMessage } from './stand-in-error-message'

describe('getStandInErrorMessage', () => {
  test('maps paused primary bad_request errors to primary_stand_in_paused copy across nested boundaries', () => {
    const raw = Object.assign(new Error('The primary stand-in is paused'), {
      code: 'bad_request',
    })
    const expected = i18n.t('common:standIn.errors.primary_stand_in_paused')
    const firstPass = getStandInErrorMessage(raw)
    expect(firstPass).toBe(expected)

    // Matches the standIn API client wrapper, which rethrows with the localized message and original code.
    const wrapped = Object.assign(new Error(firstPass, { cause: raw }), raw, {
      message: firstPass,
      cause: raw,
    })
    expect(getStandInErrorMessage(wrapped)).toBe(expected)
  })

  test('keeps generic bad_request copy for other invalid request errors', () => {
    const error = Object.assign(new Error('projectId is required'), {
      code: 'bad_request',
    })

    expect(getStandInErrorMessage(error)).toBe(i18n.t('common:standIn.errors.bad_request'))
  })
})
