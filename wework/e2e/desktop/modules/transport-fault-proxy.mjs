import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { Transform } from 'node:stream'

function withResponseTiming(headers, request, entry) {
  if (!entry.responseTimingId) return headers
  assert.match(entry.responseTimingId, /^[a-zA-Z0-9-]+$/)
  return {
    ...headers,
    'server-timing': [
      headers['server-timing'],
      `wework-e2e-response;desc="${entry.responseTimingId}"`,
    ]
      .filter(Boolean)
      .join(', '),
    'timing-allow-origin': request.headers.origin ?? '*',
  }
}

// Preserve original frames, including masks, while observing complete text messages.
class WebSocketMessageFilter extends Transform {
  constructor(filter) {
    super()
    this.filter = filter
    this.buffer = Buffer.alloc(0)
    this.fragment = null
  }

  _transform(chunk, _encoding, done) {
    try {
      this.buffer = Buffer.concat([this.buffer, chunk])
      while (this.readFrame()) {}
      done()
    } catch (error) {
      done(error)
    }
  }

  readFrame() {
    if (this.buffer.length < 2) return false
    const masked = Boolean(this.buffer[1] & 128)
    let length = this.buffer[1] & 127
    let offset = 2
    if (length === 126) {
      if (this.buffer.length < 4) return false
      length = this.buffer.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (this.buffer.length < 10) return false
      const size = this.buffer.readBigUInt64BE(2)
      assert.ok(size <= 8n * 1024n * 1024n, 'Capability gate frame exceeds its bounded buffer')
      length = Number(size)
      offset = 10
    }
    const start = offset + (masked ? 4 : 0)
    if (this.buffer.length < start + length) return false
    const frame = this.buffer.subarray(0, start + length)
    this.buffer = this.buffer.subarray(frame.length)
    const payload = Buffer.from(frame.subarray(start))
    if (masked)
      for (let index = 0; index < payload.length; index += 1)
        payload[index] ^= frame[offset + (index % 4)]
    this.acceptFrame(frame, payload)
    return true
  }

  acceptFrame(frame, payload) {
    const opcode = frame[0] & 15
    if (opcode >= 8) {
      this.push(frame)
      return
    }
    assert.equal(frame[0] & 112, 0, 'Capability gate requires uncompressed WebSocket messages')
    if (opcode !== 0) {
      assert.equal(this.fragment, null, 'Interleaved WebSocket data messages')
      this.fragment = { opcode, frames: [], payloads: [] }
    }
    assert.ok(this.fragment, 'Unexpected WebSocket continuation')
    this.fragment.frames.push(frame)
    this.fragment.payloads.push(payload)
    if (!(frame[0] & 128)) return
    const message = this.fragment
    this.fragment = null
    const held =
      message.opcode === 1 &&
      this.filter(Buffer.concat(message.payloads).toString('utf8'), message.frames, this)
    if (!held) for (const original of message.frames) this.push(original)
  }
}

