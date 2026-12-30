const MAX_FRAME_BYTES = 16 * 1024 * 1024
const PAGE_BYTES = 4096
const LF = 0x0a

// Only scan new bytes. Hold complete socket buffers by reference and pack
// tiny fragments so even one-byte reads use bounded space per frame.
export class ExecutorFrames {
  constructor(label, limit = MAX_FRAME_BYTES) {
    this.label = label
    this.limit = limit
    this.parts = []
    this.size = 0
    this.free = 0
  }

  append(bytes) {
    if (!bytes.length) return
    this.size += bytes.length
    if (this.free) {
      const page = this.parts.at(-1)
      const copied = bytes.copy(page, page.length - this.free)
      this.free -= copied
      if (copied === bytes.length) return
      bytes = bytes.subarray(copied)
    }
    if (!this.parts.length || bytes.length >= PAGE_BYTES) {
      this.parts.push(bytes)
    } else {
      const page = Buffer.allocUnsafe(PAGE_BYTES)
      this.free = page.length - bytes.copy(page)
      this.parts.push(page)
    }
  }

  finish(last) {
    if (!this.size) return last
    if (this.free) {
      const page = this.parts.pop()
      this.parts.push(page.subarray(0, page.length - this.free))
    }
    if (last?.length) this.parts.push(last)
    const frame = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts)
    this.parts = []
    this.size = 0
    this.free = 0
    return frame
  }

  // JSON consumers decode a complete group once. Byte consumers need
  // individual frames for SSE batching. No group crosses the frame limit.
  read(chunk, consume, groupLines = false) {
    let start = 0
    while (start < chunk.length) {
      const end = groupLines
        ? chunk.lastIndexOf(LF, start + this.limit - this.size)
        : chunk.indexOf(LF, start)
      if (this.size + (end < start ? chunk.length : end) - start > this.limit) {
        throw new Error(`${this.label} exceeds size limit`)
      }
      if (end < start) return this.append(chunk.subarray(start))
      const frame = this.finish(chunk.subarray(start, end))
      if (consume(frame, end + 1) === false) return
      start = end + 1
    }
  }
}

export function readExecutorMessages(socket, label, invalidMessage, onMessage) {
  const frames = new ExecutorFrames(label)
  const parse = bytes => {
    for (const line of bytes.toString('utf8').split('\n')) {
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        throw new Error(invalidMessage)
      }
      if (onMessage(message) === false) return false
    }
  }
  socket.on('data', chunk => {
    try {
      frames.read(chunk, parse, true)
    } catch (error) {
      socket.destroy(error)
    }
  })
}
