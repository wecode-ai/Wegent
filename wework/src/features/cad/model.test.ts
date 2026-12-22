// @vitest-environment node
import { readFile } from 'node:fs/promises'
import JSZip from 'jszip'
import { importSTEP, measureVolume, setOC, type Shape3D } from 'replicad'
import init from 'replicad-opencascadejs'
import { Ray, Vector3 } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { beforeAll, expect, it } from 'vitest'
import { prepareView, geometryFor } from './geometry'
import { buildModel, parseDesign, serializeDesign, tessellation } from './model'
import { threeMf } from './threeMf'

const plate = await readFile(
  new URL(
    '../../../resources/bundled-plugins/wework-personal/plugins/wework-runtime/skills/3d-modeling/plate.cad.json',
    import.meta.url
  ),
  'utf8'
)
beforeAll(async () => {
  setOC(await init({ print: () => {} }))
})

it('preserves the edited two-hole plate in picking, binary STL, welded 3MF and CAD solids', async () => {
  const design = parseDesign(plate)
  design.parameters.Width = 72
  design.parameters.Pitch = 46
  const { solid, mesh } = buildModel(design)
  expect(mesh.size).toEqual([72, 24, 4])
  expect(new Vector3(...mesh.centers[0]).distanceTo(new Vector3(...mesh.centers[1]))).toBe(46)
  const view = structuredClone(prepareView(mesh))
  const tree = MeshBVH.deserialize(view.bvh, geometryFor(view), { setIndex: false })
  const pick = (x: number) =>
    tree.raycastFirst(new Ray(new Vector3(x, 0, 10), new Vector3(0, 0, -1)))
  expect(pick(23)).toBeNull()
  expect(pick(26)?.point.z).toBeCloseTo(2)
  const step = await importSTEP(solid.blobSTEP())
  expect(measureVolume(step as Shape3D)).toBeCloseTo(72 * 24 * 4 - 2 * Math.PI * 2.5 ** 2 * 4, 4)
  const stl = new DataView(await solid.blobSTL({ ...tessellation, binary: true }).arrayBuffer())
  expect(stl.byteLength).toBe(84 + 50 * stl.getUint32(80, true))
  const xs: number[] = []
  for (let offset = 84; offset < stl.byteLength; offset += 50) {
    for (const i of [12, 24, 36]) xs.push(stl.getFloat32(offset + i, true))
  }
  expect(Math.max(...xs) - Math.min(...xs)).toBe(72)
  const zip = await JSZip.loadAsync(await threeMf(mesh).arrayBuffer())
  const xml = await zip.file('3D/3dmodel.model')!.async('string')
  expect(xml).toContain('unit="millimeter"')
  const coordinates = Array.from(xml.matchAll(/<vertex x="([^"]+)"/g), m => Number(m[1]))
  expect(Math.max(...coordinates) - Math.min(...coordinates)).toBe(72)
  const edges = new Set<string>()
  for (const [, a, b, c] of xml.matchAll(/<triangle v1="(\d+)" v2="(\d+)" v3="(\d+)"/g)) {
    for (const [i, j] of [
      [a, b],
      [b, c],
      [c, a],
    ]) {
      const edge = i + ',' + j
      expect(edges.has(edge)).toBe(false)
      edges.add(edge)
    }
  }
  expect(edges.size).toBe(mesh.indices.length)
  for (const edge of edges) expect(edges.has(edge.split(',').reverse().join(','))).toBe(true)
})

it('keeps edits to compact models readable and refuses oversized writes', () => {
  const points = Array.from({ length: 128 }, (_, i) => [i, i * i])
  const prism = { op: 'add', shape: 'prism', points, height: 'height' }
  const design = parseDesign(
    JSON.stringify({
      version: 1,
      parameters: { height: 4 },
      features: Array(50).fill(prism),
    })
  )
  design.parameters.height = 6
  expect(parseDesign(serializeDesign(design)).parameters.height).toBe(6)
  design.features = Array(129).fill({ op: 'add', shape: 'sphere', diameter: 'height' })
  expect(() => serializeDesign(design)).toThrow('schema')
  design.features = Array(128).fill({ ...prism, points: points.map(([x, y]) => [x / 7, y / 7]) })
  expect(() => serializeDesign(design)).toThrow('size')
})

it('rejects invalid dimensions, unknown references, executable fields and empty results', () => {
  const design = parseDesign(plate)
  expect(() => parseDesign(JSON.stringify({ ...design, script: 'invalid' }))).toThrow()
  expect(() => buildModel({ ...design, parameters: { ...design.parameters, Bore: -1 } })).toThrow()
  expect(() => buildModel({ ...design, parameters: {} })).toThrow()
  expect(() => buildModel({ ...design, parameters: { ...design.parameters, Bore: 200 } })).toThrow()
})

it('separates construction features without altering the original body and retains mesh units on import', async () => {
  const design = parseDesign(plate)
  const exploded = buildModel(design, true)
  expect(exploded.mesh.size[2]).toBeGreaterThan(12)
  const { mesh } = buildModel(design)
  expect(mesh.size).toEqual([60, 24, 4])
  expect(mesh.parts[1].parameters).toContain('Pitch')
  const { importMesh, exportMesh } = await import('./cadImport')
  for (const [name, data] of [
    ['plate.3mf', threeMf(mesh)],
    ['plate.stl', exportMesh(mesh)],
  ] as const) {
    const imported = await importMesh(new File([data], name))
    expect(imported.size).toEqual(mesh.size)
    expect(imported.indices.length).toEqual(mesh.indices.length)
  }
  const triangle = await importMesh(
    new File(['v 0 0 0\nv 10 0 0\nv 0 5 0\nf 1 2 3 # one face\nl 1 2\np 3\n'], 'triangle.obj')
  )
  expect(triangle.size).toEqual([10, 5, 0])
  expect(triangle.indices).toHaveLength(3)
})

it('rejects an inconsistent STL facet count before allocating the declared mesh', async () => {
  const { importMesh } = await import('./cadImport')
  const bytes = new ArrayBuffer(84)
  new DataView(bytes).setUint32(80, 0xffffffff, true)
  await expect(importMesh(new File([bytes], 'broken.stl'))).rejects.toThrow('Truncated STL')
})
