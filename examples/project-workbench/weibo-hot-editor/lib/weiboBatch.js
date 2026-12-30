import { editionKey, editionStore, signalStore } from './weiboEdition.js'
import { projectCursor } from '../../../../packages/collaboration/src/project-integrations/cursor.js'

export function projectBatch(call, origin, observations, writable = true) {
  const cursor = projectCursor(
    call,
    { collection: signalStore.collection, key: origin },
    observations,
    writable,
    true
  )
  const has = cursor.has
  cursor.has = (signature, end) =>
    has(signature, { ...editionStore, key: editionKey({ origin, signature, end }) })
  return cursor
}
