// Loading models and textures for the Viewer, from the asset protocol only.
// Every URL a loader asks for goes through the LoadingManager: anything that
// isn't the asset protocol, a blob: or a data: URL (e.g. an http:// texture
// inside a glTF) is refused and reported, so asset contents can't reach the
// network. DRACO, KTX2 (Basis) and meshopt decoders are bundled locally.

import {
  AnimationClip,
  BufferGeometry,
  DataTexture,
  FileLoader,
  HalfFloatType,
  LoadingManager,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  Points,
  PointsMaterial,
  SRGBColorSpace,
  Texture,
  TextureLoader,
  type WebGLRenderer
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js'
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js'
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js'
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js'
import { EXRLoader } from 'three/examples/jsm/loaders/EXRLoader.js'
import { TGALoader } from 'three/examples/jsm/loaders/TGALoader.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'

export interface LoadedModel {
  object: Object3D
  clips: AnimationClip[]
  warnings: string[] // blocked or missing references
  units?: string // a note when the format has no fixed unit
}

export interface LoadedTexture {
  texture: Texture
  hdr: boolean
  format: string
  width: number
  height: number
  warnings: string[]
}

const short = (url: string) => {
  try {
    return decodeURIComponent(url.split('/').pop() || url).slice(0, 120)
  } catch {
    return url.slice(-120)
  }
}

// Only `base` (the asset protocol), blob: and data: URLs get through.
export function guardedManager(base: string, warnings: string[]): LoadingManager {
  const manager = new LoadingManager()
  manager.setURLModifier((url) => {
    if (url.startsWith(base + '/') || url.startsWith('blob:') || url.startsWith('data:')) return url
    warnings.push(`Blocked a reference outside the project: ${url.slice(0, 160)}`)
    return `${base}/blocked`
  })
  manager.onError = (url) => {
    if (!url.endsWith('/blocked')) warnings.push(`Couldn't load ${short(url)}`)
  }
  return manager
}

// ---- Decoders (one each, shared) ----

let draco: DRACOLoader | null = null
let ktx2: KTX2Loader | null = null

function dracoLoader(base: string): DRACOLoader {
  if (!draco) {
    draco = new DRACOLoader()
    draco.setDecoderPath(`${base}/decoders/draco/`)
    draco.setWorkerLimit(2)
  }
  return draco
}

// KTX2 needs a renderer to know which compressed formats the GPU takes.
function ktx2Loader(base: string, renderer: WebGLRenderer): KTX2Loader {
  if (!ktx2) {
    ktx2 = new KTX2Loader()
    ktx2.setTranscoderPath(`${base}/decoders/basis/`)
    ktx2.setWorkerLimit(2)
    ktx2.detectSupport(renderer)
  }
  return ktx2
}

export interface LoadOptions {
  base: string
  renderer?: WebGLRenderer // for KTX2 textures
}

const dirOf = (url: string) => url.slice(0, url.lastIndexOf('/') + 1)

function standardMaterial(geometry: BufferGeometry): MeshStandardMaterial {
  return new MeshStandardMaterial({ color: 0xb8b8b8, roughness: 0.55, metalness: 0.05, vertexColors: geometry.hasAttribute('color') })
}

// Resolves once everything the manager started has finished (FBX and OBJ
// textures keep loading after the model itself is returned). Set up before
// loading starts; gives up waiting after `ms`.
function settled(manager: LoadingManager, ms = 60_000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    manager.onLoad = () => {
      clearTimeout(timer)
      resolve()
    }
  })
}

// Load a model of any supported type from its asset URL.
export async function loadModel(url: string, ext: string, options: LoadOptions): Promise<LoadedModel> {
  const warnings: string[] = []
  const manager = guardedManager(options.base, warnings)
  const idle = settled(manager)
  const model = await loadWith(manager, warnings, url, ext, options)
  await idle
  return model
}

