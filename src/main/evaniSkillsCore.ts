// Evani.App's own optional skills for AIs working with Evani.dev: resources/evani-skills, a small
// Claude Code plugin named "evani-dev" that ships with the app (rust-shell/scripts/package.mjs copies
// it into <app>/resources/evani-skills). Its skills today are Evani.TMS (skills/evani-tms), the
// owner's part-by-part workflow for one non-living hero object (built in code for Evani.dev by default,
// in Blender only when the user names it), and evani-look-match (skills/evani-look-match),
// a style sheet plus a measured check loop that keeps game art on its target look.
//
// How it reaches agents: the same SDK `plugins` option the MCP & plugins tab uses (plugins.ts
// pluginChatOptions), added to a project's Claude session while its Evani.dev tab is shown; the
// orchestrator and its workers share that session's skills. A skill is only listed by its name and
// description, and the AI decides whether to load it. Nothing here adds it to a system prompt or
// runs it: it is offered, never required. The one exception is the brief card's "Detailed object
// building (TMS)" tick (the Evani Bible's TOOL-32, src/shared/tmsSkill.ts): a job confirmed with it on
// tells its workers to load Evani.TMS. Codex (OpenAI) sessions get the same skills through a
// managed folder in their Codex home (syncCodexSkills, below).
//
// No Electron here, so tests run it in Node (tests/evaniSkills.test.mjs).

import fs from 'node:fs'
import path from 'node:path'
import { isTabShown } from '../shared/projectTabs'

export const EVANI_SKILLS_DIR = 'evani-skills'
export const EVANI_SKILLS_PLUGIN = 'evani-dev'
export const EVANI_SKILLS = ['evani-look-match', 'evani-tms'] as const
export const EVANI_DEV_TAB = 'evanidev'

// The bundled plugin folder: the first root with resources/evani-skills/.claude-plugin/plugin.json
// (the installed app's folder, then the source folder when run from it). Null when none has it.
export function evaniSkillsFolder(roots: readonly (string | null | undefined)[], exists: (p: string) => boolean = fs.existsSync): string | null {
  for (const root of roots) {
    if (!root) continue
    const dir = path.resolve(root, 'resources', EVANI_SKILLS_DIR)
    if (exists(path.join(dir, '.claude-plugin', 'plugin.json'))) return dir
  }
  return null
}

// The plugins a project's Claude session gets for it: the bundled folder while the project's
// Evani.dev tab is shown (a hidden tab closes Evani.dev to its agents), else none.
export function evaniSkillPlugins(o: { folder: string | null; hiddenTabs: readonly string[] | undefined }): { type: 'local'; path: string }[] {
  if (!o.folder || !isTabShown(o.hiddenTabs, EVANI_DEV_TAB)) return []
  return [{ type: 'local', path: o.folder }]
}

// ---- Codex (OpenAI) ----
//
// Codex finds skills by name and description in `<CODEX_HOME>/skills/<name>/SKILL.md` (the same
// listing a Claude session gets; checked on Codex 0.163 with `app-server` skills/list). Every
// OpenAI sign-in has a CODEX_HOME of its own that Evani.App manages (codexGuard.ts prepareCodexHome),
// so nothing is written into a project folder or the user's own ~/.agents/skills or ~/.codex/skills.
//
// Evani.App's run sandbox denies a worker's commands the whole Codex folder (it holds the sign-in),
// which would also hide the skill text the model reads after seeing its description. So the files
// live in an Evani-managed store outside it (<data folder>/codex-skills/<name>, readable and not
// private, refreshed from the bundle) and the Codex folder only gets a link to each one. Codex
// follows the link for its list; the sandbox reads the real folder.
//
// Only links this code made are ever touched: a skill the user (or Codex) put there under the same
// name, real folder or another link, is left alone. A link to a skill the bundle no longer has is
// removed. Skills are found by listing the bundle (skills/*/SKILL.md), so later siblings of
// Evani.TMS arrive without a change here. Still optional: the AI reads each description and decides.

export const CODEX_SKILLS_STORE = 'codex-skills'

// The bundle's skill folders: skills/<name>/SKILL.md under the plugin folder, sorted.
export function bundledSkillNames(folder: string): string[] {
  const root = path.join(folder, 'skills')
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(e.name) && fs.existsSync(path.join(root, e.name, 'SKILL.md')))
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

