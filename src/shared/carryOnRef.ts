// Carrying a handed-over task on by reference (ORCH-31, the false-alarm review's E1: P4-T14, P4-T1, P4-R1,
// P4-S1, P4-R10). The orchestrator's start call names the old helper and says "use the stored continue text";
// Evani.App builds the fresh worker's brief from the stored hand-over (workerResume.ts, worker-resume.json),
// the same words the full notice's <continue> block carried. Pure: the store is looked up by the caller
// (src/main/carryOnRef.ts). Tests: tests/carryOnRef.test.mjs.
//
// The reference is the carry-on tag with the stored-text words as its whole body, so every check that reads a
// start's link (threadChain.ts linkIds: the start guard, the link to the old thread, Stop holds) sees the old
// helper's id even before it is expanded.

export const CARRY_ON_REF_WORDS = 'Use the stored continue text.'
export const UPDATE_LABEL = 'UPDATE FROM THE ORCHESTRATOR (part of your brief):'

const cleanId = (id: string): string => String(id ?? '').replace(/["<>\s]/g, '')

// The one line the orchestrator passes as the fresh worker's prompt.
export const carryOnRefLine = (previousId: string): string => `<continue previous_id="${cleanId(previousId)}">${CARRY_ON_REF_WORDS}</continue>`

export interface CarryOnRef {
  previousId: string
  head: string // leading "Job:" / "Task:" / "Topic:" lines, kept at the top of the brief
  update: string // the orchestrator's update, '' when none
}

const HEAD_LINE = /^(?:Topic|Job|Task)\s*:.*$/i
const WORDS = 'use\\s+the\\s+stored\\s+continue\\s+text'
// The tag form: <continue … previous_id="ID" …>Use the stored continue text.</continue>, its body nothing else.
const TAG_REF = new RegExp(`^<continue\\b[^>]*\\bprevious_id="([^"]+)"[^>]*>\\s*${WORDS}\\.?\\s*</continue>`, 'i')
// The plain form: "Use the stored continue text of ID." (or "for ID").
const PLAIN_REF = new RegExp(`^${WORDS}\\s+(?:of|for|from)\\s+(?:the\\s+)?(?:helper\\s+|worker\\s+)?"?([A-Za-z0-9_-]{4,})"?\\.?(?=\\s|$)`, 'i')

// The reference, when the prompt starts with one (after any Job/Task/Topic lines). A brief that only quotes the
// line further down, or a full <continue> block with its text, is no reference.
export function parseCarryOnRef(prompt: string | null | undefined): CarryOnRef | null {
  const text = String(prompt ?? '').replace(/\r\n/g, '\n')
  const lines = text.split('\n')
  let i = 0
  const head: string[] = []
  while (i < lines.length && (lines[i].trim() === '' || HEAD_LINE.test(lines[i].trim()))) {
    if (lines[i].trim()) head.push(lines[i].trim())
    i++
  }
  const rest = lines.slice(i).join('\n').trimStart()
  const m = TAG_REF.exec(rest) ?? PLAIN_REF.exec(rest)
  if (!m) return null
  const previousId = cleanId(m[1])
  if (!previousId) return null
  const update = rest
    .slice(m[0].length)
    .trim()
    .replace(/^(?:update(?:\s+from\s+the\s+orchestrator)?(?:\s*\(part of your brief\))?\s*:\s*)/i, '')
    .trim()
  return { previousId, head: head.join('\n'), update }
}

export const isCarryOnRef = (prompt: string | null | undefined): boolean => parseCarryOnRef(prompt) !== null

// The orchestrator's update goes in front of the brief, marked as part of it (never a message, never the owner's).
export const withUpdate = (brief: string, update: string): string => (update.trim() ? `${UPDATE_LABEL}\n${update.trim()}\n\n${brief}` : brief)

// The stored brief with the old helper's plan paragraph at its end (planCarry.ts carriedPlanNote), once: the same
// text the full notice's <continue> block carries (withCarriedPlan), whether or not it was added before.
export const briefWithPlan = (prompt: string, planNote: string): string => (planNote && !prompt.includes(planNote) ? `${prompt}\n\n${planNote}` : prompt)

export const noStoredText = (previousId: string): string =>
  `Evani.App has no stored continue text for ${previousId}: it isn't a helper that handed over, or its hand-over is too old to keep. ` +
  'Nothing was started. Check the thread with get_thread, then start the fresh worker with its full brief as the prompt.'

export type Expanded = { prompt: string; previousId: string } | { error: string; previousId: string }

// The fresh worker's prompt for a reference: the stored text, with the update in front and the Job/Task lines on
// top. null: the prompt is no reference (it starts as it is).
export function expandCarryOnRef(prompt: string | null | undefined, lookup: (previousId: string) => string | null | undefined): Expanded | null {
  const ref = parseCarryOnRef(prompt)
  if (!ref) return null
  let stored: string | null | undefined
  try {
    stored = lookup(ref.previousId)
  } catch {
    stored = null
  }
  if (!stored || !String(stored).trim()) return { error: noStoredText(ref.previousId), previousId: ref.previousId }
  const brief = withUpdate(String(stored), ref.update)
  return { prompt: ref.head ? `${ref.head}\n\n${brief}` : brief, previousId: ref.previousId }
}

// ---- The short notice's summary of a handoff note ----

// The note inside a carry-on brief (leanCore.ts handoverBrief puts it between these tags).
export function noteOfBrief(prompt: string | null | undefined): string | null {
  const m = /<handoff_note>\n([\s\S]*?)\n<\/handoff_note>/.exec(String(prompt ?? ''))
  return m ? m[1].trim() || null : null
}

const clipWords = (text: string, words: number): string => {
  const all = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
  return all.length <= words ? all.join(' ') : `${all.slice(0, words).join(' ')} …`
}

export interface NoteSections { done: string; left: string; next: string }

const SECTIONS: [keyof NoteSections, RegExp][] = [
  ['done', /^(?:done(?: so far)?|what(?:'s| is) done|progress)$/i],
  ['left', /^(?:still to do|left to do|what(?:'s| is) left|remaining(?: work)?|to do|todo)$/i],
  ['next', /^(?:next step|next|exact next step)$/i]
]
// A heading line: "## Done so far", "**Done so far**" or "**Done so far:** text", "Done so far: text".
// `marked`: a "#" or bold heading, which ends the section before it even when it names no section.
function headingOf(line: string): { name: string; rest: string; marked: boolean } | null {
  const s = line.trim()
  let m = /^#{1,6}\s+(.+?)\s*$/.exec(s)
  if (m) return { name: m[1].replace(/[*_:]/g, '').trim(), rest: '', marked: true }
  m = /^(?:\*\*|__)([^*_]+?)(?:\*\*|__)\s*:?\s*(.*)$/.exec(s)
  if (m) return { name: m[1].replace(/:\s*$/, '').trim(), rest: m[2].trim(), marked: true }
  m = /^([A-Za-z' ]{2,30}):\s*(.*)$/.exec(s)
  if (m) return { name: m[1].trim(), rest: m[2].trim(), marked: false }
  return null
}

// Done / left / next from a note, each clipped short (whole words, "…" when cut). Missing sections stay ''.
export function noteSections(note: string | null | undefined, limits: { done?: number; left?: number; next?: number } = {}): NoteSections {
  const out: Record<keyof NoteSections, string[]> = { done: [], left: [], next: [] }
  let cur: keyof NoteSections | null = null
  for (const line of String(note ?? '').replace(/\r\n/g, '\n').split('\n')) {
    const h = headingOf(line)
    const hit = h ? SECTIONS.find(([, re]) => re.test(h.name)) : undefined
    if (h && hit) {
      cur = hit[0]
      if (h.rest) out[cur].push(h.rest)
      continue
    }
    if (h?.marked) {
      cur = null
      continue
    }
    if (cur && line.trim()) out[cur].push(line.trim().replace(/^[-*]\s+/, ''))
  }
  return {
    done: clipWords(out.done.join('; '), limits.done ?? 60),
    left: clipWords(out.left.join('; '), limits.left ?? 60),
    next: clipWords(out.next.join('; '), limits.next ?? 30)
  }
}
