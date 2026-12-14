#!/usr/bin/env node
// sheet-views.mjs - Evani.TMS, code route: pictures of a code-built object from its reference sheet's own views,
// and the comparison of those pictures with the sheet. Node built-ins only. One run at a time.
//
// render: opens a running Evani.dev live page in a hidden, muted browser with its own profile, shows the object
// alone in the asset view and takes one picture per view of views.json, from the sheet's direction and at the
// sheet's scale (a 5 degree lens from far away: orthographic to within about 2%).
//
//   node sheet-views.mjs render --views views.json --session <session.json> --out <folder> --profile <folder>
//                               [--port 8096] [--stages 2,5] [--chrome <exe>] [--settle-ms 1200]
//
// --stages takes the pictures of several build stages in one run: a stage's pictures are named <view>-stage<N>.png,
// the last stage of views.json ("stages") keeps the plain name <view>.png. Without it: the object as it stands.
//
// compare: lays each picture over its view on the sheet and scores the overlap of the two outlines.
//
//   node sheet-views.mjs compare --views views.json --sheet <sheet.png> --renders <folder> --out <folder> [--stage N]
//
// Per view it writes <view>-compare.png (the sheet's view, the picture, and the two outlines laid over each other:
// sheet only red, object only cyan, both dark) and prints the overlap (shared area / combined area) of the whole
// view and of its four quadrants. The picture's own size sets the scale, so a game that draws smaller than its
// window still compares true.
//
// views.json: { "asset": "storm_lantern", "size": [600, 600], "visible_height_m": 0.6,
//               "stage_param": "kit.<game>.<asset>_stage", "stages": 5,
//               "sheet": { "px_per_m": 1000 }, "lens_deg": 5,
//               "views": [ { "name": "front", "yaw_deg": 0, "pitch_deg": 0, "center_px": [280, 415], "frame_px": [46, 156, 468, 518] } ] }
// yaw 0 looks at the object's front; yaw 90 looks at its left side with the front on the left of the picture;
// pitch 89 looks straight down with the front at the bottom. center_px is the pixel on the sheet where that view's
// centre point (the point the asset view looks at) sits; frame_px ([x, y, width, height]) is the part of the sheet
// that holds only that view's drawing (no label, no frame line). --profile must be a full path to a folder of your own.

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

export const LENS_DEG = 5
/** Camera distance at which `visibleHeightM` metres fill the picture's height through a `fovDeg` lens. */
export const distanceFor = (visibleHeightM, fovDeg = LENS_DEG) => visibleHeightM / (2 * Math.tan((fovDeg * Math.PI) / 360))
/** The lens a spec asks for ("lens_deg", 1 to 30), else the usual one. A narrower lens is closer to orthographic. */
export const lensOf = (spec) => (spec?.lens_deg >= 1 && spec.lens_deg <= 30 ? spec.lens_deg : LENS_DEG)
/** The asset-view command for one view of the sheet: a still camera, the game held, nothing behind the object. */
export function focusParams(spec, view) {
  const lens = lensOf(spec)
  return { asset: spec.asset, yaw_deg: view.yaw_deg ?? 0, pitch_deg: Math.max(-89, Math.min(89, view.pitch_deg ?? 0)), spin_deg_s: 0, fov_deg: lens, distance: distanceFor(spec.visible_height_m, lens), paused: true, backdrop: view.backdrop === true }
}
/** views.json, checked: plain errors a helper can act on. `forCompare`: the sheet's numbers are needed too. */
export function checkSpec(spec, forCompare = false) {
  const problems = []
  if (!spec || typeof spec !== 'object') return ['views.json is not an object']
  if (typeof spec.asset !== 'string' || !spec.asset) problems.push('"asset" (the object\'s asset-view id) is missing')
  if (!Array.isArray(spec.size) || spec.size.length !== 2 || spec.size.some((n) => !Number.isInteger(n) || n < 64 || n > 4096)) problems.push('"size" must be [width, height] in whole pixels, 64 to 4096')
  if (!(spec.visible_height_m > 0)) problems.push('"visible_height_m" (metres that fill the picture\'s height) must be above 0')
  if (!Array.isArray(spec.views) || !spec.views.length) problems.push('"views" needs at least one view')
  for (const v of spec.views ?? []) if (!/^[a-z0-9][a-z0-9-]*$/.test(String(v?.name ?? ''))) problems.push(`a view's "name" must be lower-case letters, digits and dashes (got ${JSON.stringify(v?.name)})`)
  if (forCompare) {
    if (!(spec.sheet?.px_per_m > 0)) problems.push('"sheet.px_per_m" (the sheet\'s scale, pixels per metre) must be above 0')
    const numbers = (a, n) => Array.isArray(a) && a.length === n && a.every((x) => Number.isFinite(x))
    for (const v of spec.views ?? []) {
      if (!numbers(v?.center_px, 2)) problems.push(`view "${v?.name}": "center_px" ([x, y] on the sheet) is missing`)
      if (v?.frame_px !== undefined && !(numbers(v.frame_px, 4) && v.frame_px[2] > 0 && v.frame_px[3] > 0)) problems.push(`view "${v?.name}": "frame_px" must be [x, y, width, height]`)
    }
  }
  return problems
}
/** The picture file of one view at one build stage (the last stage, or none, keeps the plain name). */
export const pictureName = (view, stage, lastStage) => `${view}${stage && Number(stage) !== Number(lastStage) ? `-stage${Number(stage)}` : ''}.png`
/** --stages "2,5" as whole numbers, in order, without repeats ([] when not given). */
export const stageList = (text) => [...new Set(String(text ?? '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0))]

// ---- PNG: a small reader and writer (8 bits a channel, not interlaced), enough for screenshots and captures ----

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 } return t })()
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }

