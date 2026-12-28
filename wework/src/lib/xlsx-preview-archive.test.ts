import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { readPartText } from './xlsx-preview-archive'

async function part(text: string) {
  const archive = new JSZip()
  archive.file('part.xml', new Blob([text]))
  const bytes = await archive.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' })
  return (await JSZip.loadAsync(bytes)).file('part.xml')!
}

describe('readPartText', () => {
  it('returns the whole part, including split multi-byte characters', async () => {
    const text = '表😀'.repeat(50_000)
    const budget = { remaining: 1_000_000 }

    await expect(readPartText(await part(text), budget)).resolves.toBe(text)
    expect(budget.remaining).toBe(1_000_000 - text.length)
  })

  it('stops decompressing once the budget is spent', async () => {
    // Incompressible enough to span many compressed chunks.
    const text = Array.from({ length: 400_000 }, (_, index) => (index * 7919) % 100_003).join(',')
    const budget = { remaining: 10_000 }

    await expect(readPartText(await part(text), budget)).rejects.toThrow('preview limit')
    // Let any decompression that was not stopped run on.
    await new Promise(resolve => setTimeout(resolve, 200))

    expect(-budget.remaining).toBeLessThan(text.length / 4)
  })
})