async function loadWith(manager: LoadingManager, warnings: string[], url: string, ext: string, options: LoadOptions): Promise<LoadedModel> {
  switch (ext) {
    case 'glb':
    case 'gltf': {
      const loader = new GLTFLoader(manager)
      loader.setDRACOLoader(dracoLoader(options.base))
      if (options.renderer) loader.setKTX2Loader(ktx2Loader(options.base, options.renderer))
      loader.setMeshoptDecoder(MeshoptDecoder)
      const gltf = await loader.loadAsync(url)
      const object = gltf.scene ?? gltf.scenes?.[0] ?? new Object3D()
      return { object, clips: gltf.animations ?? [], warnings }
    }
    case 'fbx': {
      const object = await new FBXLoader(manager).loadAsync(url)
      return { object, clips: object.animations ?? [], warnings, units: 'FBX: shown in the file’s own units' }
    }
    case 'obj': {
      const text = (await new FileLoader(manager).loadAsync(url)) as string
      const loader = new OBJLoader(manager)
      // Its materials, if it names a .mtl file next to it.
      const mtl = /^mtllib\s+(.+?)\s*$/m.exec(text)?.[1]
      if (mtl && !/[\\/:]/.test(mtl)) {
        try {
          const materials = await new MTLLoader(manager).setPath(dirOf(url)).loadAsync(mtl)
          materials.preload()
          loader.setMaterials(materials)
        } catch {
          warnings.push(`Couldn't load ${mtl}`)
        }
      }
      const object = loader.parse(text)
      if (!mtl) {
        object.traverse((o) => {
          if ((o as Mesh).isMesh) (o as Mesh).material = standardMaterial((o as Mesh).geometry)
        })
      }
      return { object, clips: [], warnings, units: 'OBJ has no units: shown as 1 unit = 1 m' }
    }
    case 'stl': {
      const geometry = await new STLLoader(manager).loadAsync(url)
      return { object: new Mesh(geometry, standardMaterial(geometry)), clips: [], warnings, units: 'STL has no units (often mm): shown as 1 unit = 1 m' }
    }
    case 'ply': {
      const geometry = await new PLYLoader(manager).loadAsync(url)
      if (geometry.index) {
        if (!geometry.hasAttribute('normal')) geometry.computeVertexNormals()
        return { object: new Mesh(geometry, standardMaterial(geometry)), clips: [], warnings, units: 'PLY has no units: shown as 1 unit = 1 m' }
      }
      // No faces: a point cloud (e.g. a scan).
      geometry.computeBoundingSphere()
      const size = (geometry.boundingSphere?.radius ?? 1) / 400
      const material = new PointsMaterial({ size, color: geometry.hasAttribute('color') ? 0xffffff : 0xb8b8b8, vertexColors: geometry.hasAttribute('color') })
      return { object: new Points(geometry, material), clips: [], warnings, units: 'PLY has no units: shown as 1 unit = 1 m' }
    }
  }
  throw new Error(`Can't open .${ext} files`)
}

// Load an image, HDR/EXR or KTX2 file as a texture.
export async function loadTexture(url: string, ext: string, options: LoadOptions): Promise<LoadedTexture> {
  const warnings: string[] = []
  const manager = guardedManager(options.base, warnings)
  const done = (texture: Texture, hdr: boolean, format: string): LoadedTexture => {
    const image = texture.image as { width?: number; height?: number } | undefined
    const mip = (texture as Texture & { mipmaps?: { width: number; height: number }[] }).mipmaps?.[0]
    return { texture, hdr, format, width: image?.width ?? mip?.width ?? 0, height: image?.height ?? mip?.height ?? 0, warnings }
  }
  switch (ext) {
    case 'hdr': {
      const texture = (await new HDRLoader(manager).setDataType(HalfFloatType).loadAsync(url)) as DataTexture
      return done(texture, true, 'Radiance HDR (float)')
    }
    case 'exr': {
      const texture = (await new EXRLoader(manager).setDataType(HalfFloatType).loadAsync(url)) as DataTexture
      return done(texture, true, 'OpenEXR (float)')
    }
    case 'tga': {
      const texture = await new TGALoader(manager).loadAsync(url)
      return done(texture, false, 'TGA')
    }
    case 'ktx2': {
      if (!options.renderer) throw new Error('KTX2 needs a renderer')
      const texture = await ktx2Loader(options.base, options.renderer).loadAsync(url)
      return done(texture, false, 'KTX2 (Basis)')
    }
    default: {
      const texture = await new TextureLoader(manager).loadAsync(url)
      texture.colorSpace = SRGBColorSpace
      return done(texture, false, ext.toUpperCase())
    }
  }
}

// Free everything a loaded model holds on the GPU.
export function disposeObject(root: Object3D | null | undefined): void {
  if (!root) return
  const textures = new Set<Texture>()
  root.traverse((o) => {
    const mesh = o as Mesh
    mesh.geometry?.dispose?.()
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []
    for (const m of materials) {
      for (const value of Object.values(m)) if ((value as Texture)?.isTexture) textures.add(value as Texture)
      m.dispose()
    }
  })
  for (const t of textures) {
    t.dispose()
    const bitmap = t.image as ImageBitmap | undefined
    if (typeof ImageBitmap !== 'undefined' && bitmap instanceof ImageBitmap) bitmap.close()
  }
}
