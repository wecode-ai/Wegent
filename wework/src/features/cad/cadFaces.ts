import { castAndDelete, getOC, HASH_CODE_MAX, isShape3D, type Shape3D } from 'replicad'
import type { BRepAlgoAPI_BuilderAlgo } from 'replicad-opencascadejs'
import type { Design } from './model'

export interface FaceRange {
  start: number
  count: number
  feature: number
}

type Owners = Map<number, number>

// A Boolean can trim or split a face, or merge coplanar faces from multiple features.
// Preserve the original feature only when the result has a unique owner.
function record(owners: Owners, id: number, feature: number) {
  const previous = owners.get(id)
  owners.set(id, previous === undefined || previous === feature ? feature : -1)
}

function trace(
  builder: BRepAlgoAPI_BuilderAlgo,
  source: Shape3D,
  owners: Owners | number,
  result: Owners
) {
  const oc = getOC()
  // Repeated visits are idempotent. Avoid Shape.faces' pairwise IsSame calls.
  const explorer = new oc.TopExp_Explorer(source.wrapped, oc.TopAbs_ShapeEnum.TopAbs_FACE)
  try {
    for (; explorer.More(); explorer.Next()) {
      const face = explorer.Current()
      try {
        const id = oc.ReplicadShapeHasher.HashCode(face, HASH_CODE_MAX)
        const feature = typeof owners === 'number' ? owners : (owners.get(id) ?? -1)
        const modified = builder.Modified(face)
        try {
          if (modified.IsEmpty() && !builder.IsDeleted(face)) record(result, id, feature)
          while (!modified.IsEmpty()) {
            const child = modified.First()
            record(result, oc.ReplicadShapeHasher.HashCode(child, HASH_CODE_MAX), feature)
            child.delete()
            modified.RemoveFirst()
          }
        } finally {
          modified.delete()
        }
      } finally {
        face.delete()
      }
    }
  } finally {
    explorer.delete()
  }
}

// Use the same Boolean and simplification settings as replicad. Its high-level
// methods release the builder (and hence its face history) before returning.
export function combineFeatures(
  body: Shape3D,
  tool: Shape3D,
  op: Design['features'][number]['op'],
  previous: Owners | undefined,
  feature: number
) {
  const oc = getOC()
  const Operation =
    op === 'cut' ? oc.BRepAlgoAPI_Cut : op === 'add' ? oc.BRepAlgoAPI_Fuse : oc.BRepAlgoAPI_Common
  const builder = new Operation(body.wrapped, tool.wrapped)
  try {
    builder.Build()
    builder.SimplifyResult(true, true, 0.001)
    const unchanged = previous && !builder.HasModified() && !builder.HasDeleted()
    const owners = unchanged ? previous : new Map<number, number>()
    if (!unchanged) trace(builder, body, previous ?? 0, owners)
    trace(builder, tool, feature, owners)
    const solid = castAndDelete(builder.Shape())
    if (!isShape3D(solid)) throw Error('Invalid Boolean result')
    return { solid, owners }
  } finally {
    builder.delete()
    body.delete()
    tool.delete()
  }
}
