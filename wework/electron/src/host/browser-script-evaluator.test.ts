import { Session as InspectorSession } from 'node:inspector'
import { runInNewContext } from 'node:vm'
import type { WebContents } from 'electron'
import { expect, test, vi } from 'vitest'
import { FakeWebContents } from '../../test-fixtures/embedded-browser.js'
import {
  FixtureDomElement,
  FixtureDomHTMLElement,
  FixtureDomNode,
  FixtureDomShadowRoot,
  FixtureDomText,
} from '../../test-fixtures/browser-dom.js'
import { BrowserScriptEvaluator, takeDomApprovalTarget } from './browser-script-evaluator.js'
import { loadBrowserRuntimeScript } from './browser-runtime-scripts.js'

test('negative text waits avoid layout and rendered-text reads proportional to hidden siblings', async () => {
  const script = await loadBrowserRuntimeScript('embedded_browser_wait.js')
  const probe = (
    count: number,
    visibleCount = 0,
    compositeVisible = false,
    needle = 'Hidden needle text',
    visiblePrefix = 'Unrelated '
  ) => {
    const rendered = script.replace('__WEWORK_WAIT_INPUT__', () =>
      JSON.stringify({ waitId: 'negative-text', options: { condition: { textVisible: needle } } })
    )
    let styleReads = 0
    let textReads = 0
    let layoutReads = 0
    class CountingHTMLElement extends FixtureDomHTMLElement {
      get innerText(): string {
        textReads++
        return super.innerText
      }
    }
    const window = {
      Node: FixtureDomNode,
      Element: FixtureDomElement,
      HTMLElement: CountingHTMLElement,
      Text: FixtureDomText,
      ShadowRoot: FixtureDomShadowRoot,
      __WEWORK_BROWSER_AGENT__: { revisionObserverInstalled: true },
      getComputedStyle: (node: { opacity: string }) => {
        styleReads++
        return { display: 'block', visibility: 'visible', opacity: node.opacity }
      },
    }
    const document: Record<string, unknown> = {
      readyState: 'complete',
      defaultView: window,
    }
    const element = (tagName: string, parentElement: object | null, text = '', opacity = '1') => {
      const node = Object.setPrototypeOf(
        {
          nodeType: 1,
          tagName,
          parentElement,
          ownerDocument: document,
          innerText: text,
          textContent: text,
          opacity,
          children: [],
          childNodes: [],
          firstChild: null,
          getBoundingClientRect: () => {
            layoutReads++
            return { x: 0, y: 0, width: 100, height: 20 }
          },
        },
        FixtureDomElement.prototype
      )
      if (text) {
        const child = Object.setPrototypeOf(
          { nodeType: 3, nodeValue: text, parentElement: node },
          FixtureDomText.prototype
        )
        Object.assign(node, { firstChild: child, childNodes: [child] })
      }
      return node
    }
    const setChildren = (parent: object, children: object[]) =>
      Object.assign(parent, { children, childNodes: children, firstChild: children[0] })

    const root = element('HTML', null)
    const body = element('BODY', root)
    const panel = element('DIV', body, '', '0')
    const hidden = Array.from({ length: count }, () => element('P', panel, needle))
    const popup = element('DIV', panel, 'Unrelated popup content')
    const visible = Array.from({ length: visibleCount }, () => {
      if (!compositeVisible) return element('P', body, `${visiblePrefix}text`)
      const paragraph = element('P', body, visiblePrefix)
      const emphasis = element('STRONG', paragraph, 'text')
      Object.assign(paragraph, {
        children: [emphasis],
        childNodes: [paragraph.firstChild, emphasis],
        innerText: `${visiblePrefix}text`,
        textContent: `${visiblePrefix}text`,
      })
      return paragraph
    })
    popup.getAttribute = (name: string) => (name === 'popover' ? 'manual' : null)
    root.querySelectorAll = () => [popup]
    setChildren(panel, [...hidden, popup])
    setChildren(body, [panel, ...visible])
    setChildren(root, [body])
    body.innerText = [...hidden, popup, ...visible].map(node => node.innerText).join('\n')
    Object.assign(document, { body, documentElement: root })

    const result = runInNewContext(rendered, {
      window,
      document,
      location: { href: 'https://example.test/fixture' },
      performance,
    }) as { ok: boolean; reason: string }
    expect(result).toMatchObject({ ok: false, reason: 'text_visible' })
    return { styleReads, textReads, layoutReads }
  }
  const small = probe(16)
  expect(probe(256)).toEqual(small)
  expect(probe(256, 1, true, 'Cafe text', 'Café ')).toEqual(
    probe(16, 1, true, 'Cafe text', 'Café ')
  )
  expect(small.styleReads).toBeLessThan(20)
  expect(small.textReads).toBeLessThanOrEqual(3)
  expect(probe(16, 256).layoutReads).toBe(probe(16, 16).layoutReads)
  const composed = probe(16, 256, true)
  expect(composed.textReads).toBe(probe(16, 256).textReads)
  expect(composed.layoutReads).toBe(probe(16, 16, true).layoutReads)
})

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

