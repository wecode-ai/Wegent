import { defineIntegration } from '@wegent/smart-app-sdk/integration'

interface Catalog {
  items: { id: string; title: string }[]
  next: number | null
}

// This script works from the same signed-in page without using its DOM.
export default defineIntegration(async ({ browser, issues, project, state }) => {
  const page = browser('devices')
  const visited = new Set<number>()
  let cursor: number | null = 0
  let count = 0
  while (cursor !== null) {
    if (!Number.isSafeInteger(cursor) || visited.has(cursor)) throw Error('Invalid cursor')
    visited.add(cursor)
    const { status, body } = await page.get('/sample/list?cursor=' + cursor)
    if (status !== 200) throw Error('Catalog unavailable')
    const data: Catalog = JSON.parse(body)
    for (const { id, title } of data.items) {
      issues.upsert(id, {
        title,
        description: id,
        status: project.statuses[0],
      })
      count++
    }
    cursor = data.next
  }
  state.set('count', count)
})