function capabilitySyncRequest(text) {
  const packet = text.match(/^42(\/[^,]+,)?(\d+)(\[.*)$/s)
  if (!packet) return null
  const [event, payload] = JSON.parse(packet[3])
  return event === 'device:sync_capabilities'
    ? { namespace: packet[1] ?? '', id: packet[2], payload }
    : null
}

function capabilityAcknowledgement(text, request) {
  const prefix = `43${request.namespace}${request.id}[`
  if (!text.startsWith(prefix)) return null
  const [response] = JSON.parse(text.slice(prefix.length - 1))
  const items = name =>
    (response[name] ?? []).map(item => ({ name: item.name, status: item.status }))
  return {
    success: response.success,
    scope: response.scope,
    pluginSync: response.plugin_sync,
    skills: items('skills'),
    mcps: items('mcps'),
  }
}

/** Loopback transport faults only: never fabricate an API response. */
export class TransportFaultProxy {
  constructor(target, { preserveHost = false } = {}) {
    this.target = new URL(target)
    assert.equal(this.target.protocol, 'http:')
    assert.ok(['127.0.0.1', 'localhost'].includes(this.target.hostname))
    this.requests = []
    this.sockets = new Set()
    this.upstreams = new Set()
    this.pausedRequests = new Set()
    this.websockets = new Set()
    this.deviceSockets = new Set()
    this.rule = () => null
    this.jsonRule = null
    this.paused = false
    this.acknowledgementsPaused = false
    this.preserveHost = preserveHost
    this.webSocketsDisconnected = false
    this.capabilitySyncGate = null
    this.registrationFault = null
    this.stopPromise = null
    this.server = createServer((request, response) => this.forward(request, response))
    // Only configured faults may interrupt healthy traffic. Teardown closes
    // tracked sockets; an idle timer must not race the next package request.
    this.server.keepAliveTimeout = 0
    this.server.on('connection', socket => this.track(socket))
    this.server.on('upgrade', (request, socket, head) => this.upgrade(request, socket, head))
  }

  track(socket) {
    this.sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => this.sockets.delete(socket))
  }

  options(request) {
    return {
      hostname: this.target.hostname,
      port: this.target.port,
      path: request.url,
      method: request.method,
      headers: {
        ...request.headers,
        host: this.preserveHost ? request.headers.host : this.target.host,
      },
    }
  }

  forward(request, response) {
    const url = new URL(request.url, this.target)
    // Retain no headers, tokens, request bodies or device query strings.
    const entry = {
      method: request.method,
      path: url.pathname,
      unscoped: !url.search,
      receivedAt: new Date().toISOString(),
    }
    const source = url.searchParams.get('source_device_id')
    if (source) {
      entry.sourceDeviceFingerprint = createHash('sha256').update(source).digest('hex')
    }
    const requestId = request.headers['x-request-id']
    if (typeof requestId === 'string') {
      entry.requestIdFingerprint = createHash('sha256').update(requestId).digest('hex')
    }
    this.requests.push(entry)
    response.once('finish', () => {
      entry.responseCompleted = true
      entry.completedAt = new Date().toISOString()
    })
    response.once('close', () => {
      entry.closedAt = new Date().toISOString()
      if (!entry.responseCompleted) entry.cancelled = true
    })
    const jsonRule = this.jsonRule
    if (jsonRule?.matches(entry)) {
      this.forwardJson(request, response, entry, jsonRule).catch(() => response.destroy())
      return
    }
    this.applyFault(request, response, entry, this.rule(entry, request))
  }

  async forwardJson(request, response, entry, rule) {
    const chunks = []
    let length = 0
    for await (const chunk of request) {
      length += chunk.length
      assert.ok(length <= 1024 * 1024, 'JSON fault gate request exceeds its bounded buffer')
      chunks.push(chunk)
    }
    if (response.destroyed) return
    const body = Buffer.concat(chunks, length)
    // The rule receives only the live request. Never retain JSON in diagnostics.
    const gate = this.jsonRule === rule ? rule.select(JSON.parse(body)) : null
    this.applyFault(
      request,
      response,
      entry,
      gate?.fault ?? this.rule(entry, request),
      body,
      gate?.ready
    )
  }

  applyFault(request, response, entry, fault, body, ready) {
    entry.fault = fault
    if (fault === 'disconnect') {
      request.resume()
      response.destroy()
      return
    }
    if (fault === 'hold-request') {
      request.resume()
      // A canceled destructive request must never be replayed when the fault is lifted.
      return
    }
    if (fault === 'pause-request') {
      // Hold the untouched request stream, then forward it exactly once on release.
      // Unlike hold-request, a paused request is resumable because the real client
      // is still waiting for a real reply.
      let forwarded = false
      this.pausedRequests.add(entry)
      response.once('close', () => {
        body = undefined
        this.pausedRequests.delete(entry)
      })
      entry.release = () => {
        if (forwarded || entry.cancelled || response.destroyed || response.writableEnded)
          return false
        forwarded = true
        entry.released = true
        this.pausedRequests.delete(entry)
        this.forwardUpstream(request, response, entry, null, body)
        body = undefined
        return true
      }
      entry.cancel = () => {
        if (entry.cancelled || response.destroyed || response.writableEnded) return false
        entry.cancelled = true
        body = undefined
        this.pausedRequests.delete(entry)
        request.resume()
        response.destroy()
        return true
      }
      ready?.(entry)
      return
    }
    this.forwardUpstream(request, response, entry, fault, body, ready)
  }

  forwardUpstream(request, response, entry, fault, body, ready) {
    entry.forwarded = true
    const upstream = httpRequest(this.options(request), incoming => {
      entry.status = incoming.statusCode
      if (fault === 'drop-before-headers') {
        // Native send() completes when headers arrive. Lose the acknowledgement
        // itself after the real Backend commits, not merely its response body.
        incoming.resume()
        incoming.once('end', () => {
          entry.committedResponseDropped = true
          entry.dropped = true
          response.destroy()
        })
        return
      }
      if (fault === 'hold-response') {
        const chunks = []
        incoming.on('data', chunk => chunks.push(chunk))
        incoming.once('end', () => {
          if (response.destroyed) return
          let held = {
            status: incoming.statusCode,
            headers: incoming.headers,
            body: Buffer.concat(chunks),
          }
          // Functions keep the real reply inspectable without serializing its bytes or headers.
          entry.readHeldResponse = () => held
          response.once('close', () => {
            held = null
          })
          entry.cancel = () => response.destroy()
          entry.release = () =>
            new Promise(resolve => {
              const reply = held
              held = null
              if (!reply || response.destroyed || response.writableEnded) {
                resolve(false)
                return
              }
              response.once('finish', () => resolve(true))
              response.once('close', () => resolve(entry.responseCompleted === true))
              response.writeHead(reply.status, withResponseTiming(reply.headers, request, entry))
              response.end(reply.body)
              entry.released = true
            })
          entry.committedResponseHeld = true
          ready?.(entry)
        })
        return
      }
      if (fault === 'drop-response') {
        // Commit the real headers so Chromium cannot replay a pre-response disconnect.
        response.writeHead(incoming.statusCode, incoming.headers)
        response.flushHeaders()
        incoming.resume()
        incoming.once('end', () => {
          entry.committedResponseDropped = true
          entry.dropped = true
          response.destroy()
        })
        return
      }
      response.writeHead(incoming.statusCode, withResponseTiming(incoming.headers, request, entry))
      incoming.pipe(response)
      response.once('finish', () => {
        entry.delivered = true
      })
    })
    this.upstreams.add(upstream)
    upstream.once('close', () => this.upstreams.delete(upstream))
    upstream.on('error', () => response.destroy())
    response.once('close', () => upstream.destroy())
    if (body) upstream.end(body)
    else request.pipe(upstream)
  }

  upgrade(request, downstream, head) {
    if (this.webSocketsDisconnected) {
      downstream.destroy()
      return
    }
    const options = this.options(request)
    if (this.capabilitySyncGate || this.registrationFault) {
      // The frame gate must see original JSON messages. Negotiate a real
      // uncompressed connection instead of interpreting compressed payloads.
      delete options.headers['sec-websocket-extensions']
    }
    const upstream = httpRequest(options)
    this.upstreams.add(upstream)
    upstream.once('close', () => this.upstreams.delete(upstream))
    upstream.on('error', () => downstream.destroy())
    downstream.once('close', () => upstream.destroy())
    upstream.once('response', response => {
      response.resume()
      downstream.destroy()
    })
    upstream.once('upgrade', (response, socket, upstreamHead) => {
      if (this.webSocketsDisconnected) {
        socket.destroy()
        downstream.destroy()
        return
      }
      this.track(socket)
      this.websockets.add(socket)
      this.deviceSockets.add(downstream)
      socket.once('close', () => {
        this.websockets.delete(socket)
        downstream.destroy()
      })
      downstream.once('close', () => {
        this.deviceSockets.delete(downstream)
        socket.destroy()
      })
      const headers = response.rawHeaders.reduce((lines, value, index, all) => {
        if (index % 2 === 0) lines.push(`${value}: ${all[index + 1]}`)
        return lines
      }, [])
      downstream.write(
        `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n${headers.join('\r\n')}\r\n\r\n`
      )
      if (head.length) socket.write(head)
      if (upstreamHead.length) socket.unshift(upstreamHead)
      if (this.capabilitySyncGate || this.registrationFault) {
        const gate = this.capabilitySyncGate
        const fault = this.registrationFault
        const delivery = new WebSocketMessageFilter((text, frames, output) => {
          fault?.observe(text)
          return gate?.receive(text, frames, output) ?? false
        })
        const acknowledgements = new WebSocketMessageFilter((text, frames, output) => {
          if (fault?.rewrite(text, output)) return true
          return gate?.observeAcknowledgement(text, frames, output) ?? false
        })
        delivery.on('error', error => {
          if (gate) gate.error = error
          if (fault) fault.error = error
          downstream.destroy()
        })
        acknowledgements.on('error', error => {
          if (gate) gate.error = error
          if (fault) fault.error = error
          socket.destroy()
        })
        downstream.pipe(acknowledgements).pipe(socket)
        socket.pipe(delivery).pipe(downstream)
      } else {
        downstream.pipe(socket)
        socket.pipe(downstream)
      }
      if (this.paused) socket.pause()
      if (this.acknowledgementsPaused) downstream.pause()
    })
    upstream.end()
  }

  pauseDeviceDelivery(paused) {
    this.paused = paused
    for (const socket of this.websockets) {
      if (paused) socket.pause()
      else socket.resume()
    }
  }

  pauseDeviceAcknowledgements(paused) {
    this.acknowledgementsPaused = paused
    for (const socket of this.deviceSockets) {
      if (paused) socket.pause()
      else socket.resume()
    }
  }

  disconnectWebSockets(disconnected) {
    this.webSocketsDisconnected = disconnected
    if (disconnected) {
      // Leave ordinary HTTP (including the pending sync POST) intact. New
      // upgrades stay blocked until the real reconnect path is released.
      for (const socket of this.websockets) socket.destroy()
      for (const socket of this.deviceSockets) socket.destroy()
    }
  }

  rejectDeviceRegistration() {
    assert.equal(this.registrationFault, null)
    const requests = new Set()
    const fault = {
      submitted: 0,
      rejected: 0,
      error: null,
      rewrite(text, output) {
        const packet = text.match(/^42(\/[^,]+,)?(\d+)(\[.*)$/s)
        if (!packet) return false
        const data = JSON.parse(packet[3])
        if (data[0] !== 'device:register') return false
        // Send a schema-invalid ID to the real Backend. Its actual validator
        // produces the rejection; Socket auth and unrelated packets stay real.
        data[1].device_id = ''
        const prefix = `${packet[1] ?? ''}${packet[2]}`
        requests.add(prefix)
        fault.submitted += 1
        const payload = Buffer.from(`42${prefix}${JSON.stringify(data)}`)
        assert.ok(payload.length <= 65535)
        const wide = payload.length >= 126
        const header = Buffer.alloc(wide ? 8 : 6)
        header[0] = 129
        header[1] = 128 | (wide ? 126 : payload.length)
        if (wide) header.writeUInt16BE(payload.length, 2)
        const mask = randomBytes(4)
        mask.copy(header, wide ? 4 : 2)
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
        output.push(Buffer.concat([header, payload]))
        return true
      },
      observe(text) {
        for (const prefix of requests) {
          if (!text.startsWith(`43${prefix}[`)) continue
          const [ack] = JSON.parse(text.slice(2 + prefix.length))
          if (
            ack?.success === false ||
            (typeof ack?.error === 'string' && ack.error.startsWith('Invalid payload:'))
          )
            fault.rejected += 1
          requests.delete(prefix)
        }
      },
    }
    this.registrationFault = fault
    return fault
  }

  holdNextCapabilitySync(matches) {
    assert.equal(this.capabilitySyncGate, null, 'Only one capability delivery gate is allowed')
    let request
    let pending
    const gate = {
      held: null,
      acknowledgement: null,
      receive(text, frames, output) {
        if (gate.held) return false
        const candidate = capabilitySyncRequest(text)
        if (!candidate || !matches(candidate.payload)) return false
        request = candidate
        gate.held = {
          scope: candidate.payload.scope ?? 'all',
          pluginSync: candidate.payload.plugin_sync,
        }
        pending = { frames, output }
        return true
      },
      observeAcknowledgement(text) {
        if (request) gate.acknowledgement ??= capabilityAcknowledgement(text, request)
        return false
      },
      release() {
        if (pending && !pending.output.destroyed)
          for (const frame of pending.frames) pending.output.push(frame)
        pending = null
      },
      discard() {
        pending = null
      },
    }
    this.capabilitySyncGate = gate
    return gate
  }

  async start() {
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', resolve)
    })
    this.url = `http://127.0.0.1:${this.server.address().port}`
    return this
  }

  async stop() {
    this.stopPromise ??= (async () => {
      this.capabilitySyncGate?.release()
      // Paused requests have no upstream yet; cancel them so clients settle.
      for (const entry of [...this.pausedRequests]) entry.cancel?.()
      for (const request of this.upstreams) request.destroy()
      for (const socket of this.sockets) socket.destroy()
      await new Promise((resolve, reject) =>
        this.server.close(error => (error ? reject(error) : resolve()))
      )
    })()
    return this.stopPromise
  }
}