test('retains the approval target and executes it with the native evaluation deadline', async () => {
  const contents = new FakeWebContents()
  const session = new InspectorSession()
  session.connect()
  let cancelRestoredTarget: (() => void) | undefined
  contents.debugger.isAttached.mockReturnValue(true)
  contents.debugger.sendCommand.mockImplementation(
    (method, params) =>
      new Promise((resolve, reject) => {
        session.post(method, params, (error, result) => {
          if (error) {
            reject(error)
            return
          }
          if (
            method === 'Runtime.callFunctionOn' &&
            result?.result?.value === true &&
            cancelRestoredTarget
          ) {
            const cancel = cancelRestoredTarget
            cancelRestoredTarget = undefined
            cancel()
          }
          resolve(result)
        })
      })
  )
  const evaluator = new BrowserScriptEvaluator(contents as unknown as WebContents)
  const previousConsoleVariable = Object.getOwnPropertyDescriptor(globalThis, '$_')
  Object.defineProperty(globalThis, '$_', { value: 'page library value', configurable: true })
  try {
    const before = await contents.debugger.sendCommand('Runtime.globalLexicalScopeNames', {})
    const existingBindings = new Set<string>(before.names)
    const captured = (await evaluator.evaluate(
      ';(() => ({ ok:false, error:{code:"approval_required"}, approvalTarget:{name:"original"} }))()',
      { awaitPromise: false, captureDomApproval: true, timeoutMs: 1_000 }
    )) as Record<string, unknown>
    const target = takeDomApprovalTarget(captured)
    expect(target).not.toBeNull()
    expect(captured).not.toHaveProperty('approvalTarget')
    try {
      await evaluator.evaluate('({name:"unrelated"})')
      await expect(
        evaluator.evaluate(';(() => __WEWORK_APPROVED_DOM_TARGET__.name)()', {
          awaitPromise: false,
          approvedDomTarget: target!,
          timeoutMs: 1_000,
        })
      ).resolves.toBe('original')
      const replay = contents.debugger.sendCommand.mock.calls.find(
        ([method, params]) =>
          method === 'Runtime.evaluate' &&
          params.expression.includes('__WEWORK_APPROVED_DOM_TARGET__')
      )
      expect(replay?.[1].timeout).toBeGreaterThan(0)
      expect(replay?.[1].timeout).toBeLessThanOrEqual(1_000)
      expect(await evaluator.evaluate('$_')).toBe('page library value')
    } finally {
      target?.release()
    }
    const capturedAgain = (await evaluator.evaluate(
      '(() => ({ok:false,error:{code:"approval_required"},approvalTarget:{name:"next"}}))()',
      { awaitPromise: false, captureDomApproval: true, timeoutMs: 1_000 }
    )) as Record<string, unknown>
    const cancelled = takeDomApprovalTarget(capturedAgain)!
    const controller = new AbortController()
    cancelRestoredTarget = () => {
      controller.abort()
      cancelled.release()
    }
    try {
      await expect(
        evaluator.evaluate('(() => __WEWORK_APPROVED_DOM_TARGET__.name)()', {
          awaitPromise: false,
          approvedDomTarget: cancelled,
          timeoutMs: 1_000,
          signal: controller.signal,
        })
      ).rejects.toThrow('Browser operation cancelled')
      const { names } = await contents.debugger.sendCommand('Runtime.globalLexicalScopeNames', {})
      const bindings = names.filter((name: string) => !existingBindings.has(name))
      expect(bindings).toHaveLength(1)
      expect(await evaluator.evaluate(`${bindings[0]}.target === null`)).toBe(true)
    } finally {
      cancelled.release()
    }
  } finally {
    if (previousConsoleVariable) Object.defineProperty(globalThis, '$_', previousConsoleVariable)
    else Reflect.deleteProperty(globalThis, '$_')
    session.disconnect()
  }
})

