// The Files tab's wording for "who is working on the files". Agents can run on Claude or on an
// OpenAI (Codex) model, so none of these name an engine: "the agent" is whichever one is working.
// Pure, so a test can check no string says "Claude" (tests/filesPanelText.test.mjs).

export const FILES_TEXT = {
  idle: "No agent is working on any files",
  emptyHint: 'Files light up here as an agent reads and edits them.',
  legendRead: 'Agent read',
  legendEdit: 'Agent edited',
  touchedRead: 'Agent read',
  touchedEdit: 'Agent edited',
  followLabel: 'Follow agent',
  followTitle: 'Open the folders to whatever file the agent is on',
  onlyChangedTitle: 'Only files an agent touched, changed or committed',
  touchedHead: 'Agent touched'
} as const

export type NowVerb = 'editing' | 'searching' | 'reading'

/** "An agent is editing" (the bold file name follows it). */
export const nowPrefix = (verb: NowVerb): string => `An agent is ${verb}`
