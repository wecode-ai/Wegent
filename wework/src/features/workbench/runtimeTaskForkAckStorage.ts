import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { isElectronRuntime } from '@/lib/runtime-environment'

const STORE = 'acknowledgements'
let database: Promise<IDBDatabase> | undefined

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('wework-fork-receipts', 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => {
      const connection = request.result
      connection.onversionchange = () => {
        connection.close()
        database = undefined
      }
      resolve(connection)
    }
    request.onerror = () => reject(request.error)
  }).catch(error => {
    database = undefined
    throw error
  })
  return database
}

async function browserStore<T>(
  writable: boolean,
  apply: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDatabase()
  return new Promise<T>((resolve, reject) => {
    const transaction = writable
      ? db.transaction(STORE, 'readwrite', { durability: 'strict' })
      : db.transaction(STORE, 'readonly')
    const request = apply(transaction.objectStore(STORE))
    transaction.oncomplete = () => resolve(request.result)
    transaction.onabort = () => reject(transaction.error ?? request.error)
  })
}

type StoredTicket = { raw: string; revision: string }

function readDesktopTicket(owner: string, key: string) {
  return invokeDesktopHost<StoredTicket | null>('rendererStorage.readPendingForkOperation', {
    key,
    acknowledgementOwner: owner,
  })
}

export async function writeForkAckTicket(
  owner: string,
  key: string,
  raw: string
): Promise<boolean> {
  if (isElectronRuntime()) {
    const previous = await readDesktopTicket(owner, key)
    await invokeDesktopHost('rendererStorage.writePendingForkOperation', {
      key,
      acknowledgementOwner: owner,
      expected: previous?.revision ?? null,
      raw,
      preserveDamaged: false,
    })
  } else {
    if (typeof indexedDB === 'undefined') return false
    await browserStore(true, store => store.put(raw, [owner, key]))
  }
  return true
}

export async function removeForkAckTicket(owner: string, key: string) {
  if (isElectronRuntime()) {
    const previous = await readDesktopTicket(owner, key)
    if (!previous) return
    await invokeDesktopHost('rendererStorage.writePendingForkOperation', {
      key,
      acknowledgementOwner: owner,
      expected: previous.revision,
      raw: null,
      preserveDamaged: false,
    })
  } else if (typeof indexedDB !== 'undefined') {
    await browserStore(true, store => store.delete([owner, key]))
  }
}

export async function readForkAckTicket(owner: string, key: string): Promise<string | null> {
  if (isElectronRuntime()) return (await readDesktopTicket(owner, key))?.raw ?? null
  if (typeof indexedDB === 'undefined') return null
  const raw: unknown = await browserStore(false, store => store.get([owner, key]))
  return typeof raw === 'string' ? raw : null
}

export async function* listForkAckTickets(owner: string): AsyncGenerator<string> {
  if (isElectronRuntime()) {
    yield* await invokeDesktopHost<string[]>('rendererStorage.listForkAcknowledgements', { owner })
    return
  }
  if (typeof indexedDB === 'undefined') return
  let after = ''
  for (;;) {
    const range = IDBKeyRange.bound([owner, after], [owner, []], true, true)
    const keys = await browserStore(false, store => store.getAllKeys(range, 16))
    if (!keys.length) return
    for (const key of keys) {
      if (Array.isArray(key) && typeof key[1] === 'string') {
        after = key[1]
        yield after
      }
    }
  }
}
