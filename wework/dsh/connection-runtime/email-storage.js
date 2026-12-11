import { randomBytes, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { mailError } from './email-client.js'

const KEY_SEGMENT = /^[a-zA-Z0-9._-]{1,80}$/
const MASTER_KEY_FILE = '.master.key'
const MASTER_KEY_BYTES = 32
const IV_BYTES = 12
const AUTH_TAG_BYTES = 16
const SCHEMA_VERSION = 1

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

async function writeAtomicFile(path, content, encoding) {
  const tempPath = `${path}.${randomUUID()}.tmp`
  let handle
  try {
    handle = await open(tempPath, 'wx', 0o600)
    await handle.writeFile(content, encoding)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(tempPath, path)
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
    // Hard-link publishes the fully synced file atomically and fails with EEXIST if another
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
 * Device-local AES-256-GCM key-value storage for headless/remote connection runtimes
 * where Electron safeStorage is unavailable. Mirrors `weworkSecureStorage.scope(...)`
 * and runs encryption/decryption asynchronously via WebCrypto.
 */
export function createFileSecureStorage(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw mailError('email_storage_unavailable')
  }
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw mailError('email_storage_unavailable')

  let masterKeyPromise

  async function loadMasterKey() {
    await mkdir(rootDir, { recursive: true, mode: 0o700 })
    const keyPath = join(rootDir, MASTER_KEY_FILE)
    let raw
    try {
      raw = await readFile(keyPath)
      if (raw.length !== MASTER_KEY_BYTES) throw mailError('email_storage_corrupt')
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      raw = await publishNewMasterKey(rootDir, keyPath)
    }
    return subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
  }

  function masterKey() {
    masterKeyPromise ??= loadMasterKey().catch(error => {
      masterKeyPromise = undefined
      throw error
    })
    return masterKeyPromise
  }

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
          const secret = await masterKey()
          try {
            const parsed = JSON.parse(raw)
            if (
              parsed?.v !== SCHEMA_VERSION ||
              typeof parsed.iv !== 'string' ||
              typeof parsed.tag !== 'string' ||
              typeof parsed.data !== 'string'
            )
              throw mailError('email_storage_corrupt')
            const iv = Buffer.from(parsed.iv, 'base64')
            const tag = Buffer.from(parsed.tag, 'base64')
            const data = Buffer.from(parsed.data, 'base64')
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
        async set(key, value) {
          if (typeof value !== 'string') throw mailError('email_storage_invalid_value')
          const { aad, path } = entryInfo(key)
          const secret = await masterKey()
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
              Buffer.from(value, 'utf8')
            )
          )
          const data = sealed.subarray(0, sealed.length - AUTH_TAG_BYTES)
          const tag = sealed.subarray(sealed.length - AUTH_TAG_BYTES)
          const payload = JSON.stringify({
            v: SCHEMA_VERSION,
            iv: iv.toString('base64'),
            tag: tag.toString('base64'),
            data: data.toString('base64'),
          })
          try {
            await writeAtomicFile(path, payload, 'utf8')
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
