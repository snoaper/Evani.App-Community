// The graphics card for rendering, with bounded load (owner, 2026-11-03: "The GPU is for rendering... don't overdo the
// GPU usage so it freezes up the whole computer, but I never said do not use it"; the rule is SAFE-17 in
// src/shared/bible/safety.ts). One home for:
//   - the start-up options a hidden test browser gets to draw on the graphics card, and the CPU fallback options used
//     only when no card works (headless Chrome and Edge already use the card for WebGL; measured 3 Nov: headless=new
//     drew on the RTX 4060 Ti, --disable-gpu on Microsoft's Basic Render Driver);
//   - telling a command or a running program that renders on the graphics card from one forced onto the CPU, so the
//     computer queue runs at most GPU_JOB_LIMIT heavy graphics-card jobs at once (src/main/computerQueueCore.ts).
// Pure: no Electron, no node (tests/gpuBrowserFlags.test.mjs).

/** Add to a hidden test browser that renders: WebGL and WebGPU on the graphics card (Chrome falls back to its CPU drawing by itself when the card is unusable). */
export const HEADLESS_GPU_FLAGS: readonly string[] = ['--enable-gpu', '--enable-unsafe-webgpu']

/** Only when the graphics card is unusable (no adapter, the GPU process keeps crashing, blocklisted) or the owner chose Never. */
export const HEADLESS_CPU_FLAGS: readonly string[] = ['--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader']

// ---- Inside Codex's Windows sandbox (MXC), Chrome's own sandbox can't start ----
// 3 Dec 2026 (Evani.Dev columns 215 and 217): an Evani.commons Designer on a ChatGPT model runs its commands in Codex's
// MXC sandbox (an app container, src/main/codexSandboxCore.ts). There every Chrome, Chrome for Testing and Edge start
// with its own sandbox ends at once (exit 0xFFFF7001; Crashpad's pipe fails first), so headless captures stalled.
// Measured that day in the same sandbox: with --no-sandbox the browser starts, its debugging port and pipe answer,
// Page.enable and a screenshot work. The app container still confines the browser and everything it starts.
// Evani.App marks such commands with EVANI_SANDBOX=mxc (codexMxcArgs); an older start is known by its app-container
// LOCALAPPDATA (...\Packages\<container>\AC).

/** Add to a hidden browser started inside Codex's Windows sandbox (insideCodexSandbox). */
export const CODEX_SANDBOX_BROWSER_FLAGS: readonly string[] = ['--no-sandbox']

/** True when this program runs inside Codex's Windows sandbox (MXC), where Chrome's own sandbox can't start. */
export function insideCodexSandbox(env: Record<string, string | undefined>): boolean {
  if (String(env.EVANI_SANDBOX ?? '').toLowerCase() === 'mxc') return true
  return /\\Packages\\[^\\]+\\AC\\?$/i.test(String(env.LOCALAPPDATA ?? ''))
}

/** A hidden browser's command line that starts where this program runs: CODEX_SANDBOX_BROWSER_FLAGS added inside Codex's sandbox, nothing changed elsewhere. */
export function withSandboxFit(args: readonly string[], env: Record<string, string | undefined>): string[] {
  if (!insideCodexSandbox(env)) return [...args]
  return [...args, ...CODEX_SANDBOX_BROWSER_FLAGS.filter((f) => !args.includes(f))]
}

// 5 Dec 2026 (Ivy & Soot, workflow "Test a game in the Evani.dev engine" v1): inside the sandbox a browser can still be
// refused by Windows itself: Playwright's Chromium lives under the user's own folder, which the app container may not run
// (exit 0xC0000022, "Access is denied"), and Chrome without --no-sandbox ends at once (0x80000003). No flag fixes the first
// and the sandbox is never loosened for it: the supported route is Evani.App's own browser, which runs outside the sandbox.
const SANDBOX_DENIED = /0xC0000022|3221225506|-1073741790|Access is denied|0x80000003|2147483651|-2147483645|did not start|no chrome page/i

