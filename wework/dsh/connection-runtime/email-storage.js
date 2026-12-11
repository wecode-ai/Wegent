import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { mailError } from './email-client.js'

const KEY_SEGMENT = /^[a-zA-Z0-9._-]{1,80}$/
const MASTER_KEY_FILE = '.master.key'
const MASTER_KEY_BYTES = 32
const IV_BYTES = 12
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

/**
 * Device-local AES-256-GCM key-value storage for headless/remote connection runtimes
 * where Electron safeStorage is unavailable. Mirrors `weworkSecureStorage.scope(...)`.
 */
export function createFileSecureStorage(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw mailError('email_storage_unavailable')
  }
  let masterKeyPromise

  async function loadMasterKey() {
    await mkdir(rootDir, { recursive: true, mode: 0o700 })
    const keyPath = join(rootDir, MASTER_KEY_FILE)
    try {
      const existing = await readFile(keyPath)
      if (existing.length !== MASTER_KEY_BYTES) throw mailError('email_storage_corrupt')
      return existing
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const generated = randomBytes(MASTER_KEY_BYTES)
    try {
      await writeFile(keyPath, generated, { mode: 0o600, flag: 'wx' })
      return generated
    } catch (error) {
      if (error?.code !== 'EEXIST') throw mailError('email_storage_unavailable')
      const raced = await readFile(keyPath)
      if (raced.length !== MASTER_KEY_BYTES) throw mailError('email_storage_corrupt')
      return raced
    }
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
            if (iv.length !== IV_BYTES || tag.length !== 16)
              throw mailError('email_storage_corrupt')
            const decipher = createDecipheriv('aes-256-gcm', secret, iv)
            decipher.setAAD(Buffer.from(aad, 'utf8'))
            decipher.setAuthTag(tag)
            return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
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
          const cipher = createCipheriv('aes-256-gcm', secret, iv)
          cipher.setAAD(Buffer.from(aad, 'utf8'))
          const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
          const payload = JSON.stringify({
            v: SCHEMA_VERSION,
            iv: iv.toString('base64'),
            tag: cipher.getAuthTag().toString('base64'),
            data: encrypted.toString('base64'),
          })
          const tempPath = `${path}.${randomUUID()}.tmp`
          try {
            await writeFile(tempPath, payload, { mode: 0o600 })
            await rename(tempPath, path)
          } catch {
            await rm(tempPath, { force: true }).catch(() => {})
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
