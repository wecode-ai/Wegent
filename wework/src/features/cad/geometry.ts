import { BufferGeometry, BufferAttribute, type Ray } from 'three'
import type { FaceRange } from './cadFaces'
import { MeshBVH } from 'three-mesh-bvh'
import type { ModelMesh } from './model'

export function geometryFor(mesh: ModelMesh) {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3))
  geometry.setIndex(new BufferAttribute(mesh.indices, 1))
  return geometry
}

export function prepareView(mesh: ModelMesh) {
  const geometry = geometryFor(mesh)
  // Keep the CAD face ranges in their original tessellation order.
  const bvh = MeshBVH.serialize(new MeshBVH(geometry, { indirect: mesh.faces.length > 0 }), {
    cloneBuffers: false,
  })
  return { ...mesh, bvh }
}
export type ViewMesh = ReturnType<typeof prepareView>

// Editing targets the frontmost visible surface. Measurement guides can be
// behind that surface or in empty space and must never affect this hit.
export function pickSurface(tree: MeshBVH, faces: FaceRange[], ray: Ray) {
  const hit = tree.raycastFirst(ray)
  if (!hit?.face || hit.faceIndex == null) return
  const offset = hit.faceIndex * 3
  let low = 0
  let high = faces.length
  while (low < high) {
    const mid = (low + high) >>> 1
    const face = faces[mid]
    if (offset < face.start) high = mid
    else if (offset >= face.start + face.count) low = mid + 1
    else return { face, point: hit.point, normal: hit.face.normal }
  }
}
