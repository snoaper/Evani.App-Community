// What's in a loaded model: triangles, vertices, meshes, draw calls,
// materials, textures with their sizes, skeletons, animations and its size in
// metres. Plain three.js (no DOM), so the tests run it in Node on real assets.

import {
  Box3,
  Vector3,
  type AnimationClip,
  type BufferGeometry,
  type InstancedMesh,
  type Material,
  type Mesh,
  type Object3D,
  type SkinnedMesh,
  type Texture
} from 'three'
import type { ModelStats, TextureInfo } from '../../../shared/viewer'

// Material properties that hold textures, with friendly names.
export const TEXTURE_SLOTS: Record<string, string> = {
  map: 'Base color',
  normalMap: 'Normal',
  roughnessMap: 'Roughness',
  metalnessMap: 'Metalness',
  aoMap: 'Occlusion',
  emissiveMap: 'Emissive',
  alphaMap: 'Alpha',
  bumpMap: 'Bump',
  displacementMap: 'Displacement',
  lightMap: 'Light map',
  specularMap: 'Specular',
  specularIntensityMap: 'Specular intensity',
  specularColorMap: 'Specular color',
  clearcoatMap: 'Clearcoat',
  clearcoatNormalMap: 'Clearcoat normal',
  clearcoatRoughnessMap: 'Clearcoat roughness',
  sheenColorMap: 'Sheen color',
  sheenRoughnessMap: 'Sheen roughness',
  transmissionMap: 'Transmission',
  thicknessMap: 'Thickness',
  iridescenceMap: 'Iridescence',
  iridescenceThicknessMap: 'Iridescence thickness',
  anisotropyMap: 'Anisotropy',
  envMap: 'Environment',
  gradientMap: 'Gradient'
}

export function materialsOf(object: Object3D): Material[] {
  const m = (object as Mesh).material
  return Array.isArray(m) ? m : m ? [m] : []
}

export function texturesOf(material: Material): { slot: string; texture: Texture }[] {
  const out: { slot: string; texture: Texture }[] = []
  for (const slot of Object.keys(TEXTURE_SLOTS)) {
    const value = (material as unknown as Record<string, unknown>)[slot] as Texture | undefined
    if (value?.isTexture) out.push({ slot, texture: value })
  }
  return out
}

export function textureSize(texture: Texture): { width: number; height: number } {
  const image = texture.image as { width?: number; height?: number } | undefined
  const mip = (texture as Texture & { mipmaps?: { width: number; height: number }[] }).mipmaps?.[0]
  return { width: image?.width ?? mip?.width ?? 0, height: image?.height ?? mip?.height ?? 0 }
}

