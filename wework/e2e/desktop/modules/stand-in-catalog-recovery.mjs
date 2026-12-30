import assert from 'node:assert/strict'
import { testId } from './plugin-regression-fixture.mjs'
import { runtimeTransportGates } from './runtime-transport-gates.mjs'
import { DEFAULT_MODEL_ID, MODEL_PROVIDER_ID } from './shared.mjs'
import { modelOption, openModelMenu } from './stand-in-role-model-scope.mjs'
import { openStoryPrimary, STORY_CHAT } from './stand-in-source-story-evidence.mjs'
import { selectDesktopView } from './workbench-navigation.mjs'

const CATALOG = 'runtime.runner.catalog'
const CATALOG_TIMEOUT_MS = 15_000
const TIMEOUT_TEXT = '加载模型超时，请重试。'
const MODEL_BUTTON = `${STORY_CHAT} ${testId('model-selector-button')}`
// The button names a provider only once a model is resolved from the catalog.
const READY_MODEL = `${MODEL_BUTTON}[data-model-provider-id]:not([data-model-provider-id=""]):not(:disabled)`

/** The assistant's models stay available while background requests or its own reads stall. */
export async function verifyStandInCatalogRecovery(control, uiTimeoutMs) {
  const gates = runtimeTransportGates(control)
  // Each gate captures one request, so armed gates count the requests in order.
  const arm = async (prefix, count, hold) => {
    for (let index = 0; index < count; index++)
      await gates.arm({ id: `${prefix}-${index}`, kind: 'request', name: CATALOG, hold })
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
  const assertModelUsable = async label => {
    await control.command('waitFor', READY_MODEL, {
      text: label,
      visible: true,
      timeoutMs: uiTimeoutMs,
    })
    assert.equal(await timeoutErrors(), false, 'The assistant must not report a model timeout')
  }

  await leave()
  await openStoryPrimary(control, uiTimeoutMs)
  await control.command('waitFor', READY_MODEL, {
    visible: true,
    timeoutMs: uiTimeoutMs,
  })
  const label = await control.command('getText', MODEL_BUTTON, { visible: true })
  assert.ok(label.trim(), 'The assistant must start with a loaded model')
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
    await gates.arm({ id: 'response', kind: 'response', name: CATALOG, hold: false })
    await openStoryPrimary(control, uiTimeoutMs)
    const [request, response] = [await gates.wait('foreground-0'), await gates.wait('response')]
    assert.ok(response.deliveredAt - request.capturedAt < CATALOG_TIMEOUT_MS)
    await assertModelUsable(label)
    const { locks } = JSON.parse(await control.command('readBackgroundRequestProbe', 'body'))
    assert.equal(
      locks.held.filter(lock => lock.name.startsWith('wework.dsh.background.')).length,
      2,
      'Both background slots must stay held while the models load'
    )
    // One page can own several catalogs; each of them reads and retries separately.
    const reads = (await captured('foreground', 6)).length
    assert.ok(reads > 0 && reads < 6)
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
    await assertModelUsable(label)
    await gates.reset()
    await assertModelUsable(label)
    const closeMenu = await openModelMenu(control, STORY_CHAT, uiTimeoutMs)
    await control.command('clickWhenEnabled', modelOption(DEFAULT_MODEL_ID))
    await closeMenu()
    await control.command(
      'waitFor',
      `${MODEL_BUTTON}[data-model-provider-id="${MODEL_PROVIDER_ID}"]`
    )
    await leave()

    // Both reads stall. The assistant stops after the retry and reports the timeout.
    await arm('exhausted', reads * 2, true)
    await arm('extra', 1, false)
    await openStoryPrimary(control, uiTimeoutMs)
    await gates.wait(`exhausted-${reads * 2 - 1}`, undefined, CATALOG_TIMEOUT_MS + uiTimeoutMs)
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
