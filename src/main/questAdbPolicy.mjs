// What the vendored quest-dev code (src/vendor/quest-dev, unchanged) may send to a Meta Quest through
// adb when Evani.App runs it (questRunner.mjs): reading, the preview link (adb reverse on the one
// port asked for), the browser's debugging link, opening the one page asked for in Meta Quest
// Browser, and the headset's own screenshot. Everything else is refused before adb starts: no wake
// or other key presses, no proximity or sleep overrides, no settings, no installs, no adb server
// restarts, no Wi-Fi adb, and never another device.
//
// Pure (no Node built-ins): tests/questDevices.test.mjs checks it.

export const QUEST_BROWSER = 'com.oculus.browser'
export const QUEST_SHOT_DIR = '/sdcard/Oculus/Screenshots/'
export const QUEST_CAPTURE_SERVICE = 'com.oculus.metacam/.capture.CaptureService'

// One single-quoted word for the headset's shell: adb joins its arguments with spaces and the
// headset's shell reads the result, so an address with "&" or ";" in it must arrive quoted.
export const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

// adb commands that name no device (they list, or act on this computer's adb itself).
const GLOBAL_VERBS = new Set(['devices', 'kill-server', 'start-server', 'connect', 'disconnect', 'version', 'pair'])

// The arguments with `-s <serial>` in front when the command is for a device and names none.
export function withSerial(args, serial) {
  const a = args.map(String)
  if (a[0] === '-s') return a
  if (GLOBAL_VERBS.has(a[0]) || (a[0] === 'forward' && a[1] === '--list')) return a
  return ['-s', String(serial), ...a]
}

const inShots = (p) => typeof p === 'string' && p.startsWith(QUEST_SHOT_DIR) && !p.includes('..') && /^[\w./ -]+$/.test(p)
const port = (s) => (/^tcp:(\d{1,5})$/.exec(String(s)) ?? [])[1]

// null: allowed. Otherwise why not, in plain words.
// req: { action: 'status' | 'open' | 'capture', serial, url?, port? }
export function adbStepAllowed(args, req) {
  let a = args.map(String)
  if (a[0] === '-s') {
    if (a[1] !== String(req.serial)) return 'it names another device'
    a = a.slice(2)
  }
  const [verb, ...rest] = a
  switch (verb) {
    case 'devices':
      return null
    case 'forward':
      if (rest[0] === '--list' && rest.length === 1) return null
      if (rest[0] === '--remove' && port(rest[1]) && rest.length === 2) return null
      if (port(rest[0]) && /^localabstract:\S*devtools_remote\S*$/.test(rest[1] ?? '') && rest.length === 2) return null
      return 'only the browser’s own debugging link may be forwarded'
    case 'reverse':
      if (rest[0] === '--list' && rest.length === 1) return null
      if (req.action === 'open' && rest.length === 2 && port(rest[0]) === String(req.port) && port(rest[1]) === String(req.port)) return null
      return 'only the preview’s own port may be linked'
    case 'exec-out':
      return rest.length === 4 && rest[0] === 'tail' && rest[1] === '-c' && rest[2] === '2' && inShots(rest[3]) ? null : 'only the end of a new screenshot may be read this way'
    case 'pull':
      return req.action === 'capture' && rest.length === 2 && inShots(rest[0]) ? null : 'only a new screenshot may be copied from the headset'
    case 'logcat':
      return rest.includes('-d') ? null : 'only a one-off read of the log is allowed'
    case 'shell':
      return shellAllowed(rest, req)
    default:
      return `"adb ${verb ?? ''}" is not part of opening a preview or taking a picture`
  }
}

function shellAllowed(words, req) {
  const [cmd, ...r] = words
  const line = words.join(' ')
  if (cmd === 'true' && !r.length) return null
  if (cmd === 'pidof' && r.length === 1 && /^'?[\w.]+'?$/.test(r[0])) return null
  if (line === 'cat /proc/net/unix') return null
  if (cmd === 'dumpsys' && (line === 'dumpsys power' || line === 'dumpsys battery' || line === 'dumpsys activity activities')) return null
  if (cmd === 'getprop' && r.length <= 1 && /^[\w.]*$/.test(r[0] ?? '')) return null
  if (cmd === 'ls') {
    const target = r.filter((w) => !w.startsWith('-'))
    return target.length === 1 && (target[0] === '/sdcard/' || target[0] === QUEST_SHOT_DIR) ? null : 'only the headset’s screenshot folder may be listed'
  }
  if (cmd === 'rm') return req.action === 'capture' && r.length === 1 && inShots(r[0]) && /\.jpg$/.test(r[0]) ? null : 'only the screenshot just taken may be removed from the headset'
  if (cmd === 'am' && r[0] === 'start') {
    const want = ['start', '-a', 'android.intent.action.VIEW', '-d', shellQuote(req.url ?? ''), QUEST_BROWSER]
    return req.action === 'open' && req.url && r.length === want.length && r.every((w, i) => w === want[i]) ? null : 'only the one preview page may be opened, in Meta Quest Browser'
  }
  if (cmd === 'am' && r[0] === 'startservice') {
    const want = ['startservice', '-n', QUEST_CAPTURE_SERVICE, '-a', 'TAKE_SCREENSHOT']
    return req.action === 'capture' && r.length === want.length && r.every((w, i) => w === want[i]) ? null : 'only the headset’s own screenshot may be started'
  }
  // input (wake and other key presses), am broadcast (proximity), content (Meta's test settings),
  // setprop, settings, svc, monkey, pm, reboot and anything else.
  return `"${String(cmd ?? '').slice(0, 30)}" would change or drive the headset, which Evani.App never does by itself`
}
