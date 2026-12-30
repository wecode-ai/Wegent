import { expect, test } from 'vitest'
import i18n from '@/i18n'
import { formatTerminalStartError } from './terminal-start-error'

test('a missing terminal directory identifies the requested path without echoing RPC details', () => {
  const path = '/home/wegent/work/project'
  const failure = { status: 400, message: 'Project path does not exist: private detail' }
  const message = formatTerminalStartError(failure, path)
  expect(message).toContain(path)
  expect(message).not.toContain('private detail')
  expect(message).not.toEqual(formatTerminalStartError(new Error('private detail'), path))
  expect(formatTerminalStartError({ status: 403 })).toBe(
    i18n.t('common:operation_errors.permission')
  )
})