/** A PNG as { width, height, data }: data is RGBA, 4 bytes a pixel. */
export function readPng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG file')
  let at = 8, width = 0, height = 0, depth = 0, type = 0, interlace = 0, palette = null, alpha = null
  const idat = []
  while (at + 8 <= buf.length) {
    const len = buf.readUInt32BE(at), name = buf.toString('latin1', at + 4, at + 8), body = buf.subarray(at + 8, at + 8 + len)
    if (name === 'IHDR') { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]; type = body[9]; interlace = body[12] }
    else if (name === 'PLTE') palette = body
    else if (name === 'tRNS') alpha = body
    else if (name === 'IDAT') idat.push(body)
    else if (name === 'IEND') break
    at += 12 + len
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type]
  if (!channels || depth !== 8 || interlace) throw new Error('this PNG is not a plain 8-bit picture (save it again as an ordinary PNG)')
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const px = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[y * stride + x - channels] : 0
      const b = y ? px[(y - 1) * stride + x] : 0
      const c = y && x >= channels ? px[(y - 1) * stride + x - channels] : 0
      let v = line[x]
      if (filter === 1) v += a
      else if (filter === 2) v += b
      else if (filter === 3) v += (a + b) >> 1
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
      px[y * stride + x] = v & 0xff
    }
  }
  const data = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const s = i * channels, d = i * 4
    if (type === 2 || type === 6) { data[d] = px[s]; data[d + 1] = px[s + 1]; data[d + 2] = px[s + 2]; data[d + 3] = type === 6 ? px[s + 3] : 255 }
    else if (type === 0 || type === 4) { data[d] = data[d + 1] = data[d + 2] = px[s]; data[d + 3] = type === 4 ? px[s + 1] : 255 }
    else { const p = px[s] * 3; data[d] = palette[p]; data[d + 1] = palette[p + 1]; data[d + 2] = palette[p + 2]; data[d + 3] = alpha && px[s] < alpha.length ? alpha[px[s]] : 255 }
  }
  return { width, height, data }
}

/** { width, height, data: RGBA } as a PNG file's bytes. */
export function writePng({ width, height, data }) {
  const raw = Buffer.alloc(height * (width * 4 + 1))
  for (let y = 0; y < height; y++) Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1)
  const chunk = (name, body) => { const out = Buffer.alloc(12 + body.length); out.writeUInt32BE(body.length, 0); out.write(name, 4, 'latin1'); body.copy(out, 8); out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length); return out }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 6
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

// ---- The comparison ----

