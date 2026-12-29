// Keep damaged UTF-8 readable using the executor's multibyte majority rule.
// Two-byte UTF-8 sequences also occur frequently in GB18030.
export function previewEncoding(bytes: Uint8Array, partial: boolean) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: partial })
    return 'utf-8'
  } catch {
    if (bytes.includes(0)) return 'utf-8'
    let nonAscii = 0
    for (const byte of bytes) if (byte >= 128) nonAscii++
    let valid = 0
    for (const char of new TextDecoder().decode(bytes, { stream: partial })) {
      if (char !== '\ufffd' && char.charCodeAt(0) >= 0x800) valid += char.length === 2 ? 4 : 3
    }
    return valid * 2 > nonAscii ? 'utf-8' : 'gb18030'
  }
}

// ASCII is identical in both encodings. Stream it immediately, then normalize
// only legacy content to UTF-8 once the first distinguishing bytes arrive.
export function htmlUtf8Stream() {
  let encoding: string | undefined
  let decoder: TextDecoder | undefined
  const encoder = new TextEncoder()
  let pending: Uint8Array | undefined
  return new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      let bytes = chunk
      if (pending) {
        bytes = new Uint8Array(pending.length + chunk.length)
        bytes.set(pending)
        bytes.set(chunk, pending.length)
        pending = undefined
      }
      if (!encoding) {
        let first = 0
        while (first < bytes.length && bytes[first] < 128) first++
        if (first < bytes.length && bytes.length - first < 4) {
          pending = bytes.slice(first)
          bytes = bytes.subarray(0, first)
        } else if (first < bytes.length) {
          encoding = previewEncoding(bytes, true)
          if (encoding === 'gb18030') decoder = new TextDecoder(encoding)
        }
      }
      if (decoder) controller.enqueue(encoder.encode(decoder.decode(bytes, { stream: true })))
      else if (bytes.length) controller.enqueue(bytes as Uint8Array<ArrayBuffer>)
    },
    flush(controller) {
      if (pending) decoder = new TextDecoder(previewEncoding(pending, false))
      if (decoder) controller.enqueue(encoder.encode(decoder.decode(pending)))
    },
  })
}
