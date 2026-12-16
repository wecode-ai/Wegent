import { describe, expect, test } from 'vitest'
import { desktopE2EApplicationName } from './e2e-application-name.js'

describe('native credential identity for independently signed desktop fixtures', () => {
  const environment = {
    VITE_WEWORK_E2E: 'true',
    WEWORK_E2E_CONTROL_URL: 'http://127.0.0.1:31337',
    WEWORK_APP_IDENTIFIER: 'io.wecode.wework.e2e.run10232',
  }

  test('separates OS credential services even though the product name is shared', () => {
    const first = desktopE2EApplicationName('WeWork', environment, 'darwin')
    const second = desktopE2EApplicationName(
      'WeWork',
      { ...environment, WEWORK_APP_IDENTIFIER: 'io.wecode.wework.e2e.run10231' },
      'darwin'
    )
    expect(`${first} Safe Storage`).not.toBe(`${second} Safe Storage`)
    expect(first).not.toBe('WeWork')
  })

  test('isolates the simulated device credential service across restarts', () => {
    const device = {
      ...environment,
      WEWORK_APP_IDENTIFIER: 'io.wecode.wework.e2e.run10232.device1234abcdef56',
    }
    const name = desktopE2EApplicationName('WeWork', device, 'darwin')
    expect(name).toBe(`WeWork ${device.WEWORK_APP_IDENTIFIER}`)
    expect(name).not.toBe(desktopE2EApplicationName('WeWork', environment, 'darwin'))
    expect(desktopE2EApplicationName('WeWork', { ...device }, 'darwin')).toBe(name)
    expect(
      desktopE2EApplicationName('WeWork', { ...device, VITE_WEWORK_E2E: 'false' }, 'darwin')
    ).toBe('WeWork')
    expect(
      desktopE2EApplicationName(
        'WeWork Beta',
        { ...device, WEWORK_E2E_REQUIRE_RELEASE_PACKAGE: '1' },
        'darwin'
      )
    ).toBe('WeWork Beta')
  })

  test('retains the same identity when the isolated app restarts', () => {
    expect(desktopE2EApplicationName('WeWork', { ...environment }, 'darwin')).toBe(
      desktopE2EApplicationName('WeWork', environment, 'darwin')
    )
  })

  test('keeps delivered release identities for exact-package and cross-version verification', () => {
    expect(
      desktopE2EApplicationName(
        'WeWork Beta',
        { ...environment, WEWORK_E2E_REQUIRE_RELEASE_PACKAGE: '1' },
        'darwin'
      )
    ).toBe('WeWork Beta')
  })

  test('uses the existing OS credential identity for explicitly selected saved accounts', () => {
    expect(
      desktopE2EApplicationName(
        'WeWork',
        { ...environment, WEWORK_E2E_REAL_MODEL_PROFILE: '/workbench/user-data' },
        'darwin'
      )
    ).toBe('WeWork')
  })

  test.each([
    {},
    { ...environment, VITE_WEWORK_E2E: undefined },
    { ...environment, WEWORK_E2E_CONTROL_URL: undefined },
    { ...environment, WEWORK_E2E_CONTROL_URL: ' ' },
    { ...environment, WEWORK_APP_IDENTIFIER: undefined },
    { ...environment, WEWORK_APP_IDENTIFIER: 'io.wecode.wework' },
    { ...environment, WEWORK_APP_IDENTIFIER: 'io.wecode.wework.e2e.run10232.other' },
  ])('preserves the normal product identity outside an isolated clone: %j', value => {
    expect(desktopE2EApplicationName('WeWork', value, 'darwin')).toBe('WeWork')
  })

  test.each(['linux', 'win32'] as const)('preserves native identity on %s', platform => {
    expect(desktopE2EApplicationName('WeWork', environment, platform)).toBe('WeWork')
  })
})
