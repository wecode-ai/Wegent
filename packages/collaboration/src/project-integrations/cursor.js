// Measure how long an unchanged in-flight revision has been observed locally.
// No device compares its own wall clock to a timestamp written by a peer.
export function projectCursor(call, point, observations, writable = true, foreground = false) {
  const entry = { scope: 'project', collection: point.collection, key: point.key }
  const origin = JSON.stringify([entry.collection, entry.key])
  let revision
  let previous
  let completion
  const batch = {
    get occupied() {
      return batch.result === 'occupied'
    },
    result: undefined,
    acquired: false,
    async has(signature, output) {
      const result = await batch.check(signature, output)
      batch.result = result
      return result !== 'acquired' && result !== 'available'
    },
    async check(signature, output) {
      const last = await call('data.get', entry)
      previous = last?.value?.signature
      const { outcome, finishedAt } = last?.value ?? {}
      completion =
        ['written', 'empty', 'failed'].includes(outcome) && Number.isSafeInteger(finishedAt)
          ? { outcome, finishedAt }
          : undefined
      if (previous === signature) return 'processed'
      if (last?.value?.pending) {
        const since = observations.get(origin)
        if (since?.revision !== last.revision) {
          if (observations.size >= 256) observations.delete(observations.keys().next().value)
          observations.set(origin, { revision: last.revision, time: performance.now() })
        }
        if (
          !since ||
          since.revision !== last.revision ||
          // Foreground calls can spend 30s awaiting their reservation and 120s on the model.
          performance.now() - since.time < (last.value.foreground === true ? 155_000 : 125_000)
        ) {
          return 'occupied'
        }
      }
      observations.delete(origin)
      if (
        await call('data.get', { scope: 'project', collection: output.collection, key: output.key })
      )
        return 'exists'
      if (!writable) return 'available'
      try {
        const record = await call('data.put', {
          ...entry,
          revision: last?.revision ?? 0,
          value: {
            signature: previous,
            ...completion,
            pending: true,
            ...(foreground ? { foreground: true } : {}),
          },
        })
        revision = record.revision
        batch.acquired = true
        return 'acquired'
      } catch (error) {
        if (!revisionConflict(error)) throw error
        return 'occupied'
      }
    },
    async finish(signature = previous, write = call, outcome) {
      if (!batch.acquired) return
      // Completion is part of the same CAS. Local previews release without a run outcome.
      const value = outcome
        ? { signature, outcome, finishedAt: Date.now() }
        : { signature, ...completion }
      await write('data.put', { ...entry, revision, value })
      batch.acquired = false
    },
  }
  return batch
}

export function revisionConflict(error) {
  return error?.status === 409 || error?.code === 'CONFLICT' || error?.code === 'conflict'
}
