import { unzipSync } from 'fflate'
import { SaxesParser } from 'saxes'
import { BufferAttribute, BufferGeometry, Matrix4, Mesh, Vector3 } from 'three'
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'
import { STLExporter } from 'three/addons/exporters/STLExporter.js'
import { geometryFor } from './geometry'
import type { ModelMesh } from './model'

const limit = 1500000
interface Item {
  id: string
  transform: Matrix4
}
interface Part {
  vertices: Vector3[]
  indices: number[]
  children: Item[]
}
const units = new Map<string, number>([
  ['micron', 0.001],
  ['millimeter', 1],
  ['centimeter', 10],
  ['meter', 1000],
  ['inch', 25.4],
  ['foot', 304.8],
] as const)

// Parse geometry only, without loading external resources, scripts or textures.
function read3mf(data: Uint8Array) {
  let accepted = false
  const archive = unzipSync(data, {
    filter: entry => {
      if (!/^3D\/[^/]+\.model$/i.test(entry.name)) return false
      if (accepted || entry.originalSize > 128 * 1024 * 1024) throw Error('Unsupported 3MF package')
      accepted = true
      return true
    },
  })
  const files = Object.values(archive)
  if (files.length !== 1) throw Error('Unsupported 3MF package')
  const parts = new Map<string, Part>()
  const items: Item[] = []
  let current: Part | undefined
  let scale = 1
  let vertices = 0,
    triangles = 0,
    references = 0
  const parser = new SaxesParser({ xmlns: false })
  parser.on('doctype', () => {
    throw Error('Doctype')
  })
  parser.on('opentag', ({ name, attributes: a }) => {
    if (name === 'model') {
      scale = units.get(a.unit ?? 'millimeter') ?? NaN
    } else if (name === 'object') {
      if (parts.size >= 100000) throw Error('Object limit')
      if (parts.has(a.id)) throw Error('Duplicate part')
      current = { vertices: [], indices: [], children: [] }
      parts.set(a.id, current)
    } else if (name === 'vertex' && current) {
      if (++vertices > 3 * limit) throw Error('Vertex limit')
      current.vertices.push(new Vector3(Number(a.x), Number(a.y), Number(a.z)))
    } else if (name === 'triangle' && current) {
      if (++triangles > limit) throw Error('Triangle limit')
      current.indices.push(Number(a.v1), Number(a.v2), Number(a.v3))
    } else if (name === 'item' || name === 'component') {
      if (++references > 100000) throw Error('Component limit')
      const transform = new Matrix4()
      if (a.transform) {
        const m = a.transform.trim().split(/\s+/).map(Number)
        if (m.length !== 12 || !m.every(Number.isFinite)) throw Error('Transform')
        transform.set(
          m[0],
          m[3],
          m[6],
          m[9],
          m[1],
          m[4],
          m[7],
          m[10],
          m[2],
          m[5],
          m[8],
          m[11],
          0,
          0,
          0,
          1
        )
      }
      const target = name === 'item' ? items : current?.children
      if (!target || a['p:path']) throw Error('External component')
      target.push({ id: a.objectid, transform })
    }
  })
  parser.on('closetag', tag => {
    if (tag.name === 'object') current = undefined
  })
  parser.write(new TextDecoder().decode(files[0])).close()
  const positions: number[] = []
  let count = 0
  const visit = (item: Item, parent: Matrix4, depth: number) => {
    const part = parts.get(item.id)
    if (
      !part ||
      depth > 64 ||
      ++count > 100000 ||
      positions.length + part.indices.length * 3 > 9 * limit
    )
      throw Error('Component')
    const matrix = parent.clone().multiply(item.transform)
    const reversed = matrix.determinant() < 0
    const p = new Vector3()
    for (let i = 0; i < part.indices.length; i++) {
      const index = reversed ? Math.floor(i / 3) * 3 + 2 - (i % 3) : i
      p.copy(part.vertices[part.indices[index]]).applyMatrix4(matrix).multiplyScalar(scale)
      positions.push(p.x, p.y, p.z)
    }
    for (const child of part.children) visit(child, matrix, depth + 1)
  }
  for (const item of items) visit(item, new Matrix4(), 0)
  return new Float32Array(positions)
}

