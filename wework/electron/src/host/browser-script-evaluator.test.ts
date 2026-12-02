import { readFile } from 'node:fs/promises'
import { Session as InspectorSession } from 'node:inspector'
import { fileURLToPath } from 'node:url'
import type { WebContents } from 'electron'
import { expect, test } from 'vitest'
import { FakeWebContents } from '../../test-fixtures/embedded-browser.js'
import { BrowserScriptEvaluator } from './browser-script-evaluator.js'

test('read-only diagnostics use the engine side-effect check and never retry without it', async () => {
  const contents = new FakeWebContents()
  contents.debugger.sendCommand.mockResolvedValue({
    exceptionDetails: {
      text: 'Uncaught',
      exception: { description: 'EvalError: Possible side-effect in debug-evaluate' },
    },
  })
  const scripts = new BrowserScriptEvaluator(contents as unknown as WebContents)
  await expect(scripts.evaluate('fixtureExpression', { readOnly: true })).rejects.toMatchObject({
    kind: 'read_only_rejected',
    message: 'Read-only browser evaluation rejected',
  })
  expect(contents.debugger.sendCommand).toHaveBeenCalledExactlyOnceWith('Runtime.evaluate', {
    expression: 'fixtureExpression',
    returnByValue: true,
    awaitPromise: false,
    userGesture: false,
    throwOnSideEffect: true,
  })
})

test('keeps ordinary JavaScript exceptions and Chromium transport failures distinct from safety rejection', async () => {
  const contents = new FakeWebContents()
  const transportFailure = new Error('Inspected target navigated or closed')
  contents.debugger.sendCommand
    .mockResolvedValueOnce({
      exceptionDetails: {
        text: 'Uncaught',
        exception: { description: 'TypeError: Cannot read properties of null' },
      },
    })
    .mockRejectedValueOnce(transportFailure)
  const scripts = new BrowserScriptEvaluator(contents as unknown as WebContents)
  await expect(scripts.evaluate('fixtureExpression', { readOnly: true })).rejects.toMatchObject({
    kind: 'javascript_exception',
    message: 'Browser expression evaluation failed',
  })
  await expect(scripts.evaluate('fixtureExpression', { readOnly: true })).rejects.toBe(
    transportFailure
  )
  expect(
    contents.debugger.sendCommand.mock.calls.every(([, input]) => input.throwOnSideEffect === true)
  ).toBe(true)
})

test.each([undefined, true, false])(
  'only waits for synchronous actions before navigation: awaitPromise=%s',
  async awaitPromise => {
    const contents = new FakeWebContents()
    const response = Promise.withResolvers<unknown>()
    contents.debugger.sendCommand.mockImplementation(() => response.promise)
    const scripts = new BrowserScriptEvaluator(contents as unknown as WebContents)
    const evaluation = scripts.evaluate('testExpression', { awaitPromise })
    let navigated = false
    const navigation = scripts.afterActions(async () => {
      navigated = true
    })
    await Promise.resolve()
    expect(navigated).toBe(awaitPromise !== false)
    response.resolve({ result: { value: 'result' } })
    await expect(evaluation).resolves.toBe('result')
    await navigation
    expect(navigated).toBe(true)
  }
)

test('waits for synchronous actions started while navigation is already deferred', async () => {
  const contents = new FakeWebContents()
  const first = Promise.withResolvers<unknown>()
  const second = Promise.withResolvers<unknown>()
  contents.debugger.sendCommand
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise)
  const scripts = new BrowserScriptEvaluator(contents as unknown as WebContents)
  const firstAction = scripts.evaluate('first()', { awaitPromise: false })
  let navigated = false
  const navigation = scripts.afterActions(async () => {
    navigated = true
  })
  const secondAction = scripts.evaluate('second()', { awaitPromise: false })
  first.resolve({ result: { value: 'first' } })
  await firstAction
  // Keep the second action pending throughout this negative observation window.
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(navigated).toBe(false)
  second.resolve({ result: { value: 'second' } })
  await secondAction
  await navigation
  expect(navigated).toBe(true)
})