/** The object's outline in a picture taken in the asset view: every pixel that is not the plain backdrop (the corners' colour). */
export function objectMask(img, tolerance = 26) {
  const at = (x, y) => (y * img.width + x) * 4
  const corners = [at(1, 1), at(img.width - 2, 1), at(1, img.height - 2), at(img.width - 2, img.height - 2)]
  const bg = [0, 1, 2].map((c) => corners.map((i) => img.data[i + c]).sort((a, b) => a - b)[1])
  const mask = new Uint8Array(img.width * img.height)
  for (let i = 0; i < mask.length; i++) {
    const d = i * 4
    if (Math.max(Math.abs(img.data[d] - bg[0]), Math.abs(img.data[d + 1] - bg[1]), Math.abs(img.data[d + 2] - bg[2])) > tolerance) mask[i] = 1
  }
  return mask
}

/**
 * The sheet's drawing of one view, brought to the picture's size and place: for every pixel of a `width` x `height`
 * picture that shows `visibleHeightM` metres top to bottom, whether the sheet has ink there (anything but its white
 * paper), reading only inside the view's frame. Returns { mask, crop } (crop: that part of the sheet, RGBA).
 */
export function sheetMask(sheet, view, sheetPxPerM, width, height, visibleHeightM) {
  const perPixel = sheetPxPerM / (height / visibleHeightM) // sheet pixels for one picture pixel
  const [cx, cy] = view.center_px
  const [fx, fy, fw, fh] = view.frame_px ?? [0, 0, sheet.width, sheet.height]
  const mask = new Uint8Array(width * height)
  const crop = Buffer.alloc(width * height * 4, 255)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = Math.round(cx + (x + 0.5 - width / 2) * perPixel - 0.5), sy = Math.round(cy + (y + 0.5 - height / 2) * perPixel - 0.5)
      if (sx < fx || sy < fy || sx >= fx + fw || sy >= fy + fh || sx < 0 || sy < 0 || sx >= sheet.width || sy >= sheet.height) continue
      const s = (sy * sheet.width + sx) * 4, d = (y * width + x) * 4
      sheet.data.copy(crop, d, s, s + 4)
      if (Math.min(sheet.data[s], sheet.data[s + 1], sheet.data[s + 2]) < 236) mask[y * width + x] = 1
    }
  }
  return { mask, crop }
}

/** Overlap of two outlines: shared area / combined area, for the whole view and the four quadrants of their joint box. */
export function overlap(a, b, width, height) {
  let x0 = width, y0 = height, x1 = -1, y1 = -1
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (a[y * width + x] || b[y * width + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
  if (x1 < 0) return { whole: null, quadrants: {}, box: null }
  const mx = (x0 + x1 + 1) / 2, my = (y0 + y1 + 1) / 2
  const tally = { whole: [0, 0], 'upper-left': [0, 0], 'upper-right': [0, 0], 'lower-left': [0, 0], 'lower-right': [0, 0] }
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x
      if (!a[i] && !b[i]) continue
      const q = `${y < my ? 'upper' : 'lower'}-${x < mx ? 'left' : 'right'}`
      tally.whole[1]++; tally[q][1]++
      if (a[i] && b[i]) { tally.whole[0]++; tally[q][0]++ }
    }
  }
  const score = ([both, either]) => (either ? Math.round((both / either) * 1000) / 1000 : null)
  const { whole, ...quadrants } = tally
  return { whole: score(whole), quadrants: Object.fromEntries(Object.entries(quadrants).map(([k, v]) => [k, score(v)])), box: [x0, y0, x1 - x0 + 1, y1 - y0 + 1] }
}

/** The side-by-side picture: the sheet's view, the object's picture, the two outlines over each other. */
export function compareSheet(crop, picture, sheetOutline, objectOutline, width, height) {
  const out = Buffer.alloc(width * 3 * height * 4, 255)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x, s = i * 4
      crop.copy(out, (y * width * 3 + x) * 4, s, s + 4)
      picture.data.copy(out, (y * width * 3 + width + x) * 4, s, s + 4)
      const colour = sheetOutline[i] && objectOutline[i] ? [52, 58, 70] : sheetOutline[i] ? [226, 62, 52] : objectOutline[i] ? [0, 174, 214] : [255, 255, 255]
      const d = (y * width * 3 + width * 2 + x) * 4
      out[d] = colour[0]; out[d + 1] = colour[1]; out[d + 2] = colour[2]; out[d + 3] = 255
    }
  }
  return { width: width * 3, height, data: out }
}

