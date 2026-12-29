// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { once } from 'node:events'
import { chmod, lstat } from 'node:fs/promises'
import { createServer, createConnection } from 'node:net'
import { dirname, isAbsolute } from 'node:path'

// Only the broker may write this dedicated directory. A private Unix group
// needs traverse access and can connect, but cannot replace the socket.
async function validate(path, listener) {
  if (!isAbsolute(path) || path.includes('\0') || Buffer.byteLength(path) > 100) {
    throw new Error('Expected a short absolute socket path')
  }
  const parent = await lstat(dirname(path))
  if (!parent.isDirectory() || (parent.mode & 0o027) !== 0) {
    throw new Error('Expected a protected broker directory')
  }
  if (listener) {
    if (parent.uid !== process.getuid()) throw new Error('Broker must own the socket directory')
    return
  }
  const endpoint = await lstat(path)
  if (!endpoint.isSocket() || endpoint.uid !== parent.uid || (endpoint.mode & 0o007) !== 0) {
    throw new Error('Unexpected broker socket')
  }
}

// Exactly one outstanding read per connection. Bound a frame before allocating
// its payload and copy each input byte once, even for fragmented messages.
function channel(socket, limit) {
  const header = Buffer.alloc(4)
  let buffer = header
  let offset = 0
  let receive
  const close = () => socket.destroy()
  const registration = setTimeout(close, 5000)
  socket.on('error', close)
  const closed = new Promise(resolve =>
    socket.once('close', () => {
      clearTimeout(registration)
      resolve()
    })
  )
  socket.on('data', chunk => {
    try {
      let start = 0
      while (start < chunk.length && !socket.destroyed) {
        const size = chunk.copy(buffer, offset, start)
        start += size
        offset += size
        if (offset !== buffer.length) return
        offset = 0
        if (buffer === header) {
          const length = header.readUInt32BE()
          if (!length || length > limit) return close()
          buffer = Buffer.alloc(length)
        } else {
          const message = JSON.parse(buffer.toString('utf8'))
          buffer = header
          clearTimeout(registration)
          receive(message)
        }
      }
    } catch {
      close()
    }
  })
  return {
    closed,
    close,
    receive(handler) {
      receive = handler
    },
    send(message) {
      if (socket.destroyed) return
      try {
        const bytes = Buffer.from(JSON.stringify(message))
        if (bytes.length > 512 * 1024) return close()
        const prefix = Buffer.alloc(4)
        prefix.writeUInt32BE(bytes.length)
        socket.write(Buffer.concat([prefix, bytes]))
      } catch {
        close()
      }
    },
  }
}

export async function localListener(path, register) {
  await validate(path, true)
  const connected = new Set()
  const server = createServer(socket => {
    const link = channel(socket, 512 * 1024)
    connected.add(link)
    link.closed.then(() => connected.delete(link))
    register(link)
  })
  server.maxConnections = 128
  server.listen(path)
  await once(server, 'listening')
  const close = async () => {
    const stopped = new Promise(resolve => server.close(resolve))
    for (const link of connected) link.close()
    await stopped
  }
  try {
    await chmod(path, 0o660)
  } catch (error) {
    await close()
    throw error
  }
  return { close }
}

export async function openChannel(path) {
  await validate(path, false)
  return channel(createConnection(path), 8192)
}
