// A code-built Evani.dev asset's parts (resources/asset-model-export/main.rs writes them) as a .glb the chat's 3D viewer opens
// (src/shared/finishedModels.ts). One node, one mesh, one primitive and one material per part: positions and normals (the
// parts are flat-faceted, so their own normals are kept), u32 triangle indices, the part's linear colour as its base colour.
// The look's material names give only a hint the viewer can show without the engine: a glowing part (lava, eyes, crystals)
// glows, gold and steel look like metal, a see-through part is blended. Nothing else of the engine's look is copied.
//
// Pure: no Node, no Electron. tests/finishedModels.test.mjs.

export const PARTS_MAGIC = 'EVPRT001'
export const MAX_PARTS = 4096
export const MAX_VERTICES = 8_000_000

export interface ModelPart {
  color: [number, number, number, number]
  material: string
  vertices: Float32Array // px py pz nx ny nz per vertex
  indices: Uint32Array
}

// The parts file, read and checked (a short or damaged file is refused with plain words).
export function readParts(bytes: Uint8Array): { ok: true; parts: ModelPart[] } | { ok: false; why: string } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let o = 0
  const need = (n: number) => {
    if (o + n > bytes.byteLength) throw new Error('the parts file ended early')
  }
  const u32 = () => {
    need(4)
    const v = dv.getUint32(o, true)
    o += 4
    return v
  }
  const f32 = () => {
    need(4)
    const v = dv.getFloat32(o, true)
    o += 4
    return Number.isFinite(v) ? v : 0
  }
  try {
    need(8)
    const magic = String.fromCharCode(...bytes.subarray(0, 8))
    if (magic !== PARTS_MAGIC) return { ok: false, why: 'the parts file is not one Evani.App wrote' }
    o = 8
    const count = u32()
    if (count > MAX_PARTS) return { ok: false, why: `it has more than ${MAX_PARTS} parts` }
    const parts: ModelPart[] = []
    let total = 0
    for (let i = 0; i < count; i++) {
      const color: [number, number, number, number] = [f32(), f32(), f32(), f32()]
      const ml = u32()
      need(ml)
      const material = new TextDecoder().decode(bytes.subarray(o, o + ml)).slice(0, 80)
      o += ml
      const nv = u32()
      total += nv
      if (total > MAX_VERTICES) return { ok: false, why: `it has more than ${MAX_VERTICES} corners` }
      need(nv * 24)
      const vertices = new Float32Array(nv * 6)
      for (let k = 0; k < nv * 6; k++) vertices[k] = f32()
      const ni = u32()
      need(ni * 4)
      const indices = new Uint32Array(ni)
      for (let k = 0; k < ni; k++) indices[k] = u32()
      parts.push({ color, material, vertices, indices })
    }
    if (o !== bytes.byteLength) return { ok: false, why: 'the parts file has extra bytes at its end' }
    return { ok: true, parts }
  } catch (e) {
    return { ok: false, why: (e as Error).message }
  }
}

const GLOW = /glow|lava|ember|fire|flame|emissi|neon|spark/i
const METAL = /gold|metal|steel|iron|silver|bronze|brass|copper|chrome/i
const GLOSS = /gem|jewel|crystal|glass|ice|enamel/i
const clamp01 = (x: number) => Math.min(1, Math.max(0, x))

// The material a part is shown with (glTF metallic-roughness).
export function partMaterial(p: Pick<ModelPart, 'color' | 'material'>, i: number): Record<string, unknown> {
  const [r, g, b, a] = p.color.map(clamp01)
  const name = p.material || `part ${i + 1}`
  const glow = GLOW.test(p.material)
  const metal = METAL.test(p.material)
  const gloss = GLOSS.test(p.material)
  const m: Record<string, unknown> = {
    name,
    pbrMetallicRoughness: { baseColorFactor: [r, g, b, a], metallicFactor: metal ? 0.85 : 0, roughnessFactor: metal ? 0.35 : gloss ? 0.2 : 0.75 },
    doubleSided: true
  }
  if (glow) m.emissiveFactor = [r, g, b]
  if (a < 0.999) m.alphaMode = 'BLEND'
  return m
}

const pad4 = (n: number) => (n + 3) & ~3