function compare(args) {
  const spec = JSON.parse(fs.readFileSync(args.views, 'utf8'))
  const problems = checkSpec(spec, true)
  if (problems.length) throw new Error(problems.join('; '))
  for (const need of ['sheet', 'renders', 'out']) if (!args[need]) throw new Error(`--${need} is required`)
  const sheet = readPng(fs.readFileSync(args.sheet))
  fs.mkdirSync(args.out, { recursive: true })
  const results = []
  for (const view of spec.views) {
    const name = pictureName(view.name, args.stage, spec.stages)
    const file = path.join(args.renders, name)
    if (!fs.existsSync(file)) throw new Error(`no picture for view "${view.name}" (${file}); run render first`)
    const picture = readPng(fs.readFileSync(file))
    const { mask, crop } = sheetMask(sheet, view, spec.sheet.px_per_m, picture.width, picture.height, spec.visible_height_m)
    const object = objectMask(picture)
    const score = overlap(mask, object, picture.width, picture.height)
    const outFile = path.join(args.out, name.replace(/\.png$/, '-compare.png'))
    fs.writeFileSync(outFile, writePng(compareSheet(crop, picture, mask, object, picture.width, picture.height)))
    results.push({ view: view.name, picture: file, size: [picture.width, picture.height], picture_px_per_m: picture.height / spec.visible_height_m, overlap: score.whole, quadrants: score.quadrants, compare: outFile })
  }
  const worst = [...results].sort((a, b) => (a.overlap ?? 0) - (b.overlap ?? 0))[0]
  const summary = { asset: spec.asset, ...(args.stage ? { stage: Number(args.stage) } : {}), gate: 0.95, worst_view: worst?.view ?? null, views: results }
  fs.writeFileSync(path.join(args.out, `compare${args.stage && Number(args.stage) !== Number(spec.stages) ? `-stage${Number(args.stage)}` : ''}.json`), JSON.stringify(summary, null, 1))
  console.log(JSON.stringify(summary, null, 1))
}

// ---- The pictures ----

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// The page must never take the real pointer or keyboard in a hidden run.
const STUBS = `(() => { const noop = () => Promise.resolve();
  try { Element.prototype.requestPointerLock = noop } catch (e) {}
  try { Element.prototype.requestFullscreen = noop } catch (e) {}
  try { if (navigator.keyboard) navigator.keyboard.lock = noop } catch (e) {} })();`

function findChrome(explicit) {
  const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
  const list = [explicit, process.env.EVANI_CHROME, ...bases.map((b) => path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe')), ...bases.map((b) => path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe')), '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
  return list.find((c) => c && fs.existsSync(c))
}

