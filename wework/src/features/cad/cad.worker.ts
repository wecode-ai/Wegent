import init from 'replicad-opencascadejs'
import wasmUrl from 'replicad-opencascadejs/wasm?url'
import { setOC } from 'replicad'
import { prepareView, type ViewMesh } from './geometry'
import { buildModel, parseDesign, serializeDesign, tessellation, type Parameters } from './model'
import { threeMf } from './threeMf'

export type Format = 'stl' | 'step' | '3mf'
export type Request = { content: string; parameters?: Parameters; format?: Format }
export type Result =
  | { mesh: ViewMesh; parameters: Parameters; content: string }
  | { blob: Blob; format: Format }
  | { error: 'build' | 'export' | 'engine' }

let active: ReturnType<typeof buildModel> | undefined
let ready: Promise<void> | undefined
async function run(job: Request): Promise<Result> {
  const design = parseDesign(job.content)
  if (job.parameters) design.parameters = job.parameters
  const content = job.parameters ? serializeDesign(design) : job.content
  try {
    ready ??= init({ locateFile: () => wasmUrl, print: () => {} }).then(setOC)
    await ready
  } catch {
    return { error: 'engine' }
  }
  if (job.format) {
    // A fresh worker can reconstruct the last accepted model after idle eviction.
    active ??= buildModel(design)
    const { solid, mesh } = active
    const blob =
      job.format === 'step'
        ? solid.blobSTEP()
        : job.format === 'stl'
          ? solid.blobSTL({ ...tessellation, binary: true })
          : threeMf(mesh)
    if (!blob.size) return { error: 'export' }
    return { blob, format: job.format }
  }
  const next = buildModel(design)
  const mesh = prepareView(next.mesh)
  active?.solid.delete()
  active = next
  return {
    mesh,
    parameters: design.parameters,
    content,
  }
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    const result = await run(data)
    // Keep positions and indices for immediate 3MF export only.
    const transfer = 'mesh' in result ? [result.mesh.normals.buffer, ...result.mesh.bvh.roots] : []
    self.postMessage(result, { transfer })
  } catch {
    self.postMessage({ error: data.format ? 'export' : 'build' })
  }
}
