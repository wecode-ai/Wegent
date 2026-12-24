// Index snapshots by owner, device and model. Only fetch a past design when it is previewed.
export const retained = 32
export function versionNumbers(latest: number) {
  return Array.from({ length: Math.min(retained, latest) }, (_, i) => latest - i)
}

export function cadHistory(key: string, content?: string, version?: number) {
  return new Promise<{ number: number; content: string }>((resolve, reject) => {
    const request = indexedDB.open('wework-cad-history', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('versions')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const transaction = db.transaction(
        'versions',
        content === undefined ? 'readonly' : 'readwrite'
      )
      db.close()
      const store = transaction.objectStore('versions')
      let result: { number: number; content: string } | undefined
      transaction.onabort = () => reject(transaction.error)
      transaction.oncomplete = () =>
        result ? resolve(result) : reject(new Error('Missing version'))
      const read = (number: number) => {
        const previous = store.get([key, number])
        previous.onsuccess = () => {
          if (content !== undefined && previous.result !== content) {
            const next = number + 1
            store.put(next, key)
            store.put(content, [key, next])
            if (next > retained) store.delete([key, next - retained])
            result = { number: next, content }
          } else if (typeof previous.result === 'string')
            result = { number, content: previous.result }
        }
      }
      if (version !== undefined) read(version)
      else {
        const latest = store.get(key)
        latest.onsuccess = () => read(latest.result ?? 0)
      }
    }
  })
}