async function render(args) {
  const spec = JSON.parse(fs.readFileSync(args.views, 'utf8'))
  const problems = checkSpec(spec)
  if (problems.length) throw new Error(problems.join('; '))
  for (const need of ['session', 'out', 'profile']) if (!args[need]) throw new Error(`--${need} is required`)
  if (!path.isAbsolute(args.profile)) throw new Error('--profile must be a full path (a relative one makes the browser show an error box)')
  const stages = stageList(args.stages ?? args.stage)
  if (stages.length && !spec.stage_param) throw new Error('--stages needs "stage_param" in views.json (the object\'s build-stage setting)')
  const port = Number(args.port ?? 8096)
  const token = JSON.parse(fs.readFileSync(args.session, 'utf8')).token
  const chromePath = findChrome(args.chrome)
  if (!chromePath) throw new Error('no Chrome or Edge found; pass --chrome <exe>')
  fs.mkdirSync(args.out, { recursive: true })
  fs.mkdirSync(args.profile, { recursive: true })
  // A profile used before still holds the last run's port file: the new browser must write its own.
  fs.rmSync(path.join(args.profile, 'DevToolsActivePort'), { force: true })
  const [w, h] = spec.size
  let n = 0
  const cmd = async (name, params, note) => {
    const r = await fetch(`http://127.0.0.1:${port}/live/v1/cmd`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ type: 'cmd', v: 1, id: `sv-${Date.now().toString(36)}-${++n}`, cmd: name, params, ...(note ? { note } : {}) }), signal: AbortSignal.timeout(120000) })
    const v = await r.json()
    if (!v.ok) throw new Error(`${name}: ${v.error?.code}: ${v.error?.message}`)
    return v.result
  }
  // Hidden, muted, on the graphics card, with its own profile.
  const chrome = spawn(chromePath, ['--headless=new', '--mute-audio', `--user-data-dir=${args.profile}`, '--remote-debugging-port=0', '--no-first-run', '--enable-gpu', '--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', `--window-size=${w},${h}`, 'about:blank'], { stdio: 'ignore', windowsHide: true })
  const taken = []
  try {
    const portFile = path.join(args.profile, 'DevToolsActivePort')
    for (let i = 0; !fs.existsSync(portFile); i++) { if (i > 100) throw new Error('the hidden browser did not start'); await sleep(200) }
    const [dport, dpath] = fs.readFileSync(portFile, 'utf8').trim().split('\n')
    const ws = new WebSocket(`ws://127.0.0.1:${dport}${dpath}`)
    await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', () => rej(new Error('cannot reach the hidden browser')), { once: true }) })
    let id = 0
    const pending = new Map()
    ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result) } })
    const send = (method, params = {}, sessionId) => new Promise((res, rej) => { pending.set(++id, { res, rej }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) })
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    await send('Page.enable', {}, sessionId)
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }, sessionId)
    await send('Page.addScriptToEvaluateOnNewDocument', { source: STUBS }, sessionId)
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?live=1&focus=${encodeURIComponent(spec.asset)}` }, sessionId)
    for (let i = 0; ; i++) {
      const st = await fetch(`http://127.0.0.1:${port}/live/status`).then((r) => r.json()).catch(() => null)
      if (st?.engine_connected) break
      if (i > 240) throw new Error('the game page did not connect to the live server')
      await sleep(500)
    }
    await sleep(2500)
    const listed = await cmd('asset.list', { query: spec.asset })
    if (!listed.assets?.some((a) => a.id === spec.asset)) throw new Error(`the game does not list an asset "${spec.asset}" (asset view)`)
    const settle = Number(args['settle-ms'] ?? 1200)
    for (const stage of stages.length ? stages : [null]) {
      if (stage !== null) await cmd('param.set', { values: { [spec.stage_param]: stage } }, `review pictures of build stage ${stage}`)
      for (const view of spec.views) {
        await cmd('focus.set', focusParams(spec, view))
        await sleep(settle)
        const r = await cmd('capture.frame', {})
        const file = path.join(args.out, pictureName(view.name, stage, spec.stages))
        fs.writeFileSync(file, Buffer.from(r.png_base64, 'base64'))
        taken.push({ view: view.name, ...(stage !== null ? { stage } : {}), file, width: r.width ?? null, height: r.height ?? null })
      }
    }
    if (stages.length && spec.stages) await cmd('param.set', { values: { [spec.stage_param]: Number(spec.stages) } }, 'back to the whole object')
    await cmd('focus.clear', {})
    ws.close()
  } finally {
    // Only the browser this run started, by its PID.
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    else try { process.kill(chrome.pid) } catch {}
  }
  console.log(JSON.stringify({ asset: spec.asset, lens_deg: lensOf(spec), distance_m: distanceFor(spec.visible_height_m, lensOf(spec)), pictures: taken }, null, 1))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2)
  const args = {}
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) args[rest[i].slice(2)] = rest[++i]
  const run = command === 'render' ? render : command === 'compare' ? async (a) => compare(a) : null
  if (!run || !args.views) {
    console.error('usage: node sheet-views.mjs render --views views.json --session <session.json> --out <folder> --profile <full path> [--port 8096] [--stages 2,5]\n       node sheet-views.mjs compare --views views.json --sheet <sheet.png> --renders <folder> --out <folder> [--stage N]')
    process.exit(2)
  }
  run(args).catch((e) => { console.error(`sheet-views: ${e.message}`); process.exit(1) })
}
