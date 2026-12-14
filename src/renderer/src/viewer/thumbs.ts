// Thumbnails for the asset grid, made offscreen one at a time and saved by
// the main process (userData/viewer-thumbs, keyed by path + modified time +
// size, so an edited file gets a new one). The most recently requested go
// first, so what's on screen is done before what you scrolled past.

import {
  DirectionalLight,
  HemisphereLight,
  OrthographicCamera,
  PerspectiveCamera,
  PMREMGenerator,
  Scene,
  SRGBColorSpace,
  ACESFilmicToneMapping,
  Vector3,
  WebGLRenderer,
  type Texture
} from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import type { AssetEntry } from '../../../shared/viewer'
import { api } from '../util'
import { disposeObject, loadModel, loadTexture } from './loaders'
import { measure } from './stats'
import { flatMaterial, flatQuad, showTexture } from './texShader'
import { assetFileUrl } from './urls'

const SIZE = 256
const MAX_MODEL_BYTES = 64 * 1024 * 1024
const MAX_IMAGE_BYTES = 96 * 1024 * 1024
const TIMEOUT_MS = 45_000
const BROWSER_IMAGES = new Set(['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'bmp'])

export function canThumb(asset: AssetEntry): boolean {
  if (asset.kind === 'source') return false
  return asset.size <= (asset.kind === 'model' ? MAX_MODEL_BYTES : MAX_IMAGE_BYTES)
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('Timed out')), ms))])
}

export class Thumbnailer {
  private base: string
  private projectId: string
  private onDone: (asset: AssetEntry, key: string) => void
  private onMissing: (asset: AssetEntry) => void
  private stack: AssetEntry[] = []
  private queued = new Set<string>()
  private failed = new Set<string>()
  private busy = false
  private disposed = false
  private canvas = new OffscreenCanvas(SIZE, SIZE)
  private renderer: WebGLRenderer | null = null
  private scene = new Scene()
  private camera = new PerspectiveCamera(35, 1, 0.01, 1000)

  // `onMissing`: a thumbnail couldn't be made because its file is gone from disk.
  constructor(base: string, projectId: string, onDone: (asset: AssetEntry, key: string) => void, onMissing: (asset: AssetEntry) => void = () => {}) {
    this.base = base
    this.projectId = projectId
    this.onDone = onDone
    this.onMissing = onMissing
  }

  // After a failure: is the file gone (the asset server answers 404)? Only the answer's status
  // is read; the body isn't downloaded.
  private async gone(asset: AssetEntry): Promise<boolean> {
    const ctrl = new AbortController()
    try {
      const response = await fetch(this.url(asset), { signal: ctrl.signal })
      return response.status === 404
    } catch {
      return false
    } finally {
      ctrl.abort()
    }
  }

