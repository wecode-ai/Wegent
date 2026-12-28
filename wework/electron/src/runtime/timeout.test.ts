import { expect, test, vi } from 'vitest'
import { runWithTimeout, waitForSignal } from './timeout.js'

test('aborts the signal and rejects when an operation exceeds its deadline', async () => {
  let aborted = false
  const operation = vi.fn(
    (signal: AbortSignal) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true
            reject(signal.reason)
          },
          { once: true }
        )
      })
  )

  await expect(runWithTimeout(operation, 20, 'Operation timed out')).rejects.toMatchObject({
    name: 'OperationTimeoutError',
    code: 'OPERATION_TIMEOUT',
    message: 'Operation timed out',
  })
  expect(aborted).toBe(true)
})

test('stops waiting for an ignoring operation as soon as its signal aborts', async () => {
  const controller = new AbortController()
  const never = new Promise<void>(() => {})
  const waiting = waitForSignal(never, controller.signal)
  controller.abort(new Error('Cancelled'))
  await expect(waiting).rejects.toThrow('Cancelled')

  const alreadyAborted = waitForSignal(never, controller.signal)
  await expect(alreadyAborted).rejects.toThrow('Cancelled')
})
