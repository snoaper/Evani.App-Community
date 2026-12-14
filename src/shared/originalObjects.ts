// New game objects look original (the Evani Bible, TOOL-31; the owner, 2026-11-14, after Chimp Duty's new guns all came
// out like the existing gun). The rule reaches every helper and the orchestrator as a core line (rulebook.ts
// 'original-objects', bible/render.ts ORCHESTRATOR_CORE) and in full when a step makes game objects (bible/details.ts).
// This file is the brief's side: a request for "more of an existing category" (new guns, enemies, vehicles, props…) gets
// the distinctness and compare-before-done acceptance point in the prompt engineer's confirmed brief, unless the user asked
// for a copy, recolour or variant. A word check only, no image or geometry scoring (out of scope). Pure: no Electron, no node.
// Tests: tests/originalObjects.test.mjs.

import { ORIGINAL_OBJECTS_ACCEPTANCE } from './bible/tools' // words: the Evani Bible
export { ORIGINAL_OBJECTS_ACCEPTANCE }

// A word asking for more, or new, things.
const MORE = String.raw`(?:more|new|another|additional|extra|other|different|several|a\s+few|some|a\s+couple\s+of|\d+|two|three|four|five|six|seven|eight|nine|ten|dozen)`
// Kinds of game object that are game objects on their own.
const GAME_KINDS = String.raw`(?:guns?|weapons?|rifles?|pistols?|shotguns?|snipers?|smgs?|launchers?|grenades?|swords?|blades?|axes?|bows?|melee\s+weapons?|enem(?:y|ies)|monsters?|creatures?|bosses|boss|zombies?|npcs?|vehicles?|karts?|tanks?|props?|game\s+objects?|power-?ups?|pick-?ups?)`
// Kinds that are game objects only when the message is about a game or 3D work.
const MAYBE_KINDS = String.raw`(?:characters?|heroes|hero|animals?|cars?|trucks?|bikes?|ships?|boats?|planes?|aircraft|buildings?|houses?|trees?|rocks?|plants?|hats?|helmets?|outfits?|armou?r|furniture|models?|meshes|assets?|objects?)`
// Up to two describing words between them ("new sci-fi rifles"), never a joining word ("a new game with enemies" is a new game).
const DESCRIBING = String.raw`(?:(?!(?:games?|apps?|projects?|with|for|and|or|to|in|on|of|that|which|where|the|a|an)\b)[\w-]+\s+){0,2}?`
const kindsAfterMore = (kinds: string): RegExp => new RegExp(String.raw`\b${MORE}\s+${DESCRIBING}(?:(?:kinds?|types?|sorts?)\s+of\s+)?${kinds}\b`, 'i')
const GAME_ASK = kindsAfterMore(GAME_KINDS)
const MAYBE_ASK = kindsAfterMore(MAYBE_KINDS)
const GAME_WORDS = /\b(games?|gameplay|levels?|maps?|scenes?|players?|3d|meshes|mesh|blender|sprites?|evani\.?\s?dev|glb|gltf)\b/i
// The owner's exception: he asked for a copy, recolour or variant, or wants it the same.
const SAME_ASK = /\b(cop(?:y|ies)|duplicates?|duplicate\s+of|clones?|recolou?rs?|re-?colou?r(?:ed|ing)?|re-?skin(?:s|ned)?|palette\s+swaps?|variants?|variations?\s+of|(?:the\s+)?same\s+(?:as|look|model|shape|design)|look(?:s|ing)?\s+the\s+same|identical)\b/i

/** Does this request ask for new objects in a game object category (and not for a copy, recolour or variant)? */
export function wantsOriginalObjects(text: string): boolean {
  const t = String(text ?? '')
  if (!t.trim() || SAME_ASK.test(t)) return false
  return GAME_ASK.test(t) || (MAYBE_ASK.test(t) && GAME_WORDS.test(t))
}

/** The brief's acceptance points with TOOL-31's added for such a request (once; a work request only). */
export function withOriginalObjects(acceptance: readonly string[], original: string, intent: 'work' | 'question' | 'chat' = 'work'): string[] {
  const list = [...acceptance]
  if (intent !== 'work' || !wantsOriginalObjects(original)) return list
  if (list.some((a) => /\bTOOL-31\b/.test(a))) return list
  return [...list, ORIGINAL_OBJECTS_ACCEPTANCE]
}