test.each(['restore', 'cleanup'] as const)(
  'releases approved action tracking when the debugger %s reply stalls',
  async stalled => {
    const contents = new FakeWebContents()
    const session = new InspectorSession()
    session.connect()
    contents.debugger.isAttached.mockReturnValue(true)
    const controller = new AbortController()
    let heldReply: (() => void) | undefined
    let markHeld!: () => void
    const held = new Promise<void>(resolve => {
      markHeld = resolve
    })
    const marker = '__weworkEvaluatorDeadlineTest'
    contents.debugger.sendCommand.mockImplementation(
      (method, params) =>
        new Promise((resolve, reject) => {
          session.post(method, params, (error, result) => {
            if (error) return reject(error)
            const restored = method === 'Runtime.callFunctionOn' && result?.result?.value === true
            if (!heldReply && stalled === 'cleanup' && restored) controller.abort()
            const cleanup =
              method === 'Runtime.evaluate' &&
              params.expression.startsWith('if (typeof __weworkApproval_')
            if (!heldReply && (stalled === 'restore' ? restored : cleanup)) {
              heldReply = () => resolve(result)
              markHeld()
              return
            }
            resolve(result)
          })
        })
    )
    const evaluator = new BrowserScriptEvaluator(contents as unknown as WebContents)
    const capture = async (name: string) =>
      takeDomApprovalTarget(
        (await evaluator.evaluate(
          `({ok:false,error:{code:'approval_required'},approvalTarget:{name:${JSON.stringify(name)}}})`,
          { awaitPromise: false, captureDomApproval: true, timeoutMs: 1_000 }
        )) as Record<string, unknown>
      )!
    const expression = `globalThis.${marker} = __WEWORK_APPROVED_DOM_TARGET__.name`
    const first = await capture('first')
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      const replay = evaluator.evaluate(expression, {
        awaitPromise: false,
        approvedDomTarget: first,
        timeoutMs: 100,
        signal: controller.signal,
      })
      let settledEarly = false
      const replayRace = replay.then(
        value => {
          settledEarly = true
          throw new Error(
            `Replay resolved before debugger reply was held: ${JSON.stringify(value)}`
          )
        },
        error => {
          settledEarly = true
          throw error
        }
      )
      await Promise.race([held, replayRace])
      expect(settledEarly).toBe(false)
      const rejected = expect(replay).rejects.toThrow(
        stalled === 'restore' ? 'Timed out' : 'Browser operation cancelled'
      )
      await vi.advanceTimersByTimeAsync(101)
      await rejected
      // Avoid an unhandled rejection from the race wrapper once replay rejects as expected.
      await replayRace.catch(() => undefined)
      await expect(evaluator.afterActions(async () => 'ready')).resolves.toBe('ready')
      expect(Reflect.get(globalThis, marker)).toBeUndefined()
      first.release()
      vi.useRealTimers()

      const next = await capture('next')
      try {
        await expect(
          evaluator.evaluate(expression, {
            awaitPromise: false,
            approvedDomTarget: next,
            timeoutMs: 1_000,
          })
        ).resolves.toBe('next')
        heldReply?.()
        await Promise.resolve()
        expect(Reflect.get(globalThis, marker)).toBe('next')
      } finally {
        next.release()
      }
    } finally {
      heldReply?.()
      first.release()
      vi.useRealTimers()
      Reflect.deleteProperty(globalThis, marker)
      session.disconnect()
    }
  }
)

test('aborts approved DOM replay without executing when beforeApprovedReplay throws user_control', async () => {
  const contents = new FakeWebContents()
  const session = new InspectorSession()
  session.connect()
  contents.debugger.isAttached.mockReturnValue(true)
  contents.debugger.sendCommand.mockImplementation(
    (method, params) =>
      new Promise((resolve, reject) => {
        session.post(method, params, (error, result) => {
          if (error) return reject(error)
          resolve(result)
        })
      })
  )
  const marker = '__weworkApprovalPauseGuardTest'
  const evaluator = new BrowserScriptEvaluator(contents as unknown as WebContents)
  const captured = takeDomApprovalTarget(
    (await evaluator.evaluate(
      `({ok:false,error:{code:'approval_required'},approvalTarget:{name:'guarded'}})`,
      { awaitPromise: false, captureDomApproval: true, timeoutMs: 1_000 }
    )) as Record<string, unknown>
  )!
  try {
    const pauseError = Object.assign(new Error('User is controlling the embedded browser.'), {
      code: 'user_control',
    })
    await expect(
      evaluator.evaluate(`globalThis.${marker} = __WEWORK_APPROVED_DOM_TARGET__.name`, {
        awaitPromise: false,
        approvedDomTarget: captured,
        timeoutMs: 1_000,
        beforeApprovedReplay: () => {
          throw pauseError
        },
      })
    ).rejects.toMatchObject({ code: 'user_control' })
    expect(Reflect.get(globalThis, marker)).toBeUndefined()
  } finally {
    captured.release()
    Reflect.deleteProperty(globalThis, marker)
    session.disconnect()
  }
})

