export async function sendNativeKeyAndWait(
  target: HTMLElement,
  phase: 'press' | 'down' | 'up',
  send: () => Promise<unknown>,
  observe?: (stage: 'native-event' | 'host-acknowledged') => void
): Promise<void> {
  const type = phase === 'up' ? 'keyup' : 'keydown'
  let acknowledge: () => void
  let reject: (error: Error) => void
  const received = new Promise<void>((resolve, rejectEvent) => {
    acknowledge = resolve
    reject = rejectEvent
  })
  const describe = (node: EventTarget | null) =>
    node instanceof Element ? (node.getAttribute('data-testid') ?? node.tagName) : null
  let receivedBy: string | null = null
  const record = (event: KeyboardEvent) => {
    if (!event.isTrusted) return
    const origin = event.composedPath()[0]
    receivedBy = describe(origin)
    if (origin === target) {
      observe?.('native-event')
      acknowledge()
    }
  }
  window.addEventListener(type, record, true)
  const timeout = window.setTimeout(() => {
    const details = {
      target: describe(target),
      connected: target.isConnected,
      receivedBy,
      active: describe(document.activeElement),
      focused: document.hasFocus(),
    }
    reject(new Error(`Native ${type} did not reach its target: ${JSON.stringify(details)}`))
  }, 10_000)
  try {
    await Promise.all([
      Promise.resolve()
        .then(send)
        .then(() => observe?.('host-acknowledged')),
      received,
    ])
  } finally {
    window.clearTimeout(timeout)
    window.removeEventListener(type, record, true)
  }
}
