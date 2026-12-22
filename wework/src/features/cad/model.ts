import Ajv from 'ajv'
import {
  basicFaceExtrusion,
  makeBox,
  makeCylinder,
  makePolygon,
  makeSphere,
  measureVolume,
  Vector,
  type Shape3D,
  type SimplePoint,
} from 'replicad'

type Dimension = number | string | Record<string, number>
type Triple = [Dimension, Dimension, Dimension]
type Feature = {
  op: 'add' | 'cut' | 'intersect'
  center?: Triple
  rotate?: SimplePoint
  fillet?: Dimension
} & (
  | { shape: 'box'; size: Triple }
  | { shape: 'cylinder'; diameter: Dimension; height: Dimension }
  | { shape: 'sphere'; diameter: Dimension }
  | { shape: 'prism'; points: [Dimension, Dimension][]; height: Dimension }
)
export type Parameters = Record<string, number>
export interface Design {
  version: 1
  parameters: Parameters
  features: Feature[]
}

const number = { type: 'number', minimum: -1e5, maximum: 1e5 }
const name = { type: 'string', minLength: 1, maxLength: 48, pattern: '^[^$\\s]+$' }
const dimension = {
  anyOf: [
    number,
    name,
    {
      type: 'object',
      minProperties: 1,
      maxProperties: 16,
      additionalProperties: number,
    },
  ],
}
const tuple = (items: object, size = 3) => ({
  type: 'array',
  items,
  minItems: size,
  maxItems: size,
})
function feature(shape: string, fields: Record<string, object>) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['op', 'shape', ...Object.keys(fields)],
    properties: {
      shape: { const: shape },
      op: { enum: ['add', 'cut', 'intersect'] },
      center: tuple(dimension),
      rotate: tuple(number),
      fillet: dimension,
      ...fields,
    },
  }
}

const valid = new Ajv({ ownProperties: true }).compile<Design>({
  type: 'object',
  required: ['version', 'parameters', 'features'],
  additionalProperties: false,
  properties: {
    version: { const: 1 },
    parameters: {
      type: 'object',
      propertyNames: name,
      maxProperties: 64,
      additionalProperties: number,
    },
    features: {
      type: 'array',
      minItems: 1,
      maxItems: 128,
      items: {
        oneOf: [
          feature('box', { size: tuple(dimension) }),
          feature('cylinder', { diameter: dimension, height: dimension }),
          feature('sphere', { diameter: dimension }),
          feature('prism', {
            points: { type: 'array', minItems: 3, maxItems: 128, items: tuple(dimension, 2) },
            height: dimension,
          }),
        ],
      },
    },
  },
})

const maxDesignLength = 256 * 1024

export function serializeDesign(design: Design): string {
  const formatted = JSON.stringify(design, null, 2) + '\n'
  if (formatted.length <= maxDesignLength) return formatted
  const compact = JSON.stringify(design)
  if (compact.length > maxDesignLength) throw Error('size')
  return compact
}

export function parseDesign(content: string): Design {
  if (content.length > maxDesignLength) throw Error('size')
  const data: unknown = JSON.parse(content)
  if (!valid(data) || data.features[0].op !== 'add') throw Error('schema')
  return data
}

function dimensions(params: Parameters) {
  const used = new Set<string>()
  const reference = (key: string) => {
    if (!Object.hasOwn(params, key)) throw Error('reference')
    used.add(key)
    return params[key]
  }
  function value(input: Dimension) {
    const result =
      typeof input === 'number'
        ? input
        : typeof input === 'string'
          ? reference(input)
          : Object.entries(input).reduce(
              (sum, [key, factor]) => sum + factor * (key === '$' ? 1 : reference(key)),
              0
            )
    if (!Number.isFinite(result) || Math.abs(result) > 1e5) throw Error('dimension')
    return result
  }
  function length(input: Dimension) {
    const n = value(input)
    if (n < 0.001) throw Error('length')
    return n
  }
  return { value, length, used }
}

function primitive(f: Feature, { value, length }: ReturnType<typeof dimensions>): Shape3D {
  switch (f.shape) {
    case 'box': {
      const [x, y, z] = f.size.map(v => length(v) / 2)
      return makeBox([-x, -y, -z], [x, y, z])
    }
    case 'sphere':
      return makeSphere(length(f.diameter) / 2)
    case 'cylinder': {
      const height = length(f.height)
      return makeCylinder(length(f.diameter) / 2, height, [0, 0, -height / 2])
    }
    case 'prism': {
      const height = length(f.height)
      const face = makePolygon(f.points.map(([x, y]) => [value(x), value(y), -height / 2]))
      return basicFaceExtrusion(face, new Vector([0, 0, height]))
    }
  }
}

const axes: SimplePoint[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]
export function buildModel(design: Design) {
  const d = dimensions(design.parameters)
  let solid: Shape3D | undefined
  const centers: SimplePoint[] = []
  for (const f of design.features) {
    let tool = primitive(f, d)
    if (f.fillet !== undefined) tool = tool.fillet(d.length(f.fillet))
    f.rotate?.forEach((angle, i) => {
      if (angle) tool = tool.rotate(angle, [0, 0, 0], axes[i])
    })
    const center: SimplePoint = f.center
      ? [d.value(f.center[0]), d.value(f.center[1]), d.value(f.center[2])]
      : [0, 0, 0]
    if (f.shape === 'cylinder') centers.push(center)
    tool = tool.translate(center)
    solid = !solid
      ? tool
      : f.op === 'cut'
        ? solid.cut(tool)
        : f.op === 'add'
          ? solid.fuse(tool)
          : solid.intersect(tool)
  }
  if (!solid || d.used.size !== Object.keys(design.parameters).length) throw Error('parameters')
  const volume = measureVolume(solid)
  if (!Number.isFinite(volume) || volume <= 0) throw Error('empty')
  const [low, high] = solid.boundingBox.bounds
  const size = high.map((v, i) => v - low[i])
  const { vertices, triangles, normals } = solid.mesh(tessellation)
  if (!triangles.length || triangles.length > 1500000 || !vertices.every(Number.isFinite))
    throw Error('mesh')
  const mesh = {
    positions: new Float32Array(vertices),
    indices: new Uint32Array(triangles),
    normals: new Float32Array(normals),
    size,
    centers,
  }
  return { solid, mesh }
}

export const tessellation = { tolerance: 0.02, angularTolerance: 0.15 }
export type ModelMesh = ReturnType<typeof buildModel>['mesh']