test('forwards CDP timeout and avoids guest-wide termination on abort while tracking settlement', async () => {
  const contents = new FakeWebContents()
  const pending = Promise.withResolvers<unknown>()
  contents.debugger.sendCommand.mockImplementation(method => {
    if (method === 'Runtime.evaluate') return pending.promise
    return Promise.resolve({})
  })
  const scripts = new BrowserScriptEvaluator(contents as unknown as WebContents)

  const preAborted = new AbortController()
  preAborted.abort()
  await expect(
    scripts.evaluate('neverRuns()', {
      awaitPromise: false,
      timeoutMs: 250,
      signal: preAborted.signal,
    })
  ).rejects.toThrow('Browser operation cancelled')
  expect(contents.debugger.sendCommand).not.toHaveBeenCalled()

  const controller = new AbortController()
  const running = scripts.evaluate('slowAction()', {
    awaitPromise: false,
    timeoutMs: 250,
    signal: controller.signal,
  })
  await Promise.resolve()
  expect(contents.debugger.sendCommand).toHaveBeenCalledWith('Runtime.evaluate', {
    expression: 'slowAction()',
    returnByValue: true,
    awaitPromise: false,
    userGesture: true,
    timeout: 250,
  })

  let navigated = false
  const navigation = scripts.afterActions(async () => {
    navigated = true
  })

  controller.abort()
  // Keep the observation window open to verify Runtime.terminateExecution is never sent
  // and afterActions stays blocked until the original CDP command settles.
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(contents.debugger.sendCommand).not.toHaveBeenCalledWith('Runtime.terminateExecution')
  expect(navigated).toBe(false)

  pending.resolve({ result: { value: 'done' } })
  await expect(running).resolves.toBe('done')
  await navigation
  expect(navigated).toBe(true)
})

test('embedded_browser_wait.js guarded probe passes V8 throwOnSideEffect read-only check', async () => {
  const waitScriptPath = fileURLToPath(
    new URL('./browser-runtime/embedded_browser_wait.js', import.meta.url)
  )
  // Node's C++ performance.now() is not Blink-whitelisted; replace only the clock call.
  const script = (await readFile(waitScriptPath, 'utf8')).replaceAll('performance.now()', '1000')
  const g = globalThis as Record<string, unknown>
  const previous = {
    window: g.window,
    location: g.location,
    document: g.document,
    __WEWORK_BROWSER_AGENT__: g.__WEWORK_BROWSER_AGENT__,
  }
  g.window = g
  g.location = { href: 'http://example.test/creator/chat' }
  g.document = {
    readyState: 'complete',
    title: 'Creator',
    body: { innerText: 'ready text' },
    documentElement: {},
    querySelector: () => null,
  }
  g.__WEWORK_BROWSER_AGENT__ = {
    waitDocumentId: 'wait-side-effect-test',
    domRevision: 1,
    viewportRevision: 1,
    lastDomMutationAt: 0,
    lastViewportMutationAt: 0,
    lastActionAt: 0,
  }
  const session = new InspectorSession()
  session.connect()
  try {
    const guardedInput = JSON.stringify({
      waitId: 'wait-side-effect-test',
      selector: null,
      text: null,
      url: null,
      timeoutMs: 3000,
      options: { condition: { waitUntil: 'pageStable', text: 'ready text' } },
      probeMode: 'guarded',
      waitState: {
        documentId: 'wait-side-effect-test',
        initial: { domRevision: 1, viewportRevision: 1 },
        startedAt: 0,
      },
    })
    const expression = script.replace(
      '__WEWORK_WAIT_INPUT__',
      () =>
        `${guardedInput.slice(0, -1)},"evaluateExpression":() => (document.readyState === 'complete')}`
    )
    const response = await new Promise<{
      exceptionDetails?: { exception?: { description?: string } }
      result?: { value?: { ok?: boolean } }
    }>((resolve, reject) => {
      session.post(
        'Runtime.evaluate',
        { expression, returnByValue: true, throwOnSideEffect: true },
        (error, result) => {
          if (error) reject(error)
          else
            resolve(
              result as {
                exceptionDetails?: { exception?: { description?: string } }
                result?: { value?: { ok?: boolean } }
              }
            )
        }
      )
    })
    expect(response.exceptionDetails).toBeUndefined()
    expect(response.result?.value?.ok).toBe(true)
  } finally {
    session.disconnect()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete g[key]
      else g[key] = value
    }
  }
})
