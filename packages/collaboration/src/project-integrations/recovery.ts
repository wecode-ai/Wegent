// Each slot waits for its own first run. A slow read in one slot cannot block the other.
export async function restorePool<T>(
  items: readonly T[],
  signal: AbortSignal,
  restore: (item: T) => Promise<void>,
  rejected: (error: unknown) => void
) {
  let next = 0
  async function worker() {
    while (next < items.length && !signal.aborted) {
      const item = items[next++]
      try {
        await restore(item)
      } catch (error) {
        if (!signal.aborted) rejected(error)
      }
    }
  }
  await Promise.all([worker(), worker()])
}
