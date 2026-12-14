// Runtime Mac update eligibility, independent of Electron so every path and
// codesign failure can be tested on other platforms.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { macSignatureAllowsUpdates } from './appUpdateCore'

type CodesignRunner = (file: string, args: string[], options: {
  encoding: 'utf8'; timeout: number; windowsHide: boolean
}) => Promise<{ stdout: string; stderr: string }>

const runCodesign = promisify(execFile)

// codesign --verify reads every sealed file of the bundle (about 800 MB and
// 4,000+ files since 0.3.x): on an Intel Mac just after start that can take far
// longer than a few seconds. Running out of time turned a signed copy into a
// "download it yourself" copy, so it gets two minutes.
export const MAC_CODESIGN_TIMEOUT_MS = 120_000

export async function macSigned(
  appPath: string,
  executablePath: string,
  run: CodesignRunner = runCodesign,
  readPackage: (file: string) => Promise<string> = (file) => readFile(file, 'utf8'),
  // Why the answer is no, in one plain line, for the update log (app-update.log).
  note: (why: string) => void = () => {}
): Promise<boolean> {
  let step = 'reading its build marker'
  try {
    const pkg = JSON.parse(await readPackage(path.join(appPath, 'package.json'))) as { evaniBuild?: { macSigned?: boolean } }
    if (pkg.evaniBuild?.macSigned !== true) return no(note, 'it was built without a Developer ID signature')
    // The executable identifies the outer bundle regardless of resource layout.
    const executable = path.posix.normalize(executablePath)
    const bundle = /^(\/.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(executable)?.[1]
    // These copies cannot replace themselves; keep the existing DMG link.
    if (!bundle) return no(note, `it doesn't run from an app bundle (${executable})`)
    if (bundle.startsWith('/Volumes/')) return no(note, 'it runs from the disk image; drag it into Applications first')
    if (bundle.includes('/AppTranslocation/')) return no(note, 'macOS runs it from a temporary copy (App Translocation); move it into Applications and open it from there')
    const options = { encoding: 'utf8' as const, timeout: MAC_CODESIGN_TIMEOUT_MS, windowsHide: true }
    // Avoid recursively rechecking the large unpacked bundle on every launch.
    // The release hook still performs deep verification before packaging.
    step = `checking the signature of ${bundle}`
    await run('/usr/bin/codesign', ['--verify', '--strict', bundle], options)
    const details = await run('/usr/bin/codesign', ['--display', '--verbose=2', bundle], options)
    if (macSignatureAllowsUpdates(true, `${details.stdout}\n${details.stderr}`)) return true
    return no(note, `${bundle} isn't signed with a Developer ID`)
  } catch (e) {
    return no(note, `${step} failed: ${String((e as Error)?.message ?? e).split(/\r?\n/)[0].slice(0, 200)}`)
  }
}

function no(note: (why: string) => void, why: string): false {
  try {
    note(why)
  } catch {
    // A note never changes the answer.
  }
  return false
}
