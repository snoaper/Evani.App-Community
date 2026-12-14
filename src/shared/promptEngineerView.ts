// What the Prompt engineer card's one-view layout shows in words (components/PromptEngineerCard.tsx): the headline,
// the label on the main button, and the counts on the jump row. Pure text, so they can be tested without a window.
// None of this changes what the engineer outputs or what Confirm sends.

import type { EngineerAnswers, EngineerQuestion } from './promptEngineer'

/** Shorten to `max` characters with an ellipsis, at a word break when there is one close by. */
export function clipWords(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  const cut = flat.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`
}

/** The card's headline: the brief's title (the request in a few words), else the owner's own words. */
export function headlineOf(title: string | undefined, original: string): string {
  const t = (title ?? '').trim()
  return t || clipWords(original, 90) || 'Your request'
}

/** The main button names what it starts ("Start: Dark mode switch"); an edit of a sent task keeps its own words. */
export function startLabel(title: string | undefined, edit: boolean): string {
  if (edit) return 'Confirm & save edit'
  const t = clipWords(title ?? '', 38)
  return t ? `Start: ${t}` : 'Confirm & start'
}

/** A question counts as answered once an option is picked or some words are typed. */
export function questionAnswered(a: EngineerAnswers['answers'][string] | undefined): boolean {
  return !!a?.option || !!a?.text?.trim()
}

/** How many questions still wait for the owner. */
export function questionsToAnswer(questions: EngineerQuestion[], answers: EngineerAnswers['answers']): number {
  return questions.filter((q) => !questionAnswered(answers[q.id])).length
}

/** The count badge on the Questions section: "2 to answer", or "All answered". */
export function questionsBadge(questions: EngineerQuestion[], answers: EngineerAnswers['answers']): string {
  const left = questionsToAnswer(questions, answers)
  return left ? `${left} to answer` : 'All answered'
}
