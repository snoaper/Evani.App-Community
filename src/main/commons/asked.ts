// Evani.commons: a block a round needs that its item has no block for becomes its own item first (tab 1.5.208, 10 Dec 2026).
//
// The owner, 9 Dec 2026, 22:52 UTC, in Evani.Dev's chat: "when we start making the vauxcles for the Evani Commons, if
// there's a texture that's not there, or there's a block that's not there, then the Evani Commons should be able to build
// that block to include it. In when it starts making the scenes and assets." Evani.Dev's rule (docs/VOXEL_STYLE.md "A block
// or texture that isn't there yet", docs/ASSET_STUDIO_GUIDE.md "Missing blocks (voxel too)"): never fake it; it becomes a
// child item of the scene or asset with its own column, built to the style's numbers; the item uses it once it is finished.
//
// The round's own Designer asks with the command `block.needed` (index.ts blockNeededCmd). What it does, through the paths
// that already exist and nothing else:
//   - a block the engine's catalogue has (an asset or a material, in the item's own style): it is added to the item's parts
//     here (`partsAsked`), so the item's online check treats it like any part it is built from (sync.ts): it adds the
//     block's own column (needColumn, with the owner's default models for new columns) and the item WAITS until that block
//     has a finished version, then builds on exactly that version. An unfinished block is never used, and nothing stands in.
//     The child column is started at once only when the item's run is the owner's own (his Go, Go all, Submit or tree run):
//     it is part of the work he started. Otherwise it is set up and waits for his Go. Its own rounds, reviews, trust record,
//     certified prompt and locked reference are a normal item's (REPO-09, REPO-29); nothing reaches Evani.app without his
//     approval there.
//   - a block the catalogue doesn't have: nothing can build it yet (a block needs its catalogue row or library entry, which is
//     the engine's work). The ask is kept and the orchestrator told once, with what is needed; once the engine links the new
//     block under the item, the item's check finds it as a part and the step above follows.
// At most ASKED_PER_ROUND blocks per round (see below), each block once per item.
//
// No Electron here. Tests: tests/commonsFlow/blockNeeded.test.mjs.

import fs from 'node:fs'
import path from 'node:path'

// At most three missing blocks per round. Each one is a whole column of its own (a Designer and a Reviewer for several
// rounds, and a reference picture when the block is new), so a round can't fan out into dozens of columns; three covers a
// round that finds a missing material, its texture and one small object, and a round that needs more is an item to plan as
// a tree (Build tree) rather than grow from one round.
export const ASKED_PER_ROUND = 3
export const ASKED_KINDS = ['object', 'material', 'texture'] as const
export type AskedKind = (typeof ASKED_KINDS)[number]

export interface AskedBlock {
  parent: string // the item's block, "<asset>@<style>"
  column: string // the item's column
  round: string // the round that asked
  child: string | null // the block in the catalogue, "<asset>@<style>", or null when the catalogue has none yet
  name: string // as the Designer named it
  kind: AskedKind
  why: string // what the reference shows
  at: string
  by: string // the Designer's helper
  child_column?: string // the child's column, once added
  started?: { column: string; run: string } // the child's run started from the item's owner run
}
export interface AskedStore {
  list(): AskedBlock[]
  // The blocks an item asked for that the catalogue has, as parts of it.
  partsOf(parent: string): string[]
  // How many blocks one round asked for.
  roundCount(round: string): number
  // The ask of this item for this block (or name), if any.
  find(parent: string, childOrName: string): AskedBlock | null
  put(a: AskedBlock): void
  set(parent: string, childOrName: string, patch: Partial<AskedBlock>): void
  // Was this column's run started for an item's owner run?
  startedFor(column: string, run: string): boolean
}

const fold = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const same = (a: AskedBlock, x: string): boolean => (a.child !== null && a.child === x) || fold(a.name) === fold(x)

// One project's asks, kept in <ledger>/asked/<project>.json (written whole after each change).
export function openAsked(ledgerDir: string, project: string): AskedStore {
  const file = path.join(ledgerDir, 'asked', `${project.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
  let asks: AskedBlock[] = []
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { v?: unknown; asks?: unknown }
    if (raw.v === 1 && Array.isArray(raw.asks)) asks = raw.asks.filter((a): a is AskedBlock => typeof a === 'object' && a !== null && typeof (a as AskedBlock).parent === 'string' && typeof (a as AskedBlock).round === 'string' && typeof (a as AskedBlock).name === 'string')
  } catch {
    asks = []
  }
  const save = (): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify({ v: 1, asks }, null, 2)}\n`)
    fs.renameSync(tmp, file)
  }
  return {
    list: () => asks.map((a) => ({ ...a })),
    partsOf: (parent) => [...new Set(asks.filter((a) => a.parent === parent && a.child !== null).map((a) => a.child as string))],
    roundCount: (round) => asks.filter((a) => a.round === round).length,
    find: (parent, x) => asks.find((a) => a.parent === parent && same(a, x)) ?? null,
    put(a) {
      asks = [...asks, a]
      save()
    },
    set(parent, x, patch) {
      asks = asks.map((a) => (a.parent === parent && same(a, x) ? { ...a, ...patch } : a))
      save()
    },
    startedFor: (column, run) => asks.some((a) => a.started?.column === column && a.started.run === run)
  }
}
