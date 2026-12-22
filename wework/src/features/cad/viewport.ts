import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { MeshBVH } from 'three-mesh-bvh'
import { geometryFor, type ViewMesh } from './geometry'

function markers(color: number, size: number) {
  return new THREE.Points(
    new THREE.BufferGeometry(),
    new THREE.PointsMaterial({
      size,
      color,
      sizeAttenuation: false,
      depthTest: false,
      transparent: true,
    })
  )
}

export function createRenderer(canvas: HTMLCanvasElement) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
  return renderer
}

export function createViewport(renderer: THREE.WebGLRenderer, data: ViewMesh) {
  const canvas = renderer.domElement
  const scene = new THREE.Scene()
  const geometry = geometryFor(data)
  const bvh = MeshBVH.deserialize(data.bvh, geometry, { setIndex: false })
  geometry.boundingBox = bvh.getBoundingBox(new THREE.Box3())
  geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere())
  const { center, radius } = geometry.boundingSphere
  const model = new THREE.Mesh(
    geometry,
    new THREE.MeshStandardMaterial({ color: 0x94a8c1, roughness: 0.58 })
  )
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.01 * radius, 20 * radius)
  camera.up.set(0, 0, 1)
  camera.position
    .set(4, -6, 4)
    .setLength(6 * radius)
    .add(center)
  const light = new THREE.DirectionalLight(0xfff7ed, 2.35)
  light.position.set(4, -3, 8)
  scene.add(model, light, new THREE.HemisphereLight(0xffffff, 0x9ca6bb, 1.8))
  const controls = new OrbitControls(camera, canvas)
  controls.target.copy(center)
  controls.minZoom = 0.2
  controls.maxZoom = 100
  controls.update()
  controls.saveState()
  let frame: number | undefined
  const render = () => {
    if (frame !== undefined) return
    frame = requestAnimationFrame(() => {
      frame = undefined
      renderer.render(scene, camera)
    })
  }
  controls.addEventListener('change', render)

  const centers = data.centers.map(c => new THREE.Vector3(...c))
  const guides = markers(0x125dee, 8)
  guides.geometry.setFromPoints(centers)
  guides.visible = false
  const dots = markers(0xe36613, 10)
  const line = new THREE.Line(
    new THREE.BufferGeometry(),
    new THREE.LineBasicMaterial({ color: 0xe36613, depthTest: false, transparent: true })
  )
  const selected: THREE.Vector3[] = []
  scene.add(guides, line, dots)
  function drawSelection() {
    dots.geometry.dispose()
    dots.geometry = new THREE.BufferGeometry().setFromPoints(selected)
    line.geometry.dispose()
    line.geometry = new THREE.BufferGeometry().setFromPoints(selected)
    render()
  }
  function hitPoint(x: number, y: number) {
    const rect = canvas.getBoundingClientRect()
    const point = new THREE.Vector2(
      (2 * (x - rect.left)) / rect.width - 1,
      1 - (2 * (y - rect.top)) / rect.height
    )
    const ray = new THREE.Raycaster()
    ray.setFromCamera(point, camera)
    const hit = bvh.raycastFirst(ray.ray)
    let result = hit?.point
    let nearest = 10
    function snap(candidate: THREE.Vector3) {
      const p = candidate.clone().project(camera)
      const dist = Math.hypot((p.x - point.x) * rect.width, (p.y - point.y) * rect.height) / 2
      if (dist < nearest) {
        nearest = dist
        result = candidate
      }
    }
    centers.forEach(snap)
    if (hit?.face && nearest === 10) {
      const { a, b, c } = hit.face
      for (const index of [a, b, c])
        snap(new THREE.Vector3().fromBufferAttribute(geometry.attributes.position, index))
    }
    return result
  }
  function pick(x: number, y: number) {
    const result = hitPoint(x, y)
    if (!result) return
    if (selected.length === 2) selected.length = 0
    selected.push(result)
    drawSelection()
    return selected.length === 2 ? selected[0].distanceTo(selected[1]) : null
  }
  const outline = new THREE.Box3Helper(new THREE.Box3(), 0x367aea)
  outline.visible = false
  if (!Array.isArray(outline.material)) outline.material.depthTest = false
  outline.renderOrder = 1
  const grid = new THREE.GridHelper(1, 20, 0x8996aa, 0xc2c8d1)
  grid.rotation.x = Math.PI / 2
  grid.position.set(center.x, center.y, geometry.boundingBox.min.z - 0.01)
  grid.visible = false
  scene.add(outline, grid)
  let fitRadius = radius
  let width = 0,
    height = 0
  function resize(w: number, h: number) {
    width = w
    height = h
    if (!w || !h) return
    const scale = (1.13 * fitRadius) / Math.min(w, h)
    camera.top = scale * h
    camera.bottom = -camera.top
    camera.right = scale * w
    camera.left = -camera.right
    camera.updateProjectionMatrix()
    renderer.setSize(w, h, false)
    render()
  }
  return {
    mesh: data,
    pick,
    resize,
    configure(mode: string, section: number, bed: number[], part: number) {
      controls.enabled = mode !== 'change'
      const clipping = mode === 'section'
      renderer.localClippingEnabled = clipping
      model.material.side = clipping ? THREE.DoubleSide : THREE.FrontSide
      model.material.clippingPlanes = clipping
        ? [new THREE.Plane(new THREE.Vector3(-1, 0, 0), center.x + (section * data.size[0]) / 100)]
        : []
      model.material.needsUpdate = true
      outline.visible = part >= 0 && mode === 'design' && Boolean(data.parts[part])
      if (outline.visible) {
        const [low, high] = data.parts[part].bounds
        outline.box.set(new THREE.Vector3(...low), new THREE.Vector3(...high))
      }
      const showGrid = mode === 'print'
      const next = showGrid
        ? Math.max(radius, Math.hypot(bed[0], bed[1], data.size[2]) / 2)
        : radius
      if (grid.visible !== showGrid) controls.reset()
      grid.visible = showGrid
      grid.scale.set(bed[0], 1, bed[1])
      if (next !== fitRadius) {
        fitRadius = next
        resize(width, height)
      }
      guides.visible = mode === 'measure' || mode === 'change'
      selected.length = 0
      drawSelection()
    },
    annotate(x: number, y: number, pixels: number) {
      const p = hitPoint(x, y)
      if (!p) return
      selected.splice(0, selected.length, p)
      drawSelection()
      const scale = (camera.right - camera.left) / camera.zoom / width
      return {
        point: p.toArray(),
        normal: camera.getWorldDirection(new THREE.Vector3()).toArray(),
        radius: scale * pixels,
      }
    },
    reset() {
      controls.reset()
    },
    key(key: string) {
      switch (key) {
        case 'ArrowLeft':
          controls.rotateLeft(0.15)
          break
        case 'ArrowRight':
          controls.rotateLeft(-0.15)
          break
        case 'ArrowUp':
          controls.rotateUp(0.15)
          break
        case 'ArrowDown':
          controls.rotateUp(-0.15)
          break
        case '+':
        case '=':
          controls.dollyIn(0.8)
          break
        case '-':
          controls.dollyOut(0.8)
          break
        default:
          return false
      }
      controls.update()
      return true
    },
    dispose() {
      controls.removeEventListener('change', render)
      controls.dispose()
      grid.dispose()
      outline.dispose()
      for (const item of [model, line, dots, guides]) {
        item.geometry.dispose()
        item.material.dispose()
      }
      if (frame !== undefined) cancelAnimationFrame(frame)
    },
  }
}
