import { Console } from 'node:console'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { readManagedMcp } from './managed-mcp.js'

globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr })

async function loadClientSdk(runtimeRoot) {
  const resolve = createRequire(join(runtimeRoot, 'package.json')).resolve
  const load = name => import(pathToFileURL(resolve(name)).href)
  const [{ Client, StreamableHTTPClientTransport, UnauthorizedError }, { StdioClientTransport }] =
    await Promise.all([
      load('@modelcontextprotocol/client'),
      load('@modelcontextprotocol/client/stdio'),
    ])
  return { Client, StreamableHTTPClientTransport, StdioClientTransport, UnauthorizedError }
}

const channel = createInterface({ input: process.stdin, crlfDelay: Infinity })
const frames = channel[Symbol.asyncIterator]()
const controller = new AbortController()
const receive = async expected => {
  const frame = await frames.next()
  if (frame.done) throw new Error('Native MCP worker input closed')
  const value = JSON.parse(frame.value)
  if (value.kind !== expected) throw new Error('Invalid native MCP worker message')
  return value
}
const send = value =>
  new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(value) + '\n', error => (error ? reject(error) : resolve()))
  })
channel.once('close', () => controller.abort())

try {
  const { input } = await receive('request')
  const clientSdk = await loadClientSdk(process.argv[2])
  const value = await readManagedMcp(input, {
    clientSdk,
    signal: controller.signal,
    revalidate: async () => {
      await send({ kind: 'beforeCall' })
      await receive('continue')
    },
  })
  await send({ kind: 'result', value })
} catch (error) {
  const code =
    typeof error?.code === 'string' && /^[a-z_]{1,64}$/.test(error.code)
      ? error.code
      : 'connection_mcp_failed'
  await send({ kind: 'error', code })
} finally {
  channel.close()
  process.stdin.pause()
}
