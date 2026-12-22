import { BufferGeometry, BufferAttribute } from 'three'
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
  const bvh = MeshBVH.serialize(new MeshBVH(geometry), { cloneBuffers: false })
  return { ...mesh, bvh }
}
export type ViewMesh = ReturnType<typeof prepareView>
