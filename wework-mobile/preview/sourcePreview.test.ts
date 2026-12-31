import { describe, expect, it } from 'vitest'
import { readSourcePreview } from './sourcePreview'

describe('text source for binary-rendered diagrams and tables', () => {
  it('returns the original diagram source for the shared code renderer', async () => {
    const source = '@startuml\nAlice -> Bob: 你好\n@enduml'
    expect(await readSourcePreview(new Blob([source]))).toEqual({ text: source })
  })
  it('decodes GBK and four-byte GB18030 characters beyond the former limit', async () => {
    const prefix = 'x'.repeat(256 * 1024 - 1)
    const bytes = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x90, 0x30, 0x81, 0x30])
    const response = new Response(new Blob([prefix, bytes]))
    expect(await readSourcePreview(response)).toEqual({ text: prefix + '中文𐀀' })
  })
  it('reads through a multibyte character across the former preview limit', async () => {
    const prefix = 'x'.repeat(256 * 1024 - 1)
    expect(await readSourcePreview(new Blob([`${prefix}中文`]))).toEqual({
      text: prefix + '中文',
    })
  })
})
