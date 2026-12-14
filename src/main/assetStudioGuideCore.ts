// The Evani.commons guide (Evani.commons, built-in tab id evani-commons): the one file its author and reviewer helpers are
// told to read. The tab (Evani.Dev's page code, copied in as is) reads `docs/ASSET_STUDIO_GUIDE.md` from the PROJECT through
// the files bridge and pastes the marked summary into each helper's brief, with that file's full path as "Full guide".
// That works only in a project that is an Evani.Dev checkout. In any other project (Holy Hell: docs/ has only its own
// notes) the file is missing, so every helper was told "the guide could not be read" and found no such file.
//
// The fix lives here, in Evani.App, never in the tab and never in the owner's project:
//   - Evani.App ships its own copy (resources/asset-studio/ASSET_STUDIO_GUIDE.md);
//   - a project that has the file keeps winning (it is Evani.Dev's own and may be newer);
//   - when it doesn't, the tab's read of that one path is answered from the shipped copy (tabAbilitiesCore.ts files), and a
//     helper's brief names a real file: a copy in Evani.App's data folder (<data>/tools/asset-studio/), written like
//     run-low.mjs, because a worker can't read inside the packaged app.
// No Electron here: tests/assetStudioGuide.test.mjs.

import fs from 'node:fs'
import path from 'node:path'

export const ASSET_STUDIO_GUIDE_REL = 'docs/ASSET_STUDIO_GUIDE.md'
const SHIPPED = ['resources', 'asset-studio', 'ASSET_STUDIO_GUIDE.md']
const COPY_DIR = ['tools', 'asset-studio']
const GUIDE_MAX_BYTES = 2 * 1024 * 1024

// The shipped guide's file: the first root (the app's path, the source folder, the resources folder) that has it, else null.
export function shippedGuideFile(roots: string[]): string | null {
  for (const root of roots) {
    if (!root) continue
    const f = path.join(root, ...SHIPPED)
    try {
      const st = fs.statSync(f)
      if (st.isFile() && st.size > 0 && st.size <= GUIDE_MAX_BYTES) return f
    } catch {
      // Not in this root.
    }
  }
  return null
}

// Does this project hold the guide itself? (An unreadable folder counts as "no": the shipped copy is the safe answer.)
export function projectHasGuide(projectRoot: string): boolean {
  try {
    return fs.statSync(path.join(projectRoot, ...ASSET_STUDIO_GUIDE_REL.split('/'))).isFile()
  } catch {
    return false
  }
}

// The shipped guide's text, or null.
export function shippedGuideText(roots: string[]): string | null {
  const f = shippedGuideFile(roots)
  if (!f) return null
  try {
    return fs.readFileSync(f, 'utf8')
  } catch {
    return null
  }
}

// Makes sure <dataDir>/tools/asset-studio/ASSET_STUDIO_GUIDE.md holds the shipped guide (rewritten only when it differs);
// returns its path with forward slashes (the same text works in Bash and PowerShell), or '' when it can't be written.
export function ensureGuideCopy(dataDir: string, roots: string[]): string {
  try {
    const text = shippedGuideText(roots)
    if (text === null || !dataDir) return ''
    const file = path.join(dataDir, ...COPY_DIR, 'ASSET_STUDIO_GUIDE.md')
    let current: string | null = null
    try {
      current = fs.readFileSync(file, 'utf8')
    } catch {
      // Not there yet.
    }
    if (current !== text) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
    }
    return file.replace(/\\/g, '/')
  } catch {
    return ''
  }
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// A helper's brief, with every pointer at the project's missing guide moved to the real copy `guideFile`: the project's full
// path to it (either slash style) and the bare relative name. Pure. Nothing changes when the project has the guide or no
// copy could be made (the brief's own "could not be read" line is then still true).
export function pointBriefAtGuide(brief: string, projectRoot: string, guideFile: string, projectHasIt: boolean): string {
  if (projectHasIt || !guideFile || !brief.includes('ASSET_STUDIO_GUIDE.md')) return brief
  const root = projectRoot.replace(/[\\/]+$/, '')
  const full = [root.replace(/\\/g, '/'), root.replace(/\//g, '\\')].filter(Boolean)
  let out = brief
  for (const r of new Set(full)) {
    const tail = '[\\\\/]+docs[\\\\/]+ASSET_STUDIO_GUIDE\\.md'
    out = out.replace(new RegExp(esc(r) + tail, 'gi'), () => guideFile)
  }
  // The bare name ("docs/ASSET_STUDIO_GUIDE.md"), not already part of a longer path.
  out = out.replace(/(^|[^\w./\\:-])docs\/ASSET_STUDIO_GUIDE\.md/g, (_m, pre: string) => pre + guideFile)
  return out
}
