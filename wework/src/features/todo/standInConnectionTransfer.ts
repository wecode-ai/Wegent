import type { StandInSourceConnection } from '@/api/personalStandIn'
import type { StandInExecutorApi } from '@/api/standIn'

export function transferredConnection(
  connection: StandInSourceConnection
): StandInSourceConnection {
  const settings = { ...connection }
  delete settings.boundary
  delete settings.pendingTakeover
  delete settings.resumePending
  if (settings.subscriptionId && settings.generation && settings.transport !== 'cli') {
    return { ...settings, pendingTakeover: true, resumePending: true }
  }
  return settings
}

export async function checkTargetConnectionProviders(
  api: StandInExecutorApi,
  deviceId: string,
  connections?: StandInSourceConnection[]
) {
  if (!connections?.length) return
  const ids = [...new Set(connections.map(connection => connection.providerId))]
  const batchSize = 4
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    await Promise.all(
      ids.slice(offset, offset + batchSize).map(async providerId => {
        const { items } = await api.connectionProviders(deviceId, { providerId })
        if (
          items.some(
            provider => provider.id === providerId && provider.availability.status === 'ready'
          )
        )
          return
        throw Object.assign(new Error('Connect this provider on the destination device'), {
          code: 'stand_in_target_connection_unavailable',
        })
      })
    )
  }
}
