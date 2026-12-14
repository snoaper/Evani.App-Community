// The two RTX acceleration tools for Blender Cycles renders (src/shared/rtxRender.ts decides; the owner's
// rule: the Evani Bible, SAFE-27). Evani.App writes them into <data folder>/tools/ (src/main/rtxRenderNow.ts,
// rewritten only when they differ), next to run-low.mjs, so every project's helpers can use them:
//   evani_cycles_device.py   the render side, inside Blender: puts Cycles on OptiX (else CUDA, else the CPU)
//                            with only the NVIDIA RTX card(s) enabled, when Evani.App's environment says RTX
//                            acceleration is on; otherwise it changes nothing.
//   evani-cycles-render.mjs  the outside: runs one Blender render with that script, tries the next device in
//                            the order after a failed attempt (see SAFE-27), and writes one timing line per
//                            attempt to Evani.App's logs.
// No imports; plain text (no backticks or template placeholders inside). tests/rtxRender.test.mjs runs both.

export const CYCLES_DEVICE_SCRIPT_NAME = 'evani_cycles_device.py'
export const CYCLES_RUNNER_NAME = 'evani-cycles-render.mjs'

export const CYCLES_DEVICE_SCRIPT = String.raw`# Evani.App's Blender Cycles device script (RTX acceleration, Settings > Computer & browser > Speed).
# Before a render:        blender -b scene.blend --python evani_cycles_device.py -f 1
# Inside a running Blender: exec(open(r"<this file>").read())
# (evani-cycles-render.mjs adds it for you and falls back to CUDA, then the CPU, if an attempt fails.)
#
# When RTX acceleration is on and this PC has an NVIDIA RTX card, Evani.App's environment says so
# (EVANI_RTX=auto, EVANI_CYCLES_ORDER=OPTIX,CUDA,CPU, EVANI_RTX_CARDS=<card names>): Cycles then renders on
# OptiX, else CUDA, else the CPU, with only those NVIDIA cards enabled (never another vendor's card or the
# CPU alongside). Otherwise, or in Blender older than 4.4, it changes nothing at all.
# It never changes samples, seeds, resolution, the engine or the file; EEVEE and Workbench never use OptiX.
# The denoiser: OptiX's own when the device is OptiX and the scene denoises its final render;
# OpenImageDenoise when a scene asked for OptiX's denoiser on another device.
import bpy, json, os, time


def _env(k):
    return (os.environ.get(k) or "").strip()


_KINDS = ("OPTIX", "CUDA", "CPU")
_ORDER = [d for d in _env("EVANI_CYCLES_ORDER").split(",") if d in _KINDS]
_ON = _env("EVANI_RTX") == "auto" and bool(_ORDER)
_FORCED = _env("EVANI_CYCLES_DEVICE")
_CARDS = [c.strip().lower() for c in _env("EVANI_RTX_CARDS").split("|") if c.strip()]
_RUNNER = _env("EVANI_CYCLES_RUNNER") == "1"
_LOG = _env("EVANI_RENDER_LOG")
_VERSION = ".".join(str(x) for x in bpy.app.version)
_STATE = {"device": "unchanged", "asked": None, "why": None, "card": None, "started": None}


def _short(n):
    n = (n or "").lower().strip()
    return n[7:] if n.startswith("nvidia ") else n


def _wanted(name):
    if not _CARDS:
        return True
    s = _short(name)
    return any(_short(c) in s or s in _short(c) for c in _CARDS)


def _enable(kind):
    """Enable only the NVIDIA devices of this kind that Evani.App named; their names, or [] when there are none."""
    prefs = bpy.context.preferences.addons["cycles"].preferences
    try:
        prefs.compute_device_type = kind
    except Exception:
        return []
    try:
        prefs.refresh_devices()
    except Exception:
        try:
            prefs.get_devices()
        except Exception:
            return []
    names = []
    for d in prefs.devices:
        use = d.type == kind and _wanted(d.name)
        d.use = use
        if use:
            names.append(d.name)
    return names


def _apply_scenes():
    dev = _STATE["device"]
    if dev == "unchanged":
        return
    for sc in bpy.data.scenes:
        cy = getattr(sc, "cycles", None)
        if cy is None:
            continue
        cy.device = "CPU" if dev == "CPU" else "GPU"
        try:
            if cy.use_denoising:
                if dev == "OPTIX" and cy.denoiser != "OPTIX":
                    cy.denoiser = "OPTIX"
                elif dev != "OPTIX" and cy.denoiser == "OPTIX":
                    cy.denoiser = "OPENIMAGEDENOISE"
        except Exception:
            pass


def _setup():
    if not _ON:
        _STATE["why"] = "RTX acceleration is off or there is no RTX card"
        return
    if bpy.app.version < (4, 4, 0):
        _STATE["why"] = "Blender older than 4.4"
        return
    order = _ORDER[_ORDER.index(_FORCED):] if _FORCED in _ORDER else _ORDER
    _STATE["asked"] = order[0]
    for kind in order:
        if kind == "CPU":
            _STATE["device"] = "CPU"
            break
        names = _enable(kind)
        if names:
            _STATE["device"] = kind
            _STATE["card"] = names[0]
            break
        _STATE["why"] = "no " + kind + " device found"
    _apply_scenes()


def _write(scene, ok, reason=None):
    # Under the runner, it writes the line (it knows the attempt and why it fell back).
    if _RUNNER or not _LOG or _STATE["started"] is None:
        return
    try:
        if scene is not None and scene.render.engine != "CYCLES":
            return
        line = {
            "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "source": "blender",
            "device": _STATE["device"],
            "seconds": round(time.time() - _STATE["started"], 2),
            "ok": bool(ok),
            "attempt": 1,
            "blender": _VERSION,
        }
        if _STATE["asked"] and _STATE["asked"] != _STATE["device"]:
            line["asked"] = _STATE["asked"]
        if reason or (_STATE["why"] and _STATE["device"] != _STATE["asked"]):
            line["reason"] = reason or _STATE["why"]
        if _STATE["card"]:
            line["card"] = _STATE["card"]
        os.makedirs(os.path.dirname(_LOG), exist_ok=True)
        with open(_LOG, "a", encoding="utf-8") as f:
            f.write(json.dumps(line) + "\n")
    except Exception:
        pass
    _STATE["started"] = None


@bpy.app.handlers.persistent
def _evani_cycles_load_post(*_):
    _apply_scenes()


@bpy.app.handlers.persistent
def _evani_cycles_render_init(*_):
    _STATE["started"] = time.time()


@bpy.app.handlers.persistent
def _evani_cycles_render_complete(scene=None, *_):
    _write(scene, True)


@bpy.app.handlers.persistent
def _evani_cycles_render_cancel(scene=None, *_):
    _write(scene, False, "cancelled")


def _hook(handlers, fn):
    for old in [h for h in handlers if getattr(h, "__name__", "") == fn.__name__]:
        handlers.remove(old)
    handlers.append(fn)


try:
    _setup()
except Exception as e:
    _STATE["device"] = "unchanged"
    _STATE["why"] = "device script error: " + type(e).__name__
try:
    _hook(bpy.app.handlers.load_post, _evani_cycles_load_post)
    _hook(bpy.app.handlers.render_init, _evani_cycles_render_init)
    _hook(bpy.app.handlers.render_complete, _evani_cycles_render_complete)
    _hook(bpy.app.handlers.render_cancel, _evani_cycles_render_cancel)
except Exception:
    pass
print("EVANI_CYCLES " + json.dumps({"device": _STATE["device"], "asked": _STATE["asked"], "why": _STATE["why"], "card": _STATE["card"], "blender": _VERSION}), flush=True)
`

