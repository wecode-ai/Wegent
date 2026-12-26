import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { createWriteStream } from 'node:fs'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { createServer, connect } from 'node:net'
import { until } from './plugin-regression-fixture.mjs'
import { reservePort } from '../port-reservation.mjs'

const run = promisify(execFile)
// GreenMail 2.1.15 fixes APPEND noon timestamps being parsed as midnight.
const VERSION = '2.1.15'
const SMTP_STARTUP_TIMEOUT_MS = 15_000
const SHA256 = '91d58798698cac357f015365240383b936ced2f2a1a9f7db37d9e3e1a31391b1'
const GREENMAIL_URL = `https://repo.maven.apache.org/maven2/com/icegreen/greenmail-standalone/${VERSION}/greenmail-standalone-${VERSION}.jar`
const DOWNLOAD_ATTEMPTS = 4
const TRANSIENT_DOWNLOAD_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504])
const DOWNLOAD_TIMEOUT_MS = 30_000
const MAX_RETRY_DELAY_MS = 10_000

function retryDelayMs(response, attempt) {
  const retryAfter = response?.headers?.get('retry-after')
  const seconds = retryAfter ? Number(retryAfter) : Number.NaN
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS)
  }
  return Math.min(1000 * 2 ** attempt, MAX_RETRY_DELAY_MS)
}

// Shared CI runners can briefly receive 429s from Maven Central. Retry only
// transient responses, keeping the pinned artifact verification below intact.
async function downloadGreenMailJar() {
  for (let attempt = 1; ; attempt += 1) {
    let response
    try {
      response = await fetch(GREENMAIL_URL, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      if (response.ok) {
        return { response, bytes: Buffer.from(await response.arrayBuffer()) }
      }
    } catch (error) {
      if (attempt === DOWNLOAD_ATTEMPTS) throw error
      if (response?.body) await response.body.cancel().catch(() => undefined)
      await new Promise(resolve => setTimeout(resolve, retryDelayMs(response, attempt - 1)))
      continue
    }
    if (!TRANSIENT_DOWNLOAD_STATUSES.has(response.status) || attempt === DOWNLOAD_ATTEMPTS) {
      return { response, bytes: null }
    }
    if (response.body) await response.body.cancel().catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, retryDelayMs(response, attempt - 1)))
  }
}

