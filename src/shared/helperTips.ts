// The Evani helper's tips (src/shared/helperCore.ts has the rules, src/renderer/src/helper/ draws it).
// Each tip is something on screen the helper points at, and the tutorial card clicking it opens: the
// same words as that feature's card in the tours (src/shared/tours.ts), taken from there so there is
// one place to change them. A tip names the data-tour ids it can point at, best first; it can only
// come out while one of them is on screen.
//
// 'walk' tips point at a button. 'climb' tips are features with no button of their own (5 Whys lives
// inside the prompt engineer's brief card): the helper climbs the nearest window or panel edge and
// points at where the feature appears. tests/helper.test.mjs checks every id and card.

import { FIVE_WHYS_CARD, TAB_CARDS, TOURS, type Tour, type TourId, type TourStep, type TourStepText } from './tours'

export interface HelperTip {
  id: string
  anchors: readonly string[] // data-tour ids to point at, best first
  how: 'walk' | 'climb'
  card: TourStep // the tutorial card clicking it opens
}

// A step of a tour, by its title (its words stay the tour's own).
function tourStep(tour: TourId, title: string): TourStep {
  const step = TOURS.find((t) => t.id === tour)?.steps.find((s) => s.title === title)
  // A renamed step: a plain card rather than a crash (the test fails until this list follows).
  return step ?? { target: '', title, body: '' }
}

function tabStep(tab: string): TourStep {
  const card = TAB_CARDS[tab]
  return { target: `tab-${tab}`, title: card?.title ?? tab, body: card?.body ?? '' }
}

// The 5 Whys card: the tick box only shows on a brief for a problem, so the card points at the box
// when it is there and at the prompt engineer's sparkle button when it isn't. Its words live in tours.ts.
export { FIVE_WHYS_CARD }

const tip = (id: string, how: HelperTip['how'], card: TourStep, anchors: readonly string[] = [card.target]): HelperTip => ({ id, anchors, how, card })

export const HELPER_TIPS: readonly HelperTip[] = [
  tip('prompt-engineer', 'walk', tourStep('setup', 'The prompt engineer')),
  tip('five-whys', 'climb', { ...FIVE_WHYS_CARD, fallback: { ...FIVE_WHYS_CARD, target: 'chat-prompt-engineer' } }, ['pe-fivewhys', 'chat-prompt-engineer', 'chat-box']),
  tip('permissions', 'walk', tourStep('chat', 'Permissions')),
  tip('model', 'walk', tourStep('chat', 'Model')),
  tip('dictate', 'walk', tourStep('chat', 'Dictate')),
  tip('concept-review', 'climb', tourStep('chat', 'Concept review'), ['pe-concept', 'chat-prompt-engineer', 'chat-box']),
  tip('qqloop', 'climb', tourStep('chat', 'QQloop'), ['pe-qqloop', 'chat-prompt-engineer', 'chat-box']),
  tip('usage-menu', 'walk', tourStep('chat', 'Usage menu'), ['threads-menu']),
  tip('evani-ai', 'walk', tourStep('setup', 'EVANI AI')),
  tip('threads', 'walk', tabStep('threads')),
  tip('pause-stop', 'walk', tourStep('tabs', 'Pause and Stop')),
  tip('away', 'walk', tourStep('sidebar', 'I’m away')),
  tip('schedules', 'walk', tourStep('sidebar', 'Schedules')),
  tip('usage', 'walk', tourStep('sidebar', 'AI Capacity')),
  tip('next-steps', 'walk', tabStep('next')),
  tip('whats-new', 'walk', tourStep('sidebar', 'What’s New')),
  tip('add-project', 'walk', tourStep('setup', 'Add a project')),
  tip('settings', 'walk', tourStep('setup', 'Settings'))
]

export const helperTipById = (id: string): HelperTip | undefined => HELPER_TIPS.find((t) => t.id === id)

// The one-card "tour" that shows a tip's tutorial card (components/Tours.tsx draws it like any tour step).
export function helperCard(tip: HelperTip): Tour {
  return { id: 'helper', title: 'Evani helper', blurb: '', version: 1, host: 'app', auto: false, steps: [tip.card] }
}
