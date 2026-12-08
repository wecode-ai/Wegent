import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect } from 'node:net'
import { test } from 'node:test'

import { LocalPluginObjectStorage } from '../e2e/desktop/modules/local-plugin-object-storage.mjs'
import { until } from '../e2e/desktop/modules/plugin-regression-fixture.mjs'

test('multipart completion preserves part order and rejects invalid receipts', async t => {
  const storage = new LocalPluginObjectStorage()
  await storage.start()
  t.after(() => storage.stop())
  const object = `${storage.endpoint}/plugins/package.zip`
  const start = await fetch(`${object}?uploads`, { method: 'POST' }).then(r => r.text())
  const id = start.match(/<UploadId>(.*?)<\/UploadId>/)[1]
  const pieces = [Buffer.alloc(5 * 1024 * 1024, 65), Buffer.from('last part')]
  const etags = []
  for (const index of [1, 0]) {
    const response = await fetch(`${object}?uploadId=${id}&partNumber=${index + 1}`, {
      method: 'PUT',
      body: pieces[index],
    })
    assert.equal(response.status, 200)
    etags[index] = response.headers.get('etag')
  }
  const finish = etags =>
    fetch(`${object}?uploadId=${id}`, {
      method: 'POST',
      body: `<CompleteMultipartUpload>${etags
        .map(
          (etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag}</ETag></Part>`
        )
        .join('')}</CompleteMultipartUpload>`,
    })
  assert.equal((await finish(['wrong'])).status, 400)
  assert.equal((await fetch(object)).status, 404)
  assert.equal((await finish(etags)).status, 200)
  assert.deepEqual(
    Buffer.from(await fetch(object).then(r => r.arrayBuffer())),
    Buffer.concat(pieces)
  )
  assert.equal(storage.uploads.size, 0)
})

test('aborting a multipart upload removes its parts without publishing an object', async t => {
  const storage = new LocalPluginObjectStorage()
  await storage.start()
  t.after(() => storage.stop())
  const object = `${storage.endpoint}/plugins/package.zip`
  const start = await fetch(`${object}?uploads`, { method: 'POST' }).then(r => r.text())
  const id = start.match(/<UploadId>(.*?)<\/UploadId>/)[1]
  assert.equal((await fetch(`${object}?uploadId=${id}`, { method: 'DELETE' })).status, 204)
  assert.equal(storage.uploads.size, 0)
  assert.equal((await fetch(object)).status, 404)
})

test(
  'healthy object connections remain usable between attachment requests',
  { timeout: 10_000 },
  async t => {
    const storage = new LocalPluginObjectStorage()
    await storage.start()
    const socket = connect(storage.port, '127.0.0.1')
    t.after(async () => {
      socket.destroy()
      await storage.stop()
    })
    const closed = once(socket, 'close').then(() => 'closed')
    await once(socket, 'connect')
    let bytes = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      bytes += chunk
    })
    storage.objects.set('attachments/first.txt', Buffer.from('first-attachment'))
    socket.write('GET /attachments/first.txt HTTP/1.1\r\nHost: localhost\r\n\r\n')
    await until(
      () => bytes,
      text => text.endsWith('first-attachment'),
      'First attachment response missing'
    )

    // Observe beyond Node's default five-second idle timeout and one-second buffer.
    let idleTimer
    try {
      const outcome = await Promise.race([
        closed,
        new Promise(resolve => {
          idleTimer = setTimeout(() => resolve('open'), 6500)
        }),
      ])
      assert.equal(outcome, 'open', JSON.stringify(storage.transportEvents))
    } finally {
      clearTimeout(idleTimer)
    }

    const body = 'second-attachment'
    socket.write(
      `PUT /attachments/second.txt HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
    )
    await until(
      () => bytes.match(/HTTP\/1\.1 200/g)?.length,
      count => count === 2,
      'Second attachment response missing'
    )
    assert.equal(storage.objects.get('attachments/second.txt')?.toString(), body)
    const requests = storage.transportEvents.filter(event => event.event === 'request')
    assert.deepEqual(
      requests.map(event => event.method),
      ['GET', 'PUT']
    )
    assert.equal(requests[0].connection, requests[1].connection)
  }
)