test('embedded_browser_wait.js guarded probe passes V8 throwOnSideEffect read-only check', async () => {
  // Node's C++ performance.now() is not Blink-whitelisted; replace only the clock call.
  const script = (await loadBrowserRuntimeScript('embedded_browser_wait.js')).replaceAll(
    'performance.now()',
    '1000'
  )
  const g = globalThis as Record<string, unknown>
  const previous = {
    window: g.window,
    Node: g.Node,
    Element: g.Element,
    HTMLElement: g.HTMLElement,
    Text: g.Text,
    ShadowRoot: g.ShadowRoot,
    location: g.location,
    document: g.document,
    __WEWORK_BROWSER_AGENT__: g.__WEWORK_BROWSER_AGENT__,
  }
  g.window = g
  g.Node = FixtureDomNode
  g.Element = FixtureDomElement
  g.HTMLElement = FixtureDomHTMLElement
  g.Text = FixtureDomText
  g.ShadowRoot = FixtureDomShadowRoot
  g.location = { href: 'http://example.test/creator/chat' }
  const ElementType = FixtureDomElement
  const fixtureDocument: Record<string, unknown> = {
    readyState: 'complete',
    title: 'Creator',
    defaultView: {
      Element: ElementType,
      frameElement: null,
      getComputedStyle: (element: { opacity: string }) => ({
        display: 'block',
        visibility: 'visible',
        opacity: element.opacity,
      }),
    },
  }
  const element = (tagName: string, parentElement: object | null, opacity = '1') =>
    Object.setPrototypeOf(
      {
        nodeType: 1,
        tagName,
        parentElement,
        ownerDocument: fixtureDocument,
        hidden: false,
        opacity,
        textContent: '',
        childElementCount: 0,
        firstChild: null,
        childNodes: [],
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 20 }),
      },
      ElementType.prototype
    )
  const root = element('HTML', null)
  const body = Object.assign(element('BODY', root), {
    innerText: 'ready text\nhidden text',
    childElementCount: 2,
  })
  const paragraph = (text: string, opacity: string) => {
    const node = Object.assign(element('P', body, opacity), {
      innerText: text,
      textContent: text,
      childElementCount: 0,
    })
    const child = Object.setPrototypeOf(
      { nodeType: 3, nodeValue: text, parentElement: node },
      FixtureDomText.prototype
    )
    return Object.assign(node, { firstChild: child, childNodes: [child] })
  }
  const readyText = paragraph('ready text', '1')
  const hiddenText = paragraph('hidden text', '0')
  Object.assign(body, { firstChild: readyText, childNodes: [readyText, hiddenText] })
  fixtureDocument.body = body
  const visible = element('INPUT', root)
  class AdoptedElementType extends FixtureDomNode {}
  const hiddenParent = element('DIV', root, '0')
  Object.setPrototypeOf(hiddenParent, AdoptedElementType.prototype)
  const hidden = element('INPUT', hiddenParent)
  fixtureDocument.documentElement = root
  fixtureDocument.querySelector = (selector: string) =>
    selector === '#visible'
      ? visible
      : selector === '#hidden' || selector === '.multiple'
        ? hidden
        : null
  fixtureDocument.querySelectorAll = (selector: string) =>
    selector === '.multiple' ? [hidden, visible] : selector === '#visible' ? [visible] : [hidden]
  g.document = fixtureDocument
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
    for (const [selector, text, expected] of [
      ['#visible', 'ready text', true],
      ['.multiple', 'ready text', true],
      ['#hidden', 'ready text', false],
      ['#visible', 'hidden text', false],
    ] as const) {
      const guardedInput = JSON.stringify({
        waitId: 'wait-side-effect-test',
        selector: null,
        text: null,
        url: null,
        timeoutMs: 3000,
        options: {
          condition: { waitUntil: 'pageStable', text, selectorVisible: selector },
        },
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
      expect(response.result?.value?.ok).toBe(expected)
    }
  } finally {
    session.disconnect()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete g[key]
      else g[key] = value
    }
  }
})