function filesUnder(dir: string, rel = ''): string[] {
  const out: string[] = []
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) out.push(...filesUnder(dir, r))
    else if (e.isFile()) out.push(r)
  }
  return out.sort()
}

// Makes `to` the same files as `from` (changed ones rewritten, extra ones removed); true when anything changed.
function mirrorFolder(from: string, to: string): boolean {
  let changed = false
  fs.mkdirSync(to, { recursive: true })
  const want = filesUnder(from)
  for (const rel of want) {
    const src = fs.readFileSync(path.join(from, rel))
    const dst = path.join(to, rel)
    let have: Buffer | null = null
    try {
      have = fs.readFileSync(dst)
    } catch {}
    if (have && have.equals(src)) continue
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.writeFileSync(dst, src)
    changed = true
  }
  const keep = new Set(want)
  for (const rel of filesUnder(to)) {
    if (keep.has(rel)) continue
    fs.rmSync(path.join(to, rel), { force: true })
    changed = true
  }
  return changed
}

const realOf = (p: string): string | null => {
  try {
    return fs.realpathSync.native(p)
  } catch {
    return null
  }
}
const sameFolder = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
const insideFolder = (root: string, p: string) => {
  const rel = path.relative(path.resolve(root).toLowerCase(), path.resolve(p).toLowerCase())
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// Is `p` a link (junction or symlink) that points into the store? Then Evani.App made it.
function ourLink(p: string, store: string): boolean {
  try {
    if (!fs.lstatSync(p).isSymbolicLink()) return false
    const target = path.resolve(path.dirname(p), fs.readlinkSync(p))
    return insideFolder(store, target)
  } catch {
    return false
  }
}

function removeLink(p: string): void {
  try {
    fs.unlinkSync(p)
  } catch {
    fs.rmdirSync(p) // a Windows junction: removes the link, never its target
  }
}

export interface CodexSkillsResult {
  linked: string[] // skills now offered in the Codex folder
  foreign: string[] // names left alone because something else owns that name there
  removed: string[] // Evani links to skills the bundle no longer has
}

// Offers the bundle's skills to the Codex sessions that use `home` (a CODEX_HOME). Safe to call on
// every start: unchanged files and links are left as they are. Throws only on a real file error;
// callers keep a Codex run going regardless (codexGuard.ts offerCodexSkills).
export function syncCodexSkills(o: { folder: string; store: string; home: string }): CodexSkillsResult {
  const names = bundledSkillNames(o.folder)
  const skillsDir = path.join(o.home, 'skills')
  const result: CodexSkillsResult = { linked: [], foreign: [], removed: [] }
  fs.mkdirSync(o.store, { recursive: true })
  fs.mkdirSync(skillsDir, { recursive: true })
  for (const name of names) mirrorFolder(path.join(o.folder, 'skills', name), path.join(o.store, name))
  // The store is Evani.App's alone: drop copies of skills the bundle no longer has.
  for (const e of fs.readdirSync(o.store, { withFileTypes: true })) {
    if (e.isDirectory() && !names.includes(e.name)) fs.rmSync(path.join(o.store, e.name), { recursive: true, force: true })
  }
  for (const name of names) {
    const link = path.join(skillsDir, name)
    const target = path.join(o.store, name)
    let exists = true
    try {
      fs.lstatSync(link)
    } catch {
      exists = false
    }
    if (exists) {
      if (!ourLink(link, o.store)) {
        result.foreign.push(name)
        continue
      }
      const real = realOf(link)
      if (real && realOf(target) && sameFolder(real, realOf(target) as string)) {
        result.linked.push(name)
        continue
      }
      removeLink(link) // ours but pointing somewhere else (the store moved): remake it
    }
    fs.symlinkSync(target, link, 'junction')
    result.linked.push(name)
  }
  // Links of ours to skills that are gone from the bundle.
  for (const e of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (names.includes(e.name)) continue
    const p = path.join(skillsDir, e.name)
    if (ourLink(p, o.store)) {
      removeLink(p)
      result.removed.push(e.name)
    }
  }
  return result
}
