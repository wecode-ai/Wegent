import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, request as forwardRequest } from 'node:http'
import { join } from 'node:path'

const [upstreamBaseUrl, lifecycleDirectory] = process.argv.slice(2)
const token = process.env.WEWORK_IMAGE_PROVIDER_TOKEN
if (!upstreamBaseUrl || !lifecycleDirectory || !token) {
  throw new Error('Image adapter requires upstream, lifecycle directory and host token')
}
const upstream = new URL(upstreamBaseUrl)
if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1') {
  throw new Error('Image adapter fixture requires a loopback HTTP upstream')
}
const paths = new Set(['/v1/images/generations', '/v1/images/edits'])

function sendError(response, status, message) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ error: { message } }))
}

const server = createServer((request, response) => {
  if (request.headers.authorization !== `Bearer ${token}`) {
    request.resume()
    sendError(response, 401, 'Image adapter authentication required')
    return
  }
  if (request.method !== 'POST' || !paths.has(request.url)) {
    request.resume()
    sendError(response, 404, 'Unknown image adapter endpoint')
    return
  }
  const headers = {
    authorization: 'Bearer openai-images-protocol-fixture-key',
    'x-wework-image-adapter': String(process.pid),
  }
  for (const name of ['content-type', 'content-length']) {
    if (request.headers[name]) headers[name] = request.headers[name]
  }
  const forwarded = forwardRequest(
    `${upstreamBaseUrl.replace(/\/$/, '')}${request.url.slice('/v1'.length)}`,
    { method: 'POST', headers },
    result => {
      response.writeHead(result.statusCode, {
        'content-type': result.headers['content-type'] ?? 'application/json',
      })
      result.on('error', () => response.destroy())
      result.pipe(response)
    }
  )
  forwarded.on('error', () => {
    console.error('Image adapter upstream request failed')
    if (response.headersSent) response.destroy()
    else sendError(response, 502, 'Image adapter upstream request failed')
  })
  request.on('error', () => forwarded.destroy())
  response.on('close', () => {
    if (!response.writableFinished) forwarded.destroy()
  })
  request.pipe(forwarded)
})

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`
  await mkdir(lifecycleDirectory, { recursive: true })
  await writeFile(
    join(lifecycleDirectory, `${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      baseUrl,
    })
  )
  process.stdin.once('end', () => {
    server.close(() => process.exit(0))
    server.closeAllConnections()
  })
  process.stdin.resume()
  process.stdout.write(
    JSON.stringify({
      type: 'wework.image-provider.ready',
      protocol: 'openai-images',
      baseUrl,
    }) + '\n'
  )
} catch {
  console.error('Image adapter startup failed')
  process.exit(1)
}
