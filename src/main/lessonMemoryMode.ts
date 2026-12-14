// Per-project lessons' switch (Settings.lessonMemory, src/shared/lessonMemory.ts): off unless the owner switched it on.
// Its own small file so the report form's tool (submitReportTool.ts) reads it without loading the lesson store's wiring.

import { lessonMemoryOn } from '../shared/lessonMemory'
import { getState } from './store'

let forced: boolean | null = null
/** Tests only: the switch without the settings file (null: read the settings). */
export function setLessonsOnForTests(on: boolean | null): void {
  forced = on
}
export function lessonsOn(): boolean {
  if (forced !== null) return forced
  try { return lessonMemoryOn(getState().settings) } catch { return false }
}
