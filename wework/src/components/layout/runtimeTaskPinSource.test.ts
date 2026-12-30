import { expect, it } from 'vitest'
import { createRuntimeTaskPinSource, getRuntimeTaskPinOverrideKey } from './runtimeTaskPinSource'

it('requires a newer catalog and a successful write in either order to confirm a pin', async () => {
  const source = createRuntimeTaskPinSource()
  const data = { deviceId: 'local', threadId: 'thread', pinned: true }
  const key = getRuntimeTaskPinOverrideKey(data.deviceId, data.threadId)
  const read = () => new Map([[key, true]])
  const listen = () => {}
  const unsubscribe = source.subscribe(listen, read)

  await source.pin(data, async () => {})
  unsubscribe()
  source.subscribe(listen, read)()
  expect(source.getSnapshot().has(key)).toBe(true)
  source.subscribe(listen, () => read())()
  expect(source.getSnapshot().size).toBe(0)

  const unpin = source.pin({ ...data, pinned: false }, async () => {})
  source.subscribe(listen, () => new Map([[key, false]]))()
  expect(source.getSnapshot().has(key)).toBe(true)
  await unpin
  expect(source.getSnapshot().size).toBe(0)
})