/** The plain next step for a hidden browser that couldn't start inside Codex's sandbox; null elsewhere or for other failures. */
export function sandboxBrowserHint(error: string, env: Record<string, string | undefined>): string | null {
  if (!insideCodexSandbox(env) || !SANDBOX_DENIED.test(error)) return null
  return 'Inside Codex’s sandbox Windows won’t start this browser, and the sandbox stays as it is. Use Evani.App’s own hidden browser instead, which runs outside the sandbox: html_preview with action "measure" (the game’s built index.html and its files; widths up to 3840, device for a phone, frame times, a script for synthetic input) or "capture" for a picture, and the browser_* tools on the Browser tab.'
}

// ---- A hidden browser's children never go to idle priority or EcoQoS (the 18 Nov 2026 freezes) ----
// Why: see SAFE-31 (src/shared/bible/safety.ts). Chromium "backgrounds" a hidden page's process by itself; these switches
// stop it (renderer backgrounding, occluded-window backgrounding, background timer throttling, and its
// UseEcoQoSForBackgroundProcess feature). The minder also starts the browser at normal priority
// (scripts/hiddenBrowserMinder.mjs), and the process owner lifts anything that still sinks (procown/src/qos.rs).
// Measured on this PC, a background page started the old way: 6 of 7 page processes at idle priority on EcoQoS; with
// these switches: all at normal, none on EcoQoS (tests/hiddenBrowser.test.mjs, the live test).

/** Switches that keep a hidden browser's page processes at their normal priority. */
export const FULL_SPEED_SWITCHES: readonly string[] = ['--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling']

/** The Chromium feature that puts a backgrounded child process on EcoQoS (Windows). */
export const ECO_QOS_FEATURE = 'UseEcoQoSForBackgroundProcess'

/**
 * A hidden browser's command line with FULL_SPEED_SWITCHES and ECO_QOS_FEATURE disabled. Chromium reads only one
 * --disable-features (a later one replaces an earlier one), so every list already there is merged into one, kept where
 * the first one was. Nothing else changes; a switch already there isn't added twice.
 */
export function withFullSpeedChildren(args: readonly string[]): string[] {
  const out: string[] = []
  const features: string[] = []
  let at = -1
  for (const a of args) {
    const m = /^--disable-features=(.*)$/.exec(a)
    if (!m) {
      out.push(a)
      continue
    }
    if (at < 0) at = out.length
    for (const f of m[1].split(',')) if (f.trim() && !features.includes(f.trim())) features.push(f.trim())
  }
  if (!features.includes(ECO_QOS_FEATURE)) features.push(ECO_QOS_FEATURE)
  const feature = `--disable-features=${features.join(',')}`
  if (at < 0) out.push(feature)
  else out.splice(at, 0, feature)
  for (const s of FULL_SPEED_SWITCHES) if (!out.includes(s)) out.push(s)
  return out
}

/** Whether a browser's command line keeps its children at full speed (FULL_SPEED_SWITCHES and the EcoQoS feature off). */
export function keepsChildrenAtFullSpeed(args: readonly string[]): boolean {
  const lists = args.filter((a) => a.startsWith('--disable-features='))
  const last = lists[lists.length - 1] ?? ''
  return FULL_SPEED_SWITCHES.every((s) => args.includes(s)) && last.slice('--disable-features='.length).split(',').includes(ECO_QOS_FEATURE)
}

/** How many heavy graphics-card jobs run at once (the owner's confirmed default, 2026-11-03: limit them, don't slow every job). */
export const GPU_JOB_LIMIT = 1

/**
 * A GPU job that waits only for a program started outside the queue (which can't be made to wait) starts after this long
 * anyway, so nothing waits forever behind a browser a helper left running.
 */
export const GPU_OUTSIDE_WAIT_MS = 10 * 60_000

