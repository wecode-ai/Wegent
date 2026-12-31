import assert from 'node:assert/strict'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import { configureAssistantModel, verifyAssistantComposer } from './stand-in-profile-navigation.mjs'
import { openStoryPrimary, STORY_CHAT } from './stand-in-source-story-evidence.mjs'
import { selectDesktopView } from './workbench-navigation.mjs'

const CATALOG = 'runtime.runner.catalog'
// Project views send the same method to list runtimes. Match only the assistant's model reads.
const ASSISTANT_READ = [{ path: 'params.includeCodex', equals: true }]
const CATALOG_TIMEOUT_MS = 15_000
const TIMEOUT_TEXT = '加载模型超时，请重试。'

/** The assistant's models stay available while background requests or its own reads stall. */
export async function verifyStandInCatalogRecovery(control, uiTimeoutMs) {
  const gates = runtimeTransportGates(control)
  // Each gate captures one request, so armed gates count the requests in order.
  const arm = async (prefix, count, hold) => {
    for (let index = 0; index < count; index++)
      await gates.arm({
        id: `${prefix}-${index}`,
        kind: 'request',
        name: CATALOG,
        where: ASSISTANT_READ,
        hold,
      })
  }
  const captured = async (prefix, count) => {
    const evidence = []
    for (let index = 0; index < count; index++) {
      const capture = await gates.read(`${prefix}-${index}`)
      if (capture) evidence.push(capture)
    }
    return evidence
  }
  const leave = () => selectDesktopView(control, 'task', uiTimeoutMs)
  const timeoutErrors = async () =>
    (await control.command('getText', STORY_CHAT)).includes(TIMEOUT_TEXT)
  const verifyLocalModelReady = async () => {
    await verifyAssistantComposer(control, STORY_CHAT, uiTimeoutMs)
    const editor = STORY_CHAT + ' [data-testid="chat-message-input"]'
    await control.command('fill', editor, { value: 'Verify model readiness' })
    await control.command('waitFor', STORY_CHAT + ' [data-testid="send-message-button"]', {
      enabled: true,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('fill', editor, { value: '' })
    assert.equal(await timeoutErrors(), false, 'The assistant must not report a model timeout')
  }

  // Bind a local model before measuring catalog reads, so cloud availability cannot satisfy the check.
  await leave()
  await openStoryPrimary(control, uiTimeoutMs)
  await configureAssistantModel(control, { chat: STORY_CHAT, timeoutMs: uiTimeoutMs })
  await verifyLocalModelReady()
  await leave()
  try {
    // Both background slots are held: the catalog must still complete.
    for (const index of [0, 1])
      await gates.arm({
        id: `slot-${index}`,
        kind: 'request',
        name: 'runtime.tasks.list',
        where: [{ path: 'params.backgroundProbe', equals: index }],
      })
    await control.command('startBackgroundRequestProbe', 'body')
    await gates.wait('slot-0')
    await gates.wait('slot-1')
    await arm('foreground', 6, false)
    await gates.arm({
      id: 'response',
      kind: 'response',
      name: CATALOG,
      where: ASSISTANT_READ,
      hold: false,
    })
    await openStoryPrimary(control, uiTimeoutMs)
    const [request, response] = [await gates.wait('foreground-0'), await gates.wait('response')]
    assert.ok(response.deliveredAt - request.capturedAt < CATALOG_TIMEOUT_MS)
    // One page can own several catalogs; each of them reads and retries separately.
    const reads = (await captured('foreground', 6)).length
    assert.ok(reads > 0 && reads < 6)
    await verifyLocalModelReady()
    const { locks } = JSON.parse(await control.command('readBackgroundRequestProbe', 'body'))
    assert.equal(
      locks.held.filter(lock => lock.name.startsWith('wework.dsh.background.')).length,
      2,
      'Both background slots must stay held while the models load'
    )
    await gates.reset()
    await control.command('waitForBackgroundRequestProbe', 'body', { timeoutMs: uiTimeoutMs })
    await leave()

    // The first reads stall past the limit. One retry each recovers without an error.
    await arm('stalled', reads, true)
    await arm('retry', reads + 1, false)
    await openStoryPrimary(control, uiTimeoutMs)
    await gates.wait(`stalled-${reads - 1}`)
    await gates.wait(`retry-${reads - 1}`, undefined, CATALOG_TIMEOUT_MS + uiTimeoutMs)
    const stalled = await captured('stalled', reads)
    const retries = await captured('retry', reads + 1)
    assert.equal(retries.length, reads, 'Each catalog must retry exactly once')
    assert.ok(retries[0].capturedAt - stalled[0].capturedAt >= CATALOG_TIMEOUT_MS - 100)
    await gates.reset()
    await verifyLocalModelReady()
    await leave()

    // Both reads stall. The assistant stops after the retry and reports the timeout.
    await arm('exhausted', reads * 2, true)
    await arm('extra', 1, false)
    await openStoryPrimary(control, uiTimeoutMs)
    await gates.wait(`exhausted-${reads * 2 - 1}`, undefined, CATALOG_TIMEOUT_MS + uiTimeoutMs)
    const exhausted = await captured('exhausted', reads * 2)
    assert.ok(
      exhausted.at(-1).capturedAt - exhausted[0].capturedAt >= CATALOG_TIMEOUT_MS - 100,
      'The last held read must be the retry'
    )
    assert.equal(await timeoutErrors(), false, 'A retry in progress must not report an error')
    await control.command('waitFor', STORY_CHAT, {
      text: TIMEOUT_TEXT,
      timeoutMs: CATALOG_TIMEOUT_MS + uiTimeoutMs,
    })
    assert.equal(await gates.read('extra-0'), null, 'A timed out retry must not start another read')
  } finally {
    await gates.reset()
  }
}
