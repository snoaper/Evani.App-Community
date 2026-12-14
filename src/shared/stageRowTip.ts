// The stage row under a request's title ("Research: off  Concept: off  5 Whys: off  QQ: off",
// PromptGroupRow.tsx): which settings read as on, and the hover text listing each with its state.
// Read-only: the 5 Whys state comes from the request's saved text (fiveWhys.ts rootCauseFlagged).

export type StageKey = 'research' | 'concept' | 'fiveWhys' | 'qq'

export const stageLabel = (k: StageKey): string => ({ research: 'Research', concept: 'Concept', fiveWhys: '5 Whys', qq: 'QQ' })[k]

const MEANING: Record<StageKey, string> = {
  research: 'looks for what others have already made before building',
  concept: 'you approve a concept before the work starts',
  fiveWhys: 'a problem is traced to its root cause, with evidence, before anything is changed',
  qq: 'finished work is reviewed and fixed before it counts as done'
}

export const stageOn = (value: string): boolean => value !== 'off' && value !== 'skipped'

export function stageRowTip(stages: { research: string; concept: string; qq: string }, fiveWhys: boolean): string {
  const line = (k: StageKey, v: string) => `${stageLabel(k)}: ${v}. ${MEANING[k][0].toUpperCase()}${MEANING[k].slice(1)}.`
  return [line('research', stages.research), line('concept', stages.concept), line('fiveWhys', fiveWhys ? 'on' : 'off'), line('qq', stages.qq)].join('\n')
}
