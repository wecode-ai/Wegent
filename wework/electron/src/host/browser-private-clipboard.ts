interface Payload {
  text?: string
  html?: string
  pngBase64?: string
}
const TTL = 10 * 60_000
const MAX_ENTRIES = 16

/** Stored in memory only, keyed by both conversation and browser client. */
export class BrowserPrivateClipboard {
  private readonly values = new Map<
    string,
    { data: Payload; expiry: ReturnType<typeof setTimeout> }
  >()

  get(key: string) {
    return this.values.get(key)?.data
  }
  put(key: string, input: Payload) {
    const data: Payload = {}
    for (const name of ['text', 'html', 'pngBase64'] as const) {
      const value = input[name]
      if (value == null) continue
      if (typeof value !== 'string') throw new Error('Invalid clipboard content')
      if (name === 'pngBase64') {
        if (value.length > 700000 || !/^iVBORw0KGgo[A-Za-z0-9+/]+=*$/.test(value))
          throw new Error('Expected a small base64-encoded PNG')
        const bytes = Buffer.from(value, 'base64')
        if (
          bytes.length < 33 ||
          bytes.length > 524288 ||
          bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 16_777_216
        )
          throw new Error('Invalid PNG clipboard dimensions')
      } else if (value.length > 131072) throw new Error('Clipboard content is too long')
      data[name] = value
    }
    const formats = Object.keys(data)
    if (!formats.length) throw new Error('Supply text, HTML, or a PNG')
    this.clear(key)
    if (this.values.size >= MAX_ENTRIES) this.clear(this.values.keys().next().value!)
    const expiry = setTimeout(() => this.clear(key), TTL)
    expiry.unref()
    this.values.set(key, { data, expiry })
    return formats
  }
  clear(key: string) {
    clearTimeout(this.values.get(key)?.expiry)
    this.values.delete(key)
  }
  dispose() {
    for (const key of this.values.keys()) this.clear(key)
  }
}
