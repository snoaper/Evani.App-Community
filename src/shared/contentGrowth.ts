// The content-growth concepts for the Evani library (docs/evani-content-growth-concepts.md):
// where their animated page is served (scripts/concepts-serve.mjs), what the page may
// tell Evani.App's overlay (ContentGrowthConcepts.tsx), and the line a pick puts in
// the orchestrator's message box (never sent by itself).

export const CONCEPTS_PAGE_ORIGIN = 'http://127.0.0.1:4791'
export const CONCEPTS_PAGE_URL = `${CONCEPTS_PAGE_ORIGIN}/`

export const CONCEPT_TITLES: Record<number, string> = { 1: 'The Ladder', 2: 'The Family Tree', 3: 'Families and Badges', 4: 'Ladder with Links' }

export type ConceptPageMessage = { type: 'pick'; n: number; title: string } | { type: 'close' } | { type: 'ready' }

// A message from the page's frame: only from its own address, only the three kinds,
// and a pick only of a real concept (its title comes from here, not the page).
export function readConceptMessage(origin: string, data: unknown): ConceptPageMessage | null {
  if (origin !== CONCEPTS_PAGE_ORIGIN || !data || typeof data !== 'object') return null
  const d = data as { type?: unknown; n?: unknown }
  if (d.type === 'evani-content-growth-close') return { type: 'close' }
  if (d.type === 'evani-content-growth-ready') return { type: 'ready' }
  if (d.type === 'evani-content-growth-pick' && typeof d.n === 'number' && CONCEPT_TITLES[d.n]) return { type: 'pick', n: d.n, title: CONCEPT_TITLES[d.n] }
  return null
}

export const pickLine = (n: number, title: string): string => `I pick concept ${n}: ${title} for evani.app content growth.`
