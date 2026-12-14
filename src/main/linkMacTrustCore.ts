// A Mac: the check before Evani.App starts one of Evani.Link's programs from its copy in <data>/evani-link/bin
// (security review S4). Evani.App is the process macOS holds responsible for what it starts, so the program inherits
// Evani.App's Screen Recording and Accessibility permissions; the copy sits in a folder this user can write to, so it is
// checked again before every start, never trusted from the record written beside it:
//   1. its SHA-256, read from the file itself, is the one in evani-link.json inside the signed app bundle
//      (Contents/Resources/bin: sealed by the app's own signature and notarisation);
//   2. its signature is valid (`codesign --verify --strict`) and meets the Developer ID requirement for Evani.App's own
//      team: Apple's anchor, a Developer ID Application certificate, and the team id of the running Evani.App
//      (`codesign -dv` of the app bundle names it).
// Any failure: the program isn't started and the reason is said (no team id, as in an ad-hoc build, is a failure too).
// Electron-free (src/main/linkAgent.ts wires it in; tests/linkMacTrust.test.mjs runs it in plain Node).

export const TEAM_ID = /^[A-Z0-9]{10}$/

// The team id in `codesign -dv --verbose=2 <app>`'s output (it writes to stderr): '' when there is none
// ("TeamIdentifier=not set" in an ad-hoc signature).
export function teamOf(codesignOutput: string): string {
  const m = /^TeamIdentifier=([A-Z0-9]+)\s*$/m.exec(String(codesignOutput ?? ''))
  return m && TEAM_ID.test(m[1]) ? m[1] : ''
}

// The designated requirement every Evani.Link program must meet: signed through Apple's Developer ID chain, by this
// team. (Apple's own Developer ID form: the intermediate's and the leaf's Developer ID marker fields.)
export function linkMacRequirement(team: string): string {
  if (!TEAM_ID.test(team)) throw new Error('not a team id')
  return `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${team}"`
}

// codesign's arguments to test one program against it ('=' marks the requirement as text, not a file).
export function linkMacVerifyArgs(team: string, file: string): string[] {
  return ['--verify', '--strict', '-R', `=${linkMacRequirement(team)}`, file]
}

export interface MacTrustDeps {
  sha256(file: string): Promise<string>
  codesign(args: string[]): Promise<{ code: number; out: string }>
}

// '' when `file` may be started; otherwise why not, in plain words (no path beyond the program's name).
export async function macProgramProblem(file: string, o: { name: string; expectedSha: string | undefined; team: string }, d: MacTrustDeps): Promise<string> {
  if (!o.expectedSha || !/^[0-9a-f]{64}$/i.test(o.expectedSha)) return `this Evani.App names no checksum for ${o.name}`
  let sum = ''
  try {
    sum = await d.sha256(file)
  } catch {
    return `${o.name} can’t be read`
  }
  if (sum.toLowerCase() !== o.expectedSha.toLowerCase()) return `${o.name} isn’t the copy this Evani.App carries (it was changed after it was put in place)`
  if (!TEAM_ID.test(o.team)) return 'this Evani.App isn’t signed with a Developer ID, so Evani.Link’s signature can’t be checked'
  let r: { code: number; out: string }
  try {
    r = await d.codesign(linkMacVerifyArgs(o.team, file))
  } catch {
    return `${o.name}’s signature can’t be checked`
  }
  if (r.code !== 0) return `${o.name} isn’t signed by Evani.App’s own Developer ID`
  return ''
}
