import { Zip, ZipDeflate, strToU8 } from 'fflate'
import type { ModelMesh } from './model'

function writeMesh({ positions, indices }: ModelMesh, write: (text: string) => void) {
  const ids = new Map<string, number>()
  const remap = new Uint32Array(positions.length / 3)
  write(
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices>'
  )
  // OCCT triangulates each face separately. Weld shared edges before writing 3MF.
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i].toFixed(6),
      y = positions[i + 1].toFixed(6),
      z = positions[i + 2].toFixed(6)
    const key = x + ',' + y + ',' + z
    let id = ids.get(key)
    if (id === undefined) {
      id = ids.size
      ids.set(key, id)
      write(`<vertex x="${x}" y="${y}" z="${z}"/>`)
    }
    remap[i / 3] = id
  }
  ids.clear()
  write('</vertices><triangles>')
  for (let i = 0; i < indices.length; i += 3) {
    const a = remap[indices[i]],
      b = remap[indices[i + 1]],
      c = remap[indices[i + 2]]
    if (a !== b && a !== c && b !== c) write(`<triangle v1="${a}" v2="${b}" v3="${c}"/>`)
  }
  write('</triangles></mesh></object></resources><build><item objectid="1"/></build></model>')
}

export function threeMf(mesh: ModelMesh) {
  const chunks: BlobPart[] = []
  const zip = new Zip((error, data) => {
    if (error) throw error
    chunks.push(new Uint8Array(data))
  })
  function file(name: string, text: string) {
    const entry = new ZipDeflate(name)
    zip.add(entry)
    entry.push(strToU8(text), true)
  }
  file(
    '[Content_Types].xml',
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`
  )
  file(
    '_rels/.rels',
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
    <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`
  )

  const entry = new ZipDeflate('3D/3dmodel.model', { level: 4 })
  zip.add(entry)
  let chunk = ''
  writeMesh(mesh, text => {
    chunk += text
    if (chunk.length >= 65536) {
      entry.push(strToU8(chunk))
      chunk = ''
    }
  })
  entry.push(strToU8(chunk), true)
  zip.end()
  return new Blob(chunks, { type: 'model/3mf' })
}