async function startImapProxy(port, targetPort) {
  let online = true
  const sockets = new Set()
  const track = socket => {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
  }
  const server = createServer(socket => {
    track(socket)
    if (!online) return socket.destroy()
    const upstream = connect(targetPort, '127.0.0.1')
    track(upstream)
    socket.once('close', () => upstream.destroy())
    upstream.once('close', () => socket.destroy())
    socket.pipe(upstream).pipe(socket)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return {
    pause() {
      online = false
      for (const socket of sockets) socket.destroy()
    },
    resume() {
      online = true
    },
    async close() {
      online = false
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

// GreenMail is a real, isolated IMAP/SMTP service. No production mailboxes are used.
export async function startRealMailServer(directory, runtimeRoot) {
  const { stdout, stderr } = await run('java', ['-version'])
  const version = `${stdout}\n${stderr}`.match(/version "(?:1\.)?(\d+)/)?.[1]
  assert.ok(
    Number(version) >= 11,
    `GreenMail ${VERSION} requires Java 11 or newer on PATH; select a supported JDK before running the mail checkpoint. Detected: ${stdout.trim()} ${stderr.trim()}`
  )
  await mkdir(directory, { recursive: true })
  const jar = join(directory, 'greenmail.jar')
  const { response, bytes } = await downloadGreenMailJar()
  assert.equal(response.ok, true, `GreenMail download failed: ${response.status}`)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), SHA256)
  await writeFile(jar, bytes)
  const certificate = join(directory, 'mail-ca.pem')
  const keystore = join(directory, 'mail.p12')
  const fixturePassword = 'isolated-mail-test'
  await run('keytool', [
    '-genkeypair',
    '-alias',
    'mail',
    '-keyalg',
    'RSA',
    '-keystore',
    keystore,
    '-storetype',
    'PKCS12',
    '-storepass',
    fixturePassword,
    '-keypass',
    fixturePassword,
    '-dname',
    'CN=localhost',
    '-ext',
    'SAN=dns:localhost,ip:127.0.0.1',
    '-validity',
    '2',
    '-noprompt',
  ])
  await run('keytool', [
    '-exportcert',
    '-rfc',
    '-alias',
    'mail',
    '-keystore',
    keystore,
    '-storepass',
    fixturePassword,
    '-file',
    certificate,
  ])
  const require = createRequire(join(runtimeRoot, 'package.json'))
  const { ImapFlow } = require('imapflow')
  const nodemailer = require('nodemailer')
  const ca = await readFile(certificate)
  const imapPort = await reservePort()
  const smtpPort = await reservePort(undefined, { excludedPorts: [imapPort] })
  const proxyPort = await reservePort(undefined, { excludedPorts: [imapPort, smtpPort] })
  const proxy = await startImapProxy(proxyPort, imapPort)
  // Keep the process log next to failure.txt so CI retains it after pruning the fixture.
  const log = createWriteStream(join(dirname(directory), 'greenmail.log'))
  const child = spawn(
    'java',
    [
      '-Xms16m',
      '-Xmx128m',
      `-Dgreenmail.startup.timeout=${SMTP_STARTUP_TIMEOUT_MS}`,
      '-Dgreenmail.imaps.hostname=127.0.0.1',
      `-Dgreenmail.imaps.port=${imapPort}`,
      '-Dgreenmail.smtps.hostname=127.0.0.1',
      `-Dgreenmail.smtps.port=${smtpPort}`,
      '-Dgreenmail.users=owner:isolated-mail-test@example.com,sender:isolated-mail-test@example.com',
      `-Dgreenmail.tls.keystore.file=${keystore}`,
      `-Dgreenmail.tls.keystore.password=${fixturePassword}`,
      '-jar',
      jar,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  )
  child.stdout.pipe(log)
  child.stderr.pipe(log, { end: false })
  const config = {
    email: 'owner@example.com',
    username: 'owner',
    password: fixturePassword,
    imap: { host: 'localhost', port: proxyPort, secure: true },
    smtp: { host: 'localhost', port: smtpPort, secure: true },
  }
  const imap = async (username, action) => {
    const client = new ImapFlow({
      ...config.imap,
      auth: { user: username, pass: fixturePassword },
      tls: { ca },
      logger: false,
      connectionTimeout: 10000,
      socketTimeout: 10000,
    })
    client.on('error', () => {})
    try {
      await client.connect()
      await client.mailboxOpen('INBOX', { readOnly: true })
      return await action(client)
    } finally {
      client.close()
    }
  }
  const stop = async () => {
    await proxy.close()
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('close', resolve))
      child.kill()
      await exited
    }
    log.end()
  }
  const senderTransport = () =>
    nodemailer.createTransport({
      ...config.smtp,
      tls: { ca },
      auth: { user: 'sender', pass: fixturePassword },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 10000,
    })
  try {
    await once(child, 'spawn')
    // Authentication becomes available after GreenMail provisions the users.
    const smtp = senderTransport()
    let lastFailure
    try {
      await until(
        async () => {
          if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(
              `GreenMail exited before fixture readiness: ${child.exitCode ?? child.signalCode}`
            )
          }
          try {
            return await smtp.verify()
          } catch (error) {
            if ((error.originalCode ?? error.code) !== 'ECONNREFUSED' && error.responseCode !== 535)
              throw error
            lastFailure = error
            return false
          }
        },
        Boolean,
        'GreenMail did not accept an authenticated SMTPS connection',
        SMTP_STARTUP_TIMEOUT_MS
      )
    } catch (error) {
      if (lastFailure && !error.cause) error.cause = lastFailure
      throw error
    } finally {
      smtp.close()
    }
    await imap('owner', () => {})
  } catch (error) {
    await stop()
    throw error
  }
  return {
    config,
    certificate,
    stop,
    pauseImap: () => proxy.pause(),
    resumeImap: () => proxy.resume(),
    async append(subject, text, messageId, internalDate) {
      assert.ok(internalDate instanceof Date && Number.isFinite(internalDate.getTime()))
      const transport = nodemailer.createTransport({ streamTransport: true, buffer: true })
      const encoded = await transport.sendMail({
        from: 'sender@example.com',
        to: config.email,
        subject,
        text,
        messageId,
        date: internalDate,
      })
      return imap('owner', async client => {
        const added = await client.append('INBOX', encoded.message, [], internalDate)
        assert.ok(added.uid, 'Real IMAP APPEND must return a UID')
        const stored = await client.fetchOne(
          added.uid,
          { uid: true, internalDate: true },
          { uid: true }
        )
        assert.equal(
          new Date(stored.internalDate).getTime(),
          Math.floor(internalDate.getTime() / 1000) * 1000
        )
        return { uid: added.uid, internalDate: new Date(stored.internalDate).toISOString() }
      })
    },
    async deliver(subject, text, messageId) {
      const smtp = senderTransport()
      try {
        const result = await smtp.sendMail({
          from: 'sender@example.com',
          to: config.email,
          subject,
          text,
          messageId,
        })
        assert.deepEqual(result.rejected, [])
      } finally {
        smtp.close()
      }
    },
    async received(username = 'sender') {
      return imap(username, async client => {
        const uids = await client.search({ all: true }, { uid: true })
        return uids.length
          ? client.fetchAll(uids, { envelope: true, source: true }, { uid: true })
          : []
      })
    },
  }
}
