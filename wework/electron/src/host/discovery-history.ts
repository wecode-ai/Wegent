import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { serializePathOperation } from '../runtime/path-operation-queue.js'
import { atomicReleaseWrite } from '../runtime/release-store.js'

const day = 86_400_000
type Impression = { source: string; dismissedAt?: number }
type History = { lastShown: number; impressions: Impression[] }
type DiscoveryRecord = { lastShown?: number; tips: Record<string, History> }

async function readHistory(path: string): Promise<DiscoveryRecord> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { tips: {} }
    throw error
  }
}

// A single account transaction arbitrates simultaneous impressions across windows.
export function updateDiscoveryHistory(
  dataDirectory: string,
  scope: string,
  id: string,
  source: string,
  dismiss: boolean,
  now = Date.now()
): Promise<boolean> {
  const account = createHash('sha256').update(scope).digest('hex')
  const path = join(dataDirectory, 'discovery', account + '.json')
  return serializePathOperation(path, async () => {
    const record = await readHistory(path)
    const key = 'tip:' + id
    const history = record.tips[key]
    const impressions = history?.impressions ?? []
    const existing = impressions.find(item => item.source === source)
    if (dismiss) {
      if (!existing || existing.dismissedAt !== undefined) return false
      existing.dismissedAt = now
    } else {
      if (record.lastShown !== undefined && now - record.lastShown < 7 * day) return false
      if (impressions.length >= 3 || existing) return false
      if (history && now - history.lastShown < 14 * day) return false
      if (
        impressions.some(
          item => item.dismissedAt !== undefined && now - item.dismissedAt < 30 * day
        )
      )
        return false
      record.lastShown = now
      record.tips[key] = { lastShown: now, impressions: [...impressions, { source }] }
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await atomicReleaseWrite(path, JSON.stringify(record))
    return true
  })
}
