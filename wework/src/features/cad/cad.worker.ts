import init from 'replicad-opencascadejs'
import wasmUrl from 'replicad-opencascadejs/wasm?url'
import { importSTEP, isShape3D, setOC, type Shape3D } from 'replicad'
import { prepareView, type ViewMesh } from './geometry'
import {
  buildModel,
  meshSolid,
  parseDesign,
  serializeDesign,
  tessellation,
  type Design,
  type Parameters,
  type ModelMesh,
} from './model'
import { threeMf } from './threeMf'

export type Format = 'stl' | 'step' | '3mf'
export type Request = {
  content: string
  source?: File
  explode?: boolean
  feature?: Design['features'][number]
  parameters?: Parameters
  format?: Format
}
export type Result =
  | {
      mesh: ViewMesh
      parts: Design['features']
      parameters: Parameters
      content: string
      exploded: boolean
    }
  | { blob: Blob; format: Format }
  | { error: 'build' | 'export' | 'engine' | 'importError' }

type Model = { mesh: ModelMesh; solid?: Shape3D }
let active: Model | undefined
let ready: Promise<void> | undefined
async function build(
  source: File | undefined,
  design: Design | undefined,
  explode: boolean
): Promise<Model> {
  if (design) return buildModel(design, explode)
  if (!source) throw Error('Missing file')
  if (!/\.st(e)?p$/i.test(source.name)) {
    return { mesh: await (await import('./cadImport')).importMesh(source) }
  }
  const body = await importSTEP(source)
  if (!isShape3D(body)) throw Error('Not a solid')
  return meshSolid(body)
}

async function run(job: Request): Promise<Result> {
  // Leave room for the STEP reader's WASM heap and triangulation before copying file bytes.
  if (job.source && job.source.size > 400 * 1024 * 1024) throw Error('File size')
  const design = job.source ? undefined : parseDesign(job.content)
  if (design && job.parameters) design.parameters = job.parameters
  if (design && job.feature) design.features.push(job.feature)
  const content = design && (job.parameters || job.feature) ? serializeDesign(design) : job.content
  if (!job.source || /\.st(e)?p$/i.test(job.source.name)) {
    try {
      ready ??= init({ locateFile: () => wasmUrl, print: () => {} }).then(setOC)
      await ready
    } catch {
      return { error: 'engine' }
    }
  }
  if (job.format) {
    active ??= await build(job.source, design, false)
    const { solid, mesh } = active
    const blob =
      job.format === 'step'
        ? solid?.blobSTEP()
        : job.format === 'stl'
          ? solid
            ? solid.blobSTL({ ...tessellation, binary: true })
            : (await import('./cadImport')).exportMesh(mesh)
          : threeMf(mesh)
    if (!blob?.size) return { error: 'export' }
    return { blob, format: job.format }
  }
  const next = await build(job.source, design, Boolean(job.explode))
  const mesh = prepareView(next.mesh)
  if (job.explode) next.solid?.delete()
  else {
    active?.solid?.delete()
    active = next
  }
  return {
    mesh,
    exploded: Boolean(job.explode),
    parts: design?.features ?? [],
    parameters: design?.parameters ?? {},
    content,
  }
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    const result = await run(data)
    const transfer = 'mesh' in result ? [result.mesh.normals.buffer, ...result.mesh.bvh.roots] : []
    const indirect = 'mesh' in result && result.mesh.bvh.indirectBuffer?.buffer
    if (indirect instanceof ArrayBuffer) transfer.push(indirect)
    self.postMessage(result, { transfer })
  } catch {
    self.postMessage({ error: data.format ? 'export' : data.source ? 'importError' : 'build' })
  }
}