// Forced onto the CPU: the browser's own switches, a script's --cpu, an emulator's software GPU.
const CPU_FORCED = /(?:^|[\s"'=,[])(?:--disable-gpu(?![-\w])|--use-(?:gl|angle)=swiftshader\w*|--use-webgpu-adapter=swiftshader|--enable-unsafe-swiftshader|--cpu(?![-\w])|-gpu\s+swiftshader\w*)|disableHardwareAcceleration\s*\(/i

// Renders on (or asks for) the graphics card.
const GPU_MARKERS = [
  /(?:^|[\s"'])--gpu(?![-\w])/i, // a render script's own switch (Evani.Dev's shots and bench tools)
  /--enable-gpu(?![-\w])/i,
  /--use-angle=(?:d3d11|d3d9|vulkan|gl|metal|default)\b/i,
  /--use-webgpu-adapter=(?!swiftshader)\w+/i,
  /--enable-unsafe-webgpu\b/i,
  /-hwaccel\s+(?:cuda|d3d11va|d3d12va|dxva2|qsv|vulkan)\b/i,
  /\b\w+_(?:nvenc|amf|qsv)\b/i, // ffmpeg's hardware encoders
  /--cycles-device\s+(?:CUDA|OPTIX|HIP|ONEAPI)/i,
  /\bCUDA_VISIBLE_DEVICES=(?!-1)\d/
]

// A headless browser being started (Chrome, Edge, Chromium, Playwright's headless shell).
const TEST_BROWSER = /(?:chrome|msedge|chromium|chrome-headless-shell|headless_shell)(?:\.exe)?["']?\s[^\n]*--headless/i

// A helper's own picture, capture or benchmark script (where test browsers render): lakeshots.mjs, tools/bench-runner/run.mjs,
// and Evani.Dev's Evani.commons shooters (tools/studio/asset-shoot.mjs, a round's own shoot.mjs; "shoot" as a whole part of the
// name, so troubleshoot.mjs isn't one). Missing the shooters let two 1600x900 photoreal renders run at once on 5 Nov 2026, and
// the card they saturated starved Evani.App's own graphics process until Chromium's watchdog killed it.
const SHOOT = String.raw`(?:[\w.-]*[-_.])?shoot(?:s|er|ing)?(?:[-_.][\w.-]*)?`
const RENDER_SCRIPT = new RegExp(
  String.raw`(?:^|[\s"'\\/])(?:[\w.-]*(?:shots|capture|screenshots?|bench|render)[\w.-]*\.m?js|${SHOOT}\.m?js|[\w.-]*(?:shots|capture|bench|render)[\w.-]*[\\/][\w.-]+\.m?js)(?=["'\s]|$)`,
  'i'
)

/** Told to draw on the CPU (a graphics-off switch). */
export const cpuForced = (text: unknown): boolean => typeof text === 'string' && CPU_FORCED.test(text)

/** The command starts a headless test browser. */
export const startsTestBrowser = (text: unknown): boolean => typeof text === 'string' && TEST_BROWSER.test(text)

/**
 * A helper's command (or the text of the script it runs) is a heavy graphics-card job: it starts a headless browser,
 * runs a picture/capture/benchmark script, or asks for the card (--gpu, a hardware encoder, CUDA), and nothing in it
 * forces the CPU.
 */
export function gpuHeavyText(text: unknown): boolean {
  if (typeof text !== 'string' || !text.trim() || cpuForced(text)) return false
  return startsTestBrowser(text) || RENDER_SCRIPT.test(text) || GPU_MARKERS.some((re) => re.test(text))
}

/** A program running now (the processes panel's row): a test browser not forced onto the CPU, or one that asks for the card. */
export function gpuProgram(p: { label?: string; command?: string; name?: string }): boolean {
  const cmd = p.command ?? ''
  if (cpuForced(cmd)) return false
  if (/^Test browser\b/i.test(p.label ?? '') && /--headless/i.test(cmd)) return true
  return GPU_MARKERS.some((re) => re.test(cmd))
}