  private gl(): WebGLRenderer {
    if (!this.renderer) {
      const r = new WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: true, preserveDrawingBuffer: true })
      r.setSize(SIZE, SIZE, false)
      r.outputColorSpace = SRGBColorSpace
      r.toneMapping = ACESFilmicToneMapping
      r.setClearColor(0x000000, 0)
      const pmrem = new PMREMGenerator(r)
      this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
      pmrem.dispose()
      const key = new DirectionalLight(0xffffff, 1.5)
      key.position.set(3, 5, 4)
      this.scene.add(new HemisphereLight(0xffffff, 0x444444, 0.8), key)
      this.renderer = r
    }
    return this.renderer
  }

  // Ask for one (no-op if it's cached, queued, failed before or can't be made).
  request(asset: AssetEntry): void {
    if (this.disposed || asset.thumb || !canThumb(asset) || this.failed.has(asset.thumbKey)) return
    if (this.queued.has(asset.thumbKey)) {
      // Move it to the top.
      this.stack = this.stack.filter((a) => a.thumbKey !== asset.thumbKey)
    }
    this.stack.push(asset)
    this.queued.add(asset.thumbKey)
    this.pump()
  }

  // Forget queued requests for things no longer on screen.
  keepOnly(keys: Set<string>): void {
    this.stack = this.stack.filter((a) => {
      const keep = keys.has(a.thumbKey)
      if (!keep) this.queued.delete(a.thumbKey)
      return keep
    })
  }

  private async pump(): Promise<void> {
    if (this.busy || this.disposed) return
    this.busy = true
    while (this.stack.length && !this.disposed) {
      const asset = this.stack.pop()!
      this.queued.delete(asset.thumbKey)
      try {
        const blob = await withTimeout(this.make(asset), TIMEOUT_MS)
        if (this.disposed) break
        const data = new Uint8Array(await blob.arrayBuffer())
        const key = await api.viewerSaveThumb(this.projectId, asset.path, asset.mtimeMs, asset.size, data)
        this.onDone(asset, key)
      } catch {
        this.failed.add(asset.thumbKey)
        if (!this.disposed && (await this.gone(asset)) && !this.disposed) this.onMissing(asset)
      }
      // Let the UI breathe between thumbnails.
      await new Promise((r) => setTimeout(r, 0))
    }
    this.busy = false
  }

  private url(asset: AssetEntry): string {
    return assetFileUrl(this.base, this.projectId, asset)
  }

  private async make(asset: AssetEntry): Promise<Blob> {
    if (asset.kind === 'model') return this.model(asset)
    if (BROWSER_IMAGES.has(asset.ext)) return this.image(asset)
    return this.texture(asset)
  }

  private async model(asset: AssetEntry): Promise<Blob> {
    const renderer = this.gl()
    const { object } = await loadModel(this.url(asset), asset.ext, { base: this.base, renderer })
    try {
      this.scene.add(object)
      const box = measure(object)
      const center = box.getCenter(new Vector3())
      const radius = Math.max(box.getSize(new Vector3()).length() / 2, 0.001)
      const distance = radius / Math.sin((this.camera.fov / 2) * (Math.PI / 180))
      this.camera.position.copy(center).add(new Vector3(1, 0.65, 1.25).normalize().multiplyScalar(distance))
      this.camera.near = distance / 100
      this.camera.far = distance * 10
      this.camera.lookAt(center)
      this.camera.updateProjectionMatrix()
      renderer.render(this.scene, this.camera)
      return await this.canvas.convertToBlob({ type: 'image/webp', quality: 0.82 })
    } finally {
      this.scene.remove(object)
      disposeObject(object)
      renderer.renderLists.dispose()
    }
  }

  // Images the browser decodes itself: scaled down without WebGL.
  private async image(asset: AssetEntry): Promise<Blob> {
    const response = await fetch(this.url(asset))
    if (!response.ok) throw new Error(String(response.status))
    const source = await createImageBitmap(await response.blob())
    try {
      const scale = Math.min(SIZE / source.width, SIZE / source.height, 1)
      const w = Math.max(1, Math.round(source.width * scale))
      const h = Math.max(1, Math.round(source.height * scale))
      const canvas = new OffscreenCanvas(SIZE, SIZE)
      const ctx = canvas.getContext('2d')!
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(source, (SIZE - w) / 2, (SIZE - h) / 2, w, h)
      return await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 })
    } finally {
      source.close()
    }
  }

  // TGA, KTX2, HDR and EXR: through three.js, drawn flat.
  private async texture(asset: AssetEntry): Promise<Blob> {
    const renderer = this.gl()
    const loaded = await loadTexture(this.url(asset), asset.ext, { base: this.base, renderer })
    const material = flatMaterial()
    const quad = flatQuad(material)
    const scene = new Scene()
    let texture: Texture | null = loaded.texture
    try {
      showTexture(material, loaded.texture, loaded.hdr)
      material.uniforms.checker.value = 8
      const aspect = loaded.width && loaded.height ? loaded.width / loaded.height : 1
      quad.scale.set(aspect >= 1 ? 1 : aspect, aspect >= 1 ? 1 / aspect : 1, 1)
      scene.add(quad)
      const camera = new OrthographicCamera(-0.5, 0.5, 0.5, -0.5, -1, 1)
      renderer.render(scene, camera) // the flat shader does its own tone mapping
      return await this.canvas.convertToBlob({ type: 'image/webp', quality: 0.82 })
    } finally {
      quad.geometry.dispose()
      material.dispose()
      texture?.dispose()
      texture = null
    }
  }

  dispose(): void {
    this.disposed = true
    this.stack = []
    this.renderer?.dispose()
    this.renderer?.forceContextLoss()
    this.renderer = null
  }
}