export function textureFormat(texture: Texture): string {
  const t = texture as Texture & { isCompressedTexture?: boolean; isDataTexture?: boolean; userData: { mimeType?: string } }
  if (t.isCompressedTexture) return 'Compressed (KTX2)'
  const mime = t.userData?.mimeType
  if (mime) return mime.replace(/^image\//, '').toUpperCase()
  if (t.isDataTexture) return 'Raw data'
  const src = (t.image as { src?: string } | undefined)?.src
  const ext = src && /\.([a-z0-9]+)(?:$|\?)/i.exec(src)?.[1]
  return ext ? ext.toUpperCase() : 'Image'
}

// Rough GPU memory: RGBA8 with mipmaps, or the compressed data as stored.
export function textureBytes(texture: Texture): number {
  const t = texture as Texture & { isCompressedTexture?: boolean; mipmaps?: { data?: ArrayBufferView }[] }
  if (t.isCompressedTexture && t.mipmaps?.length) return t.mipmaps.reduce((sum, m) => sum + (m.data?.byteLength ?? 0), 0)
  const { width, height } = textureSize(texture)
  return Math.round(width * height * 4 * (texture.generateMipmaps ? 4 / 3 : 1))
}

export function textureName(texture: Texture, index: number): string {
  if (texture.name) return texture.name
  const src = (texture.image as { src?: string } | undefined)?.src
  if (src && !src.startsWith('blob:') && !src.startsWith('data:')) {
    try {
      return decodeURIComponent(src.split('/').pop()!.split('?')[0])
    } catch {
      // keep going
    }
  }
  return `Texture ${index + 1}`
}

function triangleCount(geometry: BufferGeometry): number {
  const count = geometry.index ? geometry.index.count : (geometry.getAttribute('position')?.count ?? 0)
  const range = geometry.drawRange
  const drawn = Number.isFinite(range.count) ? Math.min(count, range.count) : count
  return Math.floor(drawn / 3)
}

// Triangles one mesh draws (instanced copies included).
export function meshTriangles(object: Object3D): number {
  const mesh = object as Mesh
  if (!mesh.isMesh || !mesh.geometry) return 0
  return triangleCount(mesh.geometry) * ((object as InstancedMesh).isInstancedMesh ? (object as InstancedMesh).count : 1)
}

// Bounds that follow skinning: skeletons are posed first, so skinned meshes
// are measured where they're drawn (not collapsed at the origin).
export function measure(root: Object3D): Box3 {
  root.updateMatrixWorld(true)
  root.traverse((o) => (o as SkinnedMesh).isSkinnedMesh && (o as SkinnedMesh).skeleton?.update())
  return new Box3().setFromObject(root, true)
}

export function computeStats(root: Object3D, clips: AnimationClip[] = [], fileSize?: number): ModelStats {
  return statsWithTextures(root, clips, fileSize).stats
}

// The stats, plus the texture objects in the same order as stats.textures
// (so the Stats tab can open one flat).
export function statsWithTextures(root: Object3D, clips: AnimationClip[] = [], fileSize?: number): { stats: ModelStats; textures: Texture[] } {
  let triangles = 0
  let vertices = 0
  let meshes = 0
  let instances = 0
  let drawCalls = 0
  let nodes = 0
  let skinnedMeshes = 0
  let morphTargets = 0
  let points = 0
  let lines = 0
  const materials = new Set<Material>()
  const bones = new Set<Object3D>()
  const textures = new Map<unknown, { texture: Texture; slots: Set<string> }>()

  root.traverse((o) => {
    if (o !== root) nodes++
    const mesh = o as Mesh
    const geometry = mesh.geometry as BufferGeometry | undefined
    const position = geometry?.getAttribute?.('position')
    const mats = materialsOf(o)
    if (mesh.isMesh && geometry) {
      const copies = (o as InstancedMesh).isInstancedMesh ? (o as InstancedMesh).count : 1
      meshes++
      instances += copies - 1
      triangles += triangleCount(geometry) * copies
      vertices += position?.count ?? 0
      drawCalls += Math.max(1, Array.isArray(mesh.material) ? geometry.groups.length : 1)
      morphTargets += geometry.morphAttributes?.position?.length ?? 0
      if ((o as SkinnedMesh).isSkinnedMesh) {
        skinnedMeshes++
        for (const bone of (o as SkinnedMesh).skeleton?.bones ?? []) bones.add(bone)
      }
    } else if ((o as unknown as { isPoints?: boolean }).isPoints && position) {
      points += position.count
      drawCalls++
    } else if ((o as unknown as { isLine?: boolean }).isLine && position) {
      lines += (o as unknown as { isLineSegments?: boolean }).isLineSegments ? position.count / 2 : Math.max(0, position.count - 1)
      drawCalls++
    } else return
    for (const m of mats) {
      materials.add(m)
      const label = m.name || m.type
      for (const { slot, texture } of texturesOf(m)) {
        const key = texture.source ?? texture
        const entry = textures.get(key) ?? { texture, slots: new Set<string>() }
        entry.slots.add(`${label}: ${TEXTURE_SLOTS[slot]}`)
        textures.set(key, entry)
      }
    }
  })

  const textureInfos: TextureInfo[] = [...textures.values()].map(({ texture, slots }, i) => {
    const { width, height } = textureSize(texture)
    return {
      name: textureName(texture, i),
      width,
      height,
      slots: [...slots],
      format: textureFormat(texture),
      gpuBytes: textureBytes(texture),
      ...(width === 0 || height === 0 ? { failed: true } : {})
    }
  })

  const size = new Vector3()
  const box = measure(root)
  if (!box.isEmpty()) box.getSize(size)

  const stats: ModelStats = {
    triangles,
    vertices,
    meshes,
    instances,
    drawCalls,
    materials: materials.size,
    nodes,
    skinnedMeshes,
    bones: bones.size,
    morphTargets,
    points,
    lines,
    textures: textureInfos,
    animations: clips.map((c) => ({ name: c.name || 'Unnamed', duration: c.duration, tracks: c.tracks.length })),
    size: { x: size.x, y: size.y, z: size.z },
    ...(fileSize !== undefined ? { fileSize } : {})
  }
  return { stats, textures: [...textures.values()].map((t) => t.texture) }
}

// Every material in the model, with how many meshes use it.
export interface MaterialEntry {
  material: Material
  meshes: number
  textures: { slot: string; texture: Texture }[]
}

export function listMaterials(root: Object3D): MaterialEntry[] {
  const out = new Map<Material, MaterialEntry>()
  root.traverse((o) => {
    if (!(o as Mesh).isMesh && !(o as unknown as { isPoints?: boolean }).isPoints) return
    for (const m of materialsOf(o)) {
      const entry = out.get(m) ?? { material: m, meshes: 0, textures: texturesOf(m) }
      entry.meshes++
      out.set(m, entry)
    }
  })
  return [...out.values()]
}

const hex = (c: { getHexString?: () => string } | undefined) => (c?.getHexString ? `#${c.getHexString()}` : undefined)
const num = (n: unknown) => (typeof n === 'number' ? (Math.round(n * 1000) / 1000).toString() : undefined)

// The properties worth showing for a material, as label/value pairs.
export function materialProperties(material: Material): [string, string][] {
  const m = material as unknown as Record<string, any>
  const rows: [string, string | undefined][] = [
    ['Type', material.type],
    ['Color', hex(m.color)],
    ['Roughness', num(m.roughness)],
    ['Metalness', num(m.metalness)],
    ['Emissive', m.emissive && m.emissive.getHex() !== 0 ? `${hex(m.emissive)} × ${num(m.emissiveIntensity)}` : undefined],
    ['Opacity', m.transparent || m.opacity < 1 ? `${num(m.opacity)}${m.transparent ? ' (transparent)' : ''}` : undefined],
    ['Alpha test', m.alphaTest ? num(m.alphaTest) : undefined],
    ['Sides', m.side === 2 ? 'Double' : m.side === 1 ? 'Back' : 'Front'],
    ['Clearcoat', m.clearcoat ? `${num(m.clearcoat)} (roughness ${num(m.clearcoatRoughness)})` : undefined],
    ['Transmission', m.transmission ? num(m.transmission) : undefined],
    ['IOR', m.ior !== undefined && m.ior !== 1.5 ? num(m.ior) : undefined],
    ['Thickness', m.thickness ? num(m.thickness) : undefined],
    ['Sheen', m.sheen ? `${num(m.sheen)} ${hex(m.sheenColor)}` : undefined],
    ['Specular', m.specularIntensity !== undefined && (m.specularIntensity !== 1 || m.specularColor?.getHex() !== 0xffffff) ? `${num(m.specularIntensity)} ${hex(m.specularColor)}` : undefined],
    ['Iridescence', m.iridescence ? num(m.iridescence) : undefined],
    ['Anisotropy', m.anisotropy ? num(m.anisotropy) : undefined],
    ['Shininess', m.shininess !== undefined ? num(m.shininess) : undefined],
    ['Flat shading', m.flatShading ? 'yes' : undefined],
    ['Vertex colors', m.vertexColors ? 'yes' : undefined],
    ['Wireframe', m.wireframe ? 'yes' : undefined]
  ]
  return rows.filter((r): r is [string, string] => r[1] !== undefined)
}