export const CYCLES_RUNNER = String.raw`#!/usr/bin/env node
// evani-cycles-render: one Blender Cycles render with RTX acceleration and a safe fallback (Evani.App).
// The same from Git Bash, PowerShell and cmd:
//
//   node evani-cycles-render.mjs [--timeout <seconds>] [--label <a few words>] <blender.exe> [blender args...]
//
// With RTX acceleration on and an NVIDIA RTX card (Evani.App sets EVANI_RTX=auto and EVANI_CYCLES_ORDER),
// it adds the device script next to it (evani_cycles_device.py) before your first --python or render
// argument and runs Blender on OptiX. When an attempt fails (an OptiX start-up error, a GPU error, a crash
// or the time limit) it runs once more on CUDA, then on the CPU; a GPU out of memory goes straight to the
// CPU. Otherwise it runs your command once, unchanged. Blender always runs in the background (-b), hidden,
// at below-normal priority; a timed-out attempt is ended by its process ID. Each attempt leaves one line in
// EVANI_RENDER_LOG (device, seconds, why it fell back; no paths, no secrets). Exit code: the last attempt's.
// Default time limit: 1800 seconds per GPU attempt, four times that for a CPU attempt after a GPU one;
// --timeout 0 means none.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const KINDS = ['OPTIX', 'CUDA', 'CPU']
export const DEVICE_SCRIPT = 'evani_cycles_device.py'
export const OOM = /out of memory|CUDA_ERROR_OUT_OF_MEMORY|OPTIX_ERROR_OUT_OF_MEMORY|System is out of GPU (and shared host )?memory/i
export const OPTIX_START = /Error initializing RTX library|OptiX (initialization|init) failed|Failed to (create|initialize) OptiX|OPTIX_ERROR_[A-Z_]+|OptiX is not supported|No compatible GPUs found/i
export const GPU_ERROR = /CUDA error|CUDA_ERROR_[A-Z_]+|Failed to create CUDA context|illegal (memory )?address|kernel (launch|compilation) failed|GPU device error/i
// The render's own errors, the same on every device (a picture it can't save, a file it can't read, a script
// error): no fallback, it fails as it always did.
export const OWN_ERROR = /OpenImageIO write failed|Could not open file|Cannot read file|Unable to open|File not found|Traceback \(most recent call last\)/i
// Blender can exit 0 after a failed GPU render; then only its own "Error:" line about the device counts.
const GPU_ERROR_LINE = /^\s*Error:?.*(CUDA|OptiX|GPU|device|kernel)/im
const CPU_FACTOR = 4
const TAIL = 256 * 1024
const LOG_MAX = 2 * 1024 * 1024

// 'optix-start' | 'gpu-out-of-memory' | 'gpu-error' | 'timeout' | 'crash' | 'render-error', or null when the
// attempt worked.
export function classify(r) {
  if (r.timedOut) return 'timeout'
  const out = String(r.output || '')
  if (OOM.test(out)) return 'gpu-out-of-memory'
  if (OPTIX_START.test(out)) return 'optix-start'
  if (r.code !== 0) return GPU_ERROR.test(out) ? 'gpu-error' : OWN_ERROR.test(out) ? 'render-error' : 'crash'
  return GPU_ERROR_LINE.test(out) ? 'gpu-error' : null
}

// After 'current' failed: OPTIX, then CUDA, then CPU; a GPU out of memory straight to the CPU; nothing
// after the CPU, after the render's own error, or after a render the device script left unchanged.
export function nextDevice(order, current, failure) {
  if (current === 'CPU' || !order.includes(current) || failure === 'render-error') return null
  if (failure === 'gpu-out-of-memory') return order.includes('CPU') ? 'CPU' : null
  const i = order.indexOf(current)
  return i + 1 < order.length ? order[i + 1] : null
}

export function orderFromEnv(env) {
  if ((env.EVANI_RTX || '').trim() !== 'auto') return []
  return String(env.EVANI_CYCLES_ORDER || '').split(',').map((s) => s.trim()).filter((d, i, a) => KINDS.includes(d) && a.indexOf(d) === i)
}

// The device script goes before the first --python / render argument (and before "--", where the
// script's own arguments start), so it runs after the .blend file loads and before anything renders.
const SCRIPT_BEFORE = new Set(['--python', '-P', '--python-expr', '--python-text', '--python-console', '-f', '--render-frame', '-a', '--render-anim', '--'])
export function withDeviceScript(args, py) {
  const i = args.findIndex((a) => SCRIPT_BEFORE.has(a))
  const at = i < 0 ? args.length : i
  return [...args.slice(0, at), '--python', py, ...args.slice(at)]
}

export const inBackground = (args) => (args.includes('-b') || args.includes('--background') ? args : ['-b', ...args])

// The device script's last "EVANI_CYCLES {...}" line: the device Blender really used.
export function markerOf(output) {
  let found = null
  for (const line of String(output || '').split(/\r?\n/)) {
    const m = /^EVANI_CYCLES (\{.*\})\s*$/.exec(line)
    if (!m) continue
    try {
      const v = JSON.parse(m[1])
      if (v && typeof v === 'object') found = v
    } catch {}
  }
  return found
}

export function attemptTimeout(baseMs, device, attempt) {
  if (!(baseMs > 0)) return 0
  return device === 'CPU' && attempt > 1 ? baseMs * CPU_FACTOR : baseMs
}

// A short safe label: no paths, no drive letters, nothing that looks like a key or token.
export function safeLabel(s) {
  if (typeof s !== 'string') return ''
  return s
    .replace(/[A-Za-z]:[\\/]\S*|\S*[\\/]\S*/g, '')
    .replace(/[A-Za-z0-9_\-+=]{24,}/g, '…')
    .replace(/[^\w .,()#-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
}

const cleanName = (s, max) => (typeof s === 'string' ? s.replace(/[\r\n\t|"\\]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '')

// One JSON line: at, source, device, seconds, ok, attempt, and when there: asked, fallbackFrom, reason,
// card, blender, label. Never a path, an argument, an environment value or a key.
export function timingLine(t) {
  const out = {
    at: t.at,
    source: t.source || 'runner',
    device: KINDS.includes(t.device) ? t.device : 'unchanged',
    seconds: Math.round(Math.max(0, Number(t.seconds) || 0) * 100) / 100,
    ok: !!t.ok,
    attempt: Math.max(1, Math.round(Number(t.attempt) || 1))
  }
  if (KINDS.includes(t.asked) && t.asked !== out.device) out.asked = t.asked
  if (KINDS.includes(t.fallbackFrom)) out.fallbackFrom = t.fallbackFrom
  if (t.reason) out.reason = safeLabel(String(t.reason))
  if (t.card) out.card = cleanName(t.card, 80)
  if (typeof t.blender === 'string' && /^[\d.]+$/.test(t.blender)) out.blender = t.blender
  const label = safeLabel(t.label)
  if (label) out.label = label
  return JSON.stringify(out)
}

function writeLog(file, line) {
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    try {
      if (fs.statSync(file).size > LOG_MAX) fs.renameSync(file, file + '.1')
    } catch {}
    fs.appendFileSync(file, line + '\n')
  } catch {}
}

function lower(pid) {
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {}
}

// Ends Blender and what it started, by its process ID only. This tool has no imports, so it keeps Evani.App's
// killTree time limit itself (taskkill can hang for good): 8 seconds, then the taskkill is ended too. When
// taskkill did not finish the job in time, Blender itself is still ended (that never hangs), so a render never
// runs on past its limit.
export const STOP_TIMEOUT_MS = 8000

function stopTree(child) {
  if (!child.pid) return
  if (process.platform === 'win32') {
    let ok = false
    try {
      const r = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: STOP_TIMEOUT_MS, killSignal: 'SIGKILL' })
      ok = r.status === 0
    } catch {}
    if (!ok) {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  } else {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

export function runOnce(file, args, env, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    let tail = ''
    let timedOut = false
    let child
    const keep = (d, to) => {
      to.write(d)
      tail = (tail + d.toString()).slice(-TAIL)
    }
    try {
      child = spawn(file, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: 127, output: String(e && e.message), seconds: 0, startFailed: true })
      return
    }
    lower(child.pid)
    child.stdout.on('data', (d) => keep(d, process.stdout))
    child.stderr.on('data', (d) => keep(d, process.stderr))
    const timer = timeoutMs > 0 ? setTimeout(() => ((timedOut = true), stopTree(child)), timeoutMs) : null
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      resolve({ code: 127, output: String(e && e.message), seconds: (Date.now() - t0) / 1000, startFailed: true })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code: code === null ? 1 : code, timedOut, output: tail, seconds: (Date.now() - t0) / 1000 })
    })
  })
}

function parseArgs(argv) {
  const o = { timeoutMs: 1800 * 1000, label: '', blender: '', args: [] }
  let i = 0
  for (; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--timeout' && i + 1 < argv.length) o.timeoutMs = Math.max(0, Number(argv[++i]) || 0) * 1000
    else if (a === '--label' && i + 1 < argv.length) o.label = argv[++i]
    else if (a === '--') {
      i++
      break
    } else break
  }
  o.blender = argv[i] || ''
  o.args = argv.slice(i + 1)
  return o
}

export async function main(argv, env = process.env, run = runOnce, now = () => new Date().toISOString()) {
  const o = parseArgs(argv)
  if (!o.blender) {
    process.stderr.write('usage: node evani-cycles-render.mjs [--timeout <seconds>] [--label <words>] <blender.exe> [blender args...]\n')
    return 2
  }
  lower(0)
  const log = (env.EVANI_RENDER_LOG || '').trim()
  const order = orderFromEnv(env)
  const base = inBackground(o.args)
  if (!order.length) {
    const r = await run(o.blender, base, env, o.timeoutMs)
    writeLog(log, timingLine({ at: now(), source: 'runner', device: 'unchanged', seconds: r.seconds, ok: !classify(r), attempt: 1, reason: classify(r) || undefined, label: o.label }))
    return r.code
  }
  const py = path.join(path.dirname(fileURLToPath(import.meta.url)), DEVICE_SCRIPT)
  const args = withDeviceScript(base, py)
  let device = order[0]
  let attempt = 1
  let from = undefined
  let why = undefined
  for (;;) {
    const r = await run(o.blender, args, { ...env, EVANI_CYCLES_DEVICE: device, EVANI_CYCLES_RUNNER: '1' }, attemptTimeout(o.timeoutMs, device, attempt))
    const mark = markerOf(r.output)
    const used = mark && (KINDS.includes(mark.device) || mark.device === 'unchanged') ? mark.device : device
    const fail = r.startFailed ? 'crash' : classify(r)
    writeLog(log, timingLine({
      at: now(), source: 'runner', device: used, seconds: r.seconds, ok: !fail, attempt, asked: device,
      fallbackFrom: from, reason: fail || why || (mark && used !== device ? mark.why : undefined),
      card: mark && mark.card, blender: mark && mark.blender, label: o.label
    }))
    if (!fail) return 0
    const next = r.startFailed ? null : nextDevice(order, used, fail)
    if (!next) return r.code || 1
    process.stderr.write('evani-cycles-render: the ' + used + ' attempt failed (' + fail + '); trying ' + next + '\n')
    from = used
    why = fail
    device = next
    attempt++
  }
}

const self = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
if (import.meta.url === self) main(process.argv.slice(2)).then((code) => process.exit(code))
`
