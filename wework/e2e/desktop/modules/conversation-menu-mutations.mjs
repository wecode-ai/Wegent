import assert from 'node:assert/strict'

export async function verifyConversationMenuMutations({
  title,
  setPinned,
  rename,
  archive,
  readConversation,
  readArchivedConversation,
  verifyPinned,
  verifyUnpinned,
  verifyRemovedFromWork,
}) {
  await setPinned(true)
  await verifyPinned?.()

  await rename(title)
  const renamed = await readConversation()
  assert.equal(renamed?.title, title, 'A fresh work list must retain the new title')
  assert.equal(renamed?.pinned, true, 'Renaming must preserve the pin')

  await setPinned(false)
  await verifyUnpinned?.()

  await archive()
  await verifyRemovedFromWork?.()
  const archived = await readArchivedConversation()
  assert.ok(archived, 'The archive catalog must contain the exact conversation')
  return archived
}
