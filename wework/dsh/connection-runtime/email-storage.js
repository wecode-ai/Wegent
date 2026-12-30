import { randomBytes, randomUUID } from 'node:crypto'
import { link, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { mailError } from './email-client.js'

const KEY_SEGMENT = /^[a-zA-Z0-9._-]{1,80}$/
const MASTER_KEY_FILE = '.master.key'
const MASTER_KEY_BYTES = 32
const IV_BYTES = 12
const AUTH_TAG_BYTES = 16
const SCHEMA_VERSION = 1

async function syncDirectory(dirPath) {
  if (process.platform === 'win32') return
  let handle
  try {
    handle = await open(dirPath, 'r')
    await handle.sync()
  } catch (error) {
    if (error?.code === 'EINVAL' || error?.code === 'EBADF' || error?.code === 'EISDIR') return
    throw error
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

async function hasEncryptedFiles(rootDir) {
  try {
    const entries = await readdir(rootDir)
    return entries.some(name => name.endsWith('.enc.json'))
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw mailError('email_storage_unavailable')
  }
}

function validateSegment(value, label) {
  if (
    typeof value !== 'string' ||
    !KEY_SEGMENT.test(value) ||
    value === '.' ||
    value.includes('..')
  )
    throw mailError(`email_storage_invalid_${label}`)
  return value
}

async function writeAtomicFile(path, content, encoding, syncDir = syncDirectory) {
  const tempPath = `${path}.${randomUUID()}.tmp`
  let handle
  try {
    handle = await open(tempPath, 'wx', 0o600)
    await handle.writeFile(content, encoding)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(tempPath, path)
    await syncDir(dirname(path))
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

async function publishNewMasterKey(rootDir, keyPath) {
  const generated = randomBytes(MASTER_KEY_BYTES)
  const tempPath = join(rootDir, `${MASTER_KEY_FILE}.${randomUUID()}.tmp`)
  let handle
  try {
    handle = await open(tempPath, 'wx', 0o600)
    await handle.writeFile(generated)
    await handle.sync()
    await handle.close()
    handle = undefined
    // Hard-link publishes the fully synced key atomically and fails with EEXIST if another
    // writer won the race, preventing either a partial key or a silent overwrite.
    await link(tempPath, keyPath)
    return generated
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    if (error?.code === 'EEXIST') {
      const raced = await readFile(keyPath)
      if (raced.length !== MASTER_KEY_BYTES) throw mailError('email_storage_corrupt')
      return raced
    }
    throw mailError('email_storage_unavailable')
  } finally {
    await rm(tempPath, { force: true }).catch(() => {})
  }
}

/**
 * Shared device-local AES-256-GCM master key vault using atomic key publication,
 * directory fsync durability before any credential encryption, and asynchronous WebCrypto
 * operations off the event loop. Refuses to regenerate a missing master key when ciphertext
 * already exists on disk.
 */
export function createMasterKeyVault(
  rootDir,
  { hasExistingCiphertext, syncDir = syncDirectory } = {}
) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw mailError('email_storage_unavailable')
  }
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw mailError('email_storage_unavailable')

  let masterKeyPromise
  let durableDirSynced = false
  let dirSyncPromise

  function ensureDirSynced() {
    if (durableDirSynced) return Promise.resolve()
    if (!dirSyncPromise) {
      dirSyncPromise = Promise.resolve()
        .then(() => syncDir(rootDir))
        .then(() => {
          durableDirSynced = true
        })
        .catch(() => {
          dirSyncPromise = undefined
          throw mailError('email_storage_unavailable')
        })
    }
    return dirSyncPromise
  }

  async function loadMasterKey(allowCreate) {
    await mkdir(rootDir, { recursive: true, mode: 0o700 })
    const keyPath = join(rootDir, MASTER_KEY_FILE)
    let raw
    try {
      raw = await readFile(keyPath)
      if (raw.length !== MASTER_KEY_BYTES) throw mailError('email_storage_corrupt')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      if (!allowCreate) throw mailError('email_storage_corrupt')
      if ((await hasEncryptedFiles(rootDir)) || (await hasExistingCiphertext?.()))
        throw mailError('email_storage_corrupt')
      raw = await publishNewMasterKey(rootDir, keyPath)
    }
    if (allowCreate) {
      await ensureDirSynced()
    }
    return subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
  }

  function masterKey(allowCreate) {
    if (!masterKeyPromise) {
      masterKeyPromise = loadMasterKey(allowCreate).catch(error => {
        masterKeyPromise = undefined
        throw error
      })
    }
    return masterKeyPromise
  }

  return Object.freeze({
    async seal(aad, plaintext) {
      if (typeof plaintext !== 'string') throw mailError('email_storage_invalid_value')
      const secret = await masterKey(true)
      // Guarantee parent directory fsync succeeded even if an earlier attempt failed after
      // linking .master.key or if open() cached the key before directory synchronization.
      await ensureDirSynced()
      const iv = randomBytes(IV_BYTES)
      const sealed = Buffer.from(
        await subtle.encrypt(
          {
            name: 'AES-GCM',
            iv,
            additionalData: Buffer.from(aad, 'utf8'),
            tagLength: AUTH_TAG_BYTES * 8,
          },
          secret,
          Buffer.from(plaintext, 'utf8')
        )
      )
      return {
        v: SCHEMA_VERSION,
        iv: iv.toString('base64'),
        tag: sealed.subarray(sealed.length - AUTH_TAG_BYTES).toString('base64'),
        data: sealed.subarray(0, sealed.length - AUTH_TAG_BYTES).toString('base64'),
      }
    },
    async open(aad, record) {
      const secret = await masterKey(false)
      try {
        if (
          record?.v !== SCHEMA_VERSION ||
          typeof record.iv !== 'string' ||
          typeof record.tag !== 'string' ||
          typeof record.data !== 'string'
        )
          throw mailError('email_storage_corrupt')
        const iv = Buffer.from(record.iv, 'base64')
        const tag = Buffer.from(record.tag, 'base64')
        const data = Buffer.from(record.data, 'base64')
        if (iv.length !== IV_BYTES || tag.length !== AUTH_TAG_BYTES)
          throw mailError('email_storage_corrupt')
        const decrypted = await subtle.decrypt(
          {
            name: 'AES-GCM',
            iv,
            additionalData: Buffer.from(aad, 'utf8'),
            tagLength: AUTH_TAG_BYTES * 8,
          },
          secret,
          Buffer.concat([data, tag])
        )
        return Buffer.from(decrypted).toString('utf8')
      } catch (error) {
        if (error?.code === 'email_storage_corrupt') throw error
        throw mailError('email_storage_corrupt')
      }
    },
  })
}

/**
 * Device-local AES-256-GCM key-value storage for headless/remote connection runtimes
 * where Electron safeStorage is unavailable. Mirrors `weworkSecureStorage.scope(...)`.
 */
export function createFileSecureStorage(rootDir, options = {}) {
  const vault = createMasterKeyVault(rootDir, options)
  const syncDir = options.syncDir ?? syncDirectory
  return Object.freeze({
    scope(namespace) {
      validateSegment(namespace, 'namespace')
      const entryInfo = key => {
        validateSegment(key, 'key')
        const aad = `${namespace}.${key}`
        return { aad, path: join(rootDir, `${aad}.enc.json`) }
      }
      return Object.freeze({
        async get(key) {
          const { aad, path } = entryInfo(key)
          let raw
          try {
            raw = await readFile(path, 'utf8')
          } catch (error) {
            if (error?.code === 'ENOENT') return undefined
            throw mailError('email_storage_unavailable')
          }
          let parsed
          try {
            parsed = JSON.parse(raw)
          } catch {
            throw mailError('email_storage_corrupt')
          }
          return vault.open(aad, parsed)
        },
        async set(key, value) {
          const { aad, path } = entryInfo(key)
          const payload = JSON.stringify(await vault.seal(aad, value))
          try {
            await writeAtomicFile(path, payload, 'utf8', syncDir)
          } catch {
            throw mailError('email_storage_unavailable')
          }
        },
        async delete(key) {
          const { path } = entryInfo(key)
          try {
            await rm(path, { force: true })
          } catch {
            throw mailError('email_storage_unavailable')
          }
        },
      })
    },
  })
}