// The parts as one .glb (null: no part has a triangle).
export function partsToGlb(parts: readonly ModelPart[], name = 'model'): Uint8Array | null {
  const views: { byteOffset: number; byteLength: number; target: number }[] = []
  const accessors: Record<string, unknown>[] = []
  const primitives: Record<string, unknown>[] = []
  const materials: Record<string, unknown>[] = []
  const chunks: Uint8Array[] = []
  let bin = 0
  const add = (data: Uint8Array, target: number): number => {
    views.push({ byteOffset: bin, byteLength: data.byteLength, target })
    chunks.push(data)
    const padded = pad4(data.byteLength)
    if (padded > data.byteLength) chunks.push(new Uint8Array(padded - data.byteLength))
    bin += padded
    return views.length - 1
  }
  parts.forEach((p, i) => {
    const n = Math.floor(p.vertices.length / 6)
    if (!n || p.indices.length < 3) return
    // Only whole triangles whose corners exist.
    const tri: number[] = []
    for (let k = 0; k + 2 < p.indices.length; k += 3) {
      const a = p.indices[k]
      const b = p.indices[k + 1]
      const c = p.indices[k + 2]
      if (a < n && b < n && c < n) tri.push(a, b, c)
    }
    if (!tri.length) return
    const pos = new Float32Array(n * 3)
    const nor = new Float32Array(n * 3)
    const lo = [Infinity, Infinity, Infinity]
    const hi = [-Infinity, -Infinity, -Infinity]
    for (let v = 0; v < n; v++) {
      for (let k = 0; k < 3; k++) {
        const x = p.vertices[v * 6 + k]
        pos[v * 3 + k] = x
        if (x < lo[k]) lo[k] = x
        if (x > hi[k]) hi[k] = x
      }
      let nx = p.vertices[v * 6 + 3]
      let ny = p.vertices[v * 6 + 4]
      let nz = p.vertices[v * 6 + 5]
      const len = Math.hypot(nx, ny, nz)
      if (len > 1e-8) {
        nx /= len
        ny /= len
        nz /= len
      } else {
        nx = 0
        ny = 1
        nz = 0
      }
      nor[v * 3] = nx
      nor[v * 3 + 1] = ny
      nor[v * 3 + 2] = nz
    }
    const idx = new Uint32Array(tri)
    const pv = add(new Uint8Array(pos.buffer), 34962)
    const nv = add(new Uint8Array(nor.buffer), 34962)
    const iv = add(new Uint8Array(idx.buffer), 34963)
    const at = accessors.length
    accessors.push({ bufferView: pv, componentType: 5126, count: n, type: 'VEC3', min: lo, max: hi })
    accessors.push({ bufferView: nv, componentType: 5126, count: n, type: 'VEC3' })
    accessors.push({ bufferView: iv, componentType: 5125, count: idx.length, type: 'SCALAR' })
    materials.push(partMaterial(p, i))
    primitives.push({ attributes: { POSITION: at, NORMAL: at + 1 }, indices: at + 2, material: materials.length - 1, mode: 4 })
  })
  if (!primitives.length) return null
  const json = {
    asset: { version: '2.0', generator: 'Evani.App (a finished Evani.commons column)' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name }],
    meshes: [{ name, primitives }],
    materials,
    accessors,
    bufferViews: views.map((v) => ({ buffer: 0, ...v })),
    buffers: [{ byteLength: bin }]
  }
  let jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const jsonLen = pad4(jsonBytes.byteLength)
  if (jsonLen > jsonBytes.byteLength) {
    const padded = new Uint8Array(jsonLen).fill(0x20)
    padded.set(jsonBytes)
    jsonBytes = padded
  }
  const total = 12 + 8 + jsonLen + 8 + bin
  const out = new Uint8Array(total)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, 0x46546c67, true) // "glTF"
  dv.setUint32(4, 2, true)
  dv.setUint32(8, total, true)
  dv.setUint32(12, jsonLen, true)
  dv.setUint32(16, 0x4e4f534a, true) // "JSON"
  out.set(jsonBytes, 20)
  let o = 20 + jsonLen
  dv.setUint32(o, bin, true)
  dv.setUint32(o + 4, 0x004e4942, true) // "BIN\0"
  o += 8
  for (const c of chunks) {
    out.set(c, o)
    o += c.byteLength
  }
  return out
}