export async function importMesh(file: File): Promise<ModelMesh> {
  // Account for decoded text, expanded triangles and BVH storage before loading input.
  if (file.size > 128 * 1024 * 1024) throw Error('File size')
  const bytes = await file.arrayBuffer()
  let positions: Float32Array<ArrayBuffer>
  if (/\.stl$/i.test(file.name)) {
    if (bytes.byteLength < 84) throw Error('Truncated STL')
    const count = new DataView(bytes).getUint32(80, true)
    if (count * 50 + 84 === bytes.byteLength) {
      if (count > limit) throw Error('Triangle limit')
    } else {
      const prefix = String.fromCharCode(...new Uint8Array(bytes, 0, 9))
      if (!prefix.includes('solid')) throw Error('Truncated STL')
      let facets = 0
      const ascii = new TextDecoder().decode(bytes)
      const facet = /\bfacet\s/g
      while (facet.test(ascii)) {
        if (++facets > limit) throw Error('Triangle limit')
      }
    }
    positions = new Float32Array(new STLLoader().parse(bytes).getAttribute('position').array)
  } else if (/\.3mf$/i.test(file.name)) {
    positions = read3mf(new Uint8Array(bytes))
  } else if (/\.obj$/i.test(file.name)) {
    const text = new TextDecoder().decode(bytes).replace(/\\\r?\n/g, '')
    let geometryText = ''
    let triangles = 0,
      vertices = 0
    for (const [line] of text.matchAll(/[^\r\n]+/g)) {
      const comment = line.indexOf('#')
      const row = (comment < 0 ? line : line.slice(0, comment)).trim()
      if (/^v(?:t|n)?\s/.test(row)) {
        if (++vertices > limit * 9) throw Error('Vertex limit')
      } else if (/^f\s/.test(row)) {
        let corners = 0
        const token = /\S+/g
        token.lastIndex = 1
        while (token.test(row)) {
          if (++corners > 2 && ++triangles > limit) throw Error('Triangle limit')
        }
        if (corners < 3) throw Error('Invalid face')
      } else continue
      // Feed only budgeted records to the loader, excluding line and point primitives.
      geometryText += row + '\n'
    }
    if (!triangles) throw Error('No faces')
    const model = new OBJLoader().parse(geometryText)
    const arrays = model.children
      .filter((child): child is Mesh => child instanceof Mesh)
      .map(m => m.geometry.getAttribute('position').array)
    positions = new Float32Array(arrays.reduce((n, a) => n + a.length, 0))
    let offset = 0
    for (const a of arrays) {
      positions.set(a, offset)
      offset += a.length
    }
  } else throw Error('Format')
  if (
    !positions.length ||
    positions.length % 9 ||
    positions.length > limit * 9 ||
    !positions.every(Number.isFinite)
  )
    throw Error('Invalid mesh')
  const geometry = new BufferGeometry().setAttribute('position', new BufferAttribute(positions, 3))
  geometry.computeVertexNormals()
  geometry.computeBoundingBox()
  const size = geometry.boundingBox!.getSize(new Vector3()).toArray()
  if (!Math.hypot(...size)) throw Error('Empty')
  return {
    positions,
    normals: new Float32Array(geometry.getAttribute('normal').array),
    indices: Uint32Array.from({ length: positions.length / 3 }, (_, i) => i),
    size,
    centers: [],
    faces: [],
    parts: [],
  }
}

export function exportMesh(mesh: ModelMesh) {
  const geometry = geometryFor(mesh)
  const buffer = new STLExporter().parse(new Mesh(geometry), { binary: true })
  return new Blob([buffer], { type: 'model/stl' })
}
